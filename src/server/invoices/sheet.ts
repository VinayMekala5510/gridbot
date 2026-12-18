// Spreadsheet uploads for Invoices (.xlsx, .csv or text pasted from Excel). Columns are picked ONLY by
// their exact header text (case and extra spaces ignored); every other column in the file is ignored.
// - Invoice data (SALES and VENDOR): Date (or Date(UTC)), Amount, and Wallet Address (or Payment Wallet / Address).
// - Company / client lists: Company Name, Address, and Shortcut (or Prefix) for document numbers; Our Company
//   lists may also have Document Model (or Document Models).
// Also writes the sample .xlsx files.
import Decimal from "decimal.js";
import JSZip from "jszip";
import { cleanPrefix, cleanWallet, incrementNumber, isIsoDate, looksLikeWallet, readDocLayout } from "../../shared/invoices";
import type { DocLayout } from "../../shared/invoices";

/** One payment row of an invoice sheet. */
export interface SheetRow {
  date: string; wallet: string; amount: string;
  /** Only when the sheet has a Description column ("" = blank cell). */
  description?: string;
}

/** Header text as compared: lower case, single spaces, no surrounding spaces. */
const norm = (h: string) => h.replace(/\s+/gu, " ").trim().toLowerCase();

/** Exact header names read from invoice sheets. */
export const INVOICE_HEADERS = {
  date: ["date", "date(utc)", "date (utc)", "time", "time(utc)", "time (utc)", "timestamp", "date time", "datetime", "date/time", "date & time"],
  // "Amount" first; "Total" only when there is no Amount column (exchange exports have Amount, Fee, …, Total).
  amount: ["amount", "total"],
  // In order of preference when a sheet has more than one of them.
  wallet: ["wallet address", "payment wallet", "address"],
  // Optional: the line's description.
  description: ["description"],
} as const;
/** Header names read from company / client lists (any order, any case); the first one a sheet has wins. */
export const PARTY_HEADERS = {
  name: ["company name", "company", "name", "vendor name", "client name"],
  // Company address. A plain "Address" is the company's address, unless "Company Address" / "Location" is also there.
  address: ["company address", "location"],
  prefix: ["shortcut", "prefix", "code"],
  // Optional, Our Company lists only: Classic or Model 01–50.
  model: ["document model", "document models", "model", "layout"],
  // Optional, Our Company lists only: payment wallet(s) this company issues for (several: comma, semicolon or new line).
  // A plain "Address" is the wallet when the company address has its own column.
  wallet: ["wallet address", "wallet addresses", "wallet", "wallets", "payment wallet", "address of wallet"],
} as const;

/**
 * Company list columns, found by header name wherever they are; each column is used once. Other columns
 * (e.g. Service) are ignored.
 */
/** A header that names a wallet column in other words: "USDT Wallet", "Wallet Address (TRC20)", "Deposit Address", "TRC20 Address". */
const WALLET_LIKE = /wallet|\b(usdt|usdc|trc ?20|erc ?20|bep ?20|crypto|deposit|receiving|receiver|recipient|payment|payer|sender|from|to|tron|eth|bsc|sol)\b.*\baddress\b|\baddress\b.*\b(usdt|usdc|trc ?20|erc ?20|bep ?20|crypto)\b/u;

/** True when most filled cells of a column look like wallets. */
function walletColumn(rows: string[][], j: number): boolean {
  const cells = rows.slice(1).flatMap(r => String(r[j] ?? "").split(/[,;\r\n]+/u)).map(c => c.trim()).filter(Boolean);
  return cells.length > 0 && cells.filter(looksLikeWallet).length * 2 >= cells.length;
}

function partyColumns(row: string[] | undefined, rows: string[][] = []): Partial<Record<keyof typeof PARTY_HEADERS, number>> & { notes: string[] } {
  const notes: string[] = [];
  const head = (row ?? []).map(norm);
  const used = new Set<number>();
  const pick = (names: readonly string[]) => {
    for (const name of names) {
      const i = head.findIndex((h, j) => h === name && !used.has(j));
      if (i >= 0) { used.add(i); return i; }
    }
    return undefined;
  };
  const name = pick(PARTY_HEADERS.name);
  let wallet = pick(PARTY_HEADERS.wallet);
  if (wallet === undefined) {
    // Wallet column named in other words.
    const i = head.findIndex((h, j) => !used.has(j) && h !== "address" && WALLET_LIKE.test(h) && !PARTY_HEADERS.address.includes(h as never));
    if (i >= 0) { used.add(i); wallet = i; }
  }
  const companyAddress = pick(PARTY_HEADERS.address);
  let plain = pick(["address"]);
  let address = companyAddress ?? plain;
  // Only one "Address" column: it is the wallet when its cells are wallets (0x…, T…), not street addresses.
  if (wallet === undefined && companyAddress === undefined && plain !== undefined && walletColumn(rows, plain)) {
    notes.push(`The "${(row ?? [])[plain].trim()}" column holds wallets — read as Wallet Address`);
    wallet = plain;
    address = undefined;
    plain = undefined;
  }
  const out: Partial<Record<keyof typeof PARTY_HEADERS, number>> & { notes: string[] } = {
    notes,
    name,
    address,
    wallet: wallet ?? (companyAddress !== undefined ? plain : undefined),
    prefix: pick(PARTY_HEADERS.prefix),
    model: pick(PARTY_HEADERS.model),
  };
  if (name === undefined) {
    const seen = (row ?? []).map(c => c.trim()).filter(Boolean).slice(0, 12).join(", ");
    throw new SheetError(`The first row must be a header with the company name column ("Company Name", "Company", "Name", "Vendor Name" or "Client Name").${seen ? ` Found: ${seen}.` : ""}`);
  }
  return out;
}

/**
 * Finds each wanted column by exact header in the first row. Throws when a required one is missing,
 * listing the headers the file has.
 */
function exactColumns<W extends Record<string, readonly string[]>>(row: string[] | undefined, wanted: W, required: (keyof W)[]): Partial<Record<keyof W, number>> {
  type K = keyof W;
  const head = (row ?? []).map(norm);
  const out: Partial<Record<K, number>> = {};
  for (const k of Object.keys(wanted) as K[]) {
    // The first name in the list that the header row has wins (e.g. "Wallet Address" before "Address").
    for (const name of wanted[k]) {
      const i = head.indexOf(name);
      if (i >= 0) { out[k] = i; break; }
    }
  }
  const missing = required.filter(k => out[k] === undefined);
  if (missing.length) {
    const names = missing.map(k => wanted[k].map(n => `"${n.replace(/\b\w/gu, c => c.toUpperCase()).replace(/Utc/gu, "UTC")}"`).join(" or ")).join(", ");
    const seen = (row ?? []).map(c => c.trim()).filter(Boolean).slice(0, 12).join(", ");
    throw new SheetError(`The first row must be a header with ${names}.${seen ? ` Found: ${seen}.` : ""}`);
  }
  return out;
}

/** Reads the Date / Amount / Wallet Address columns of an invoice sheet; other columns are ignored. */
function readInvoiceRows(rows: string[][]): { rows: SheetRow[]; warnings: string[] } {
  if (!rows.length) throw new SheetError("The file is empty");
  const col = exactColumns(rows[0], INVOICE_HEADERS, ["date", "amount"]);
  if (col.wallet === undefined) {
    const head = rows[0].map(norm);
    const i = head.findIndex((h, j) => j !== col.date && j !== col.amount && j !== col.description && WALLET_LIKE.test(h));
    if (i >= 0) col.wallet = i;
  }
  const get = (r: string[], k: keyof typeof INVOICE_HEADERS) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const out: SheetRow[] = [];
  const warnings: string[] = [];
  if (col.wallet === undefined) warnings.push('No "Wallet Address" / "Payment Wallet" / "Address" column — the wallet selected on the page is used.');
  const order = shortDateOrder(rows.slice(1).map(r => get(r, "date")));
  if (order.note) warnings.push(order.note);
  let summaries = 0;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const line = i + 1;
    if (r.every(c => !String(c ?? "").trim())) continue;
    const date = parseDate(get(r, "date"), order.order);
    const amount = parseAmount(get(r, "amount"));
    // A total / summary line (e.g. "Total, 13518568.09" at the bottom): no date and no wallet, or a "Total" label.
    if (!date && (/^(grand\s*|sub\s*)?(total|sum|summary)\b/iu.test(get(r, "date")) || (!get(r, "date") && !get(r, "wallet")))) { summaries++; continue; }
    if (!date) { warnings.push(`Row ${line}: date "${get(r, "date")}" not recognised — skipped (use DD-MM-YYYY, YYYY-MM-DD or YY-MM-DD HH:mm:ss)`); continue; }
    if (!amount) { warnings.push(`Row ${line}: amount "${get(r, "amount")}" is not a positive number — skipped`); continue; }
    out.push({
      date, amount, wallet: cleanWallet(get(r, "wallet")).slice(0, 200),
      ...(col.description === undefined ? {} : { description: get(r, "description").replace(/\s+/gu, " ").slice(0, 500) }),
    });
  }
  if (summaries) warnings.push(`Skipped ${summaries} total / summary row${summaries === 1 ? "" : "s"} (no date).`);
  if (!out.length) throw new SheetError(`No usable rows found.${warnings.length ? ` ${warnings[warnings.length - 1]}` : ""}`);
  if (out.length > 20_000) throw new SheetError("Too many rows (20,000 at most per upload)");
  return { rows: out, warnings };
}

export class SheetError extends Error {}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Date cell → YYYY-MM-DD. Accepts an Excel date serial, YYYY-MM-DD, and day-first DD-MM-YYYY /
 * DD/MM/YYYY / DD.MM.YYYY (two-digit years are 20xx). Returns null when it is not a real date.
 */
/** Two-digit-year dates with the year first or last: "26-04-30" is 2026-04-30 (YY-MM-DD) or 26 Apr 2030 (DD-MM-YY). */
const SHORT_DATE = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2})(?:[ T](.*))?$/u;

/**
 * How a column's two-digit-year dates are written, decided from the whole column: the order under which every
 * date is real and none is more than a month in the future. When both fit, dates with a time of day
 * ("26-04-30 18:29:48", as exchange exports write them) are YY-MM-DD; dates without one are DD-MM-YY.
 */
export function shortDateOrder(values: string[], today = new Date()): { order: "dmy" | "ymd"; note?: string } {
  const short = values.map(v => SHORT_DATE.exec(v.trim())).filter((m): m is RegExpExecArray => !!m);
  if (!short.length) return { order: "dmy" };
  const limit = new Date(today.getTime() + 31 * 86_400_000).toISOString().slice(0, 10);
  const fits = (order: "dmy" | "ymd") => short.every(m => {
    const [d, mo, y] = order === "dmy" ? [m[1], m[2], m[3]] : [m[3], m[2], m[1]];
    const iso = `20${pad(+y)}-${pad(+mo)}-${pad(+d)}`;
    return isIsoDate(iso) && iso <= limit;
  });
  const dmy = fits("dmy"), ymd = fits("ymd");
  const timed = short.some(m => m[4] && /\d{1,2}:\d{2}/u.test(m[4]));
  const order = ymd && (!dmy || timed) ? "ymd" : "dmy";
  return order === "ymd"
    ? { order, note: `Dates like ${short[0][0].trim()} read as YY-MM-DD (year first).` }
    : { order };
}

export function parseDate(raw: string, shortOrder: "dmy" | "ymd" = "dmy"): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/u.test(s)) {
    const serial = Math.floor(Number(s));
    if (serial < 20000 || serial > 80000) return null; // 1954–2119: anything else is not a date
    const t = new Date(Math.round((serial - 25569) * 86_400_000));
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
  }
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/u.exec(s);
  let iso: string | null = null;
  if (m) iso = `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  else if (shortOrder === "ymd" && (m = SHORT_DATE.exec(s))) iso = `20${pad(+m[1])}-${pad(+m[2])}-${pad(+m[3])}`;
  else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[ T].*)?$/u.exec(s))) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    iso = `${year}-${pad(+m[2])}-${pad(+m[1])}`;
  }
  return iso && isIsoDate(iso) ? iso : null;
}

/** "1,250.50", "$1250.5", "USD 1250" → "1250.5"; null when not a positive amount. */
export function parseAmount(raw: string): string | null {
  const s = raw.replace(/[,\s]/gu, "").replace(/^(USD|US\$|\$|₹|Rs\.?|INR)/iu, "").replace(/(USD|USDT|USDC)$/iu, "");
  if (!/^\d+(\.\d+)?$/u.test(s)) return null;
  const d = new Decimal(s);
  return d.gt(0) ? d.toFixed() : null;
}

/** Simple CSV reader (comma, semicolon or tab — tab is what Excel puts on the clipboard; quoted fields with "" escapes). */
export function readCsv(text: string): string[][] {
  const body = text.replace(/^﻿/u, "");
  const firstLine = body.split(/\r?\n/u)[0] ?? "";
  const count = (re: RegExp) => firstLine.match(re)?.length ?? 0;
  const tabs = count(/\t/gu), semis = count(/;/gu), commas = count(/,/gu);
  const sep = tabs > 0 && tabs >= semis && tabs >= commas ? "\t" : semis > commas ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && body[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ""));
}

const unescapeXml = (s: string) => s.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'")
  .replace(/&#(\d+);/gu, (_m, n) => String.fromCodePoint(Number(n))).replace(/&amp;/gu, "&");

/** Text of every <t> inside an XML fragment (shared strings and inline strings may be split into runs). */
const textOf = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gu)].map(m => unescapeXml(m[1])).join("");

/** Column letters of a cell reference → 0-based index ("C7" → 2). */
function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/u.exec(ref)?.[0] ?? "A";
  return [...letters].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
}

/** Reads the first worksheet of an .xlsx file into rows of cell text (dates stay as Excel serials). */
export async function readXlsx(data: Buffer): Promise<string[][]> {
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(data); } catch { throw new SheetError("This is not a valid .xlsx file"); }
  const shared = await zip.file("xl/sharedStrings.xml")?.async("string");
  const strings = shared ? [...shared.matchAll(/<si>([\s\S]*?)<\/si>/gu)].map(m => textOf(m[1])) : [];
  // First sheet in workbook order.
  let sheetPath = "xl/worksheets/sheet1.xml";
  const workbook = await zip.file("xl/workbook.xml")?.async("string");
  const rels = await zip.file("xl/_rels/workbook.xml.rels")?.async("string");
  const firstRid = workbook && /<sheet\b[^>]*\br:id="([^"]+)"/u.exec(workbook)?.[1];
  if (firstRid && rels) {
    const target = new RegExp(`<Relationship\\b[^>]*Id="${firstRid}"[^>]*Target="([^"]+)"`, "u").exec(rels)?.[1]
      ?? new RegExp(`<Relationship\\b[^>]*Target="([^"]+)"[^>]*Id="${firstRid}"`, "u").exec(rels)?.[1];
    if (target) sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//u, "")}`;
  }
  const sheet = await zip.file(sheetPath)?.async("string");
  if (!sheet) throw new SheetError("The .xlsx file has no worksheet");
  const rows: string[][] = [];
  for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gu)) {
    const cells: string[] = [];
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
      const attrs = cm[1], inner = cm[2] ?? "";
      const ref = /\br="([A-Z]+\d+)"/u.exec(attrs)?.[1];
      const type = /\bt="([^"]+)"/u.exec(attrs)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/u.exec(inner)?.[1];
      let text = "";
      if (type === "s" && v !== undefined) text = strings[Number(v)] ?? "";
      else if (type === "inlineStr") text = textOf(inner);
      else if (v !== undefined) text = unescapeXml(v);
      cells[ref ? columnIndex(ref) : cells.length] = text;
    }
    rows.push(Array.from(cells, c => c ?? ""));
  }
  return rows.filter(r => r.some(c => c.trim() !== ""));
}

/** VENDOR sheet → payments (Date, Amount, Wallet Address only). */
export function rowsToPayments(rows: string[][]): { rows: SheetRow[]; warnings: string[] } {
  return readInvoiceRows(rows);
}

/** A VENDOR voucher as grouped from the sheet (Paid To is the vendor selected on the page). */
export interface VendorDay {
  number: string;
  date: string;
  description: string;
  payments: { wallet: string; amount: string; description?: string }[];
}

/**
 * One voucher per wallet per date, oldest first, payments in file order. Voucher numbers start at `firstNumber`
 * (blank = left for the user to fill in) and go up by 1 per voucher.
 */
export function groupByDate(rows: SheetRow[], firstNumber = "", description = "Advertising Services", keyOf: (wallet: string) => string = () => ""): (VendorDay & { key: string })[] {
  return groupRows(rows, keyOf).map((g, i) => ({
    number: firstNumber ? incrementNumber(firstNumber, i) : "",
    date: g.date,
    key: g.key,
    description,
    payments: g.rows.map(r => ({ wallet: r.wallet, amount: r.amount, ...(r.description === undefined ? {} : { description: r.description }) })),
  }));
}

/**
 * Rows grouped by (date, wallet): one document per wallet per date, oldest date first, then in order of first
 * appearance. `key` is keyOf(wallet) (the party the wallet is linked to).
 */
function groupRows(rows: SheetRow[], keyOf: (wallet: string) => string): { date: string; key: string; rows: SheetRow[] }[] {
  const groups = new Map<string, { date: string; key: string; rows: SheetRow[]; first: number }>();
  rows.forEach((r, i) => {
    const key = keyOf(r.wallet);
    const id = `${r.date}|${r.wallet.trim()}`;
    const g = groups.get(id) ?? { date: r.date, key, rows: [], first: i };
    g.rows.push(r);
    groups.set(id, g);
  });
  return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.first - b.first);
}

/** Total of a day's payments. */
export function dayTotal(day: { payments: { amount: string }[] }): string {
  return day.payments.reduce((s, p) => s.plus(p.amount || 0), new Decimal(0)).toFixed();
}

/** Distinct wallets of a day, in first-seen order (blank ones left out). */
export function dayWallets(day: { payments: { wallet: string }[] }): string[] {
  return [...new Set(day.payments.map(p => p.wallet.trim()).filter(Boolean))];
}

/** Reads an uploaded .xlsx / .csv / .tsv / .txt (or pasted text) into rows of cell text. */
export async function readTable(fileName: string, data: Buffer): Promise<string[][]> {
  const lower = fileName.toLowerCase();
  if (/\.(csv|tsv|txt)$/u.test(lower)) return readCsv(data.toString("utf8"));
  if (lower.endsWith(".xlsx")) return readXlsx(data);
  if (lower.endsWith(".xls")) throw new SheetError("Old .xls files are not supported — save it as .xlsx or .csv in Excel");
  throw new SheetError("Upload an .xlsx or .csv file");
}

/** Reads an uploaded VENDOR sheet into payments. */
export async function readUpload(fileName: string, data: Buffer): Promise<{ rows: SheetRow[]; warnings: string[] }> {
  return rowsToPayments(await readTable(fileName, data));
}

/** One SALES invoice as read from the sheet (Bill To is the one selected on the page; wallet is an address, matched later). */
export interface SalesSheetRow {
  number: string; date: string; description: string; amount: string; wallet: string; key: string;
  /** The description is the file's own (Description column), not the page default. */
  fromFile?: boolean;
  /** Each payment of a combined day (only when there are 2 or more). */
  lines?: { amount: string; wallet: string; description?: string }[];
}

export interface SalesFill {
  /** Number for the first row when the sheet has none; later blanks count up from the row above. */
  firstNumber: string;
  /** Date for the first row when the sheet has none; later blanks step from the row above. */
  startDate: string;
  step: "day" | "month";
  /** One invoice per wallet per date, one line per payment (for daily payment sheets). */
  combine?: boolean;
  /** Used when a row and every row above it have no description. */
  description: string;
}

/**
 * SALES sheet → invoices. Only Date, Amount and Wallet Address are read. Numbers start at `firstNumber`
 * and go up by 1; the description is `fill.description`. With `combine`, payments on the same date are
 * added up into one invoice (oldest date first); otherwise one invoice per row in file order.
 */
export function rowsToSales(rows: string[][], fill: SalesFill, combine = false, keyOf: (wallet: string) => string = () => ""): { rows: SalesSheetRow[]; warnings: string[] } {
  const { rows: payments, warnings } = readInvoiceRows(rows);
  let list: (SheetRow & { key: string; lines?: { amount: string; wallet: string; description?: string }[] })[] = payments.map(r => ({ ...r, key: keyOf(r.wallet) }));
  if (combine) {
    list = groupRows(payments, keyOf).map(g => {
      const wallets = [...new Set(g.rows.map(r => r.wallet).filter(Boolean))];
      if (wallets.length > 1) warnings.push(`${g.date}: ${wallets.length} different wallets — the invoice shows the first (${wallets[0]})`);
      return {
        date: g.date, key: g.key, amount: g.rows.reduce((sum, r) => sum.plus(r.amount), new Decimal(0)).toFixed(), wallet: wallets[0] ?? "",
        ...(g.rows[0].description === undefined ? {} : { description: g.rows[0].description }),
        lines: g.rows.length > 1
          ? g.rows.map(r => ({ amount: r.amount, wallet: r.wallet, ...(r.description === undefined ? {} : { description: r.description }) }))
          : undefined,
      };
    });
  }
  if (list.length > 500) throw new SheetError(`Too many invoices (${list.length}) — 500 at most per upload`);
  const first = fill.firstNumber.trim() || "INV-0001";
  const description = fill.description.trim() || "Advertising Services";
  return {
    rows: list.map((r, i) => ({
      number: incrementNumber(first, i), date: r.date, description: r.description?.trim() || description, amount: r.amount, wallet: r.wallet, key: r.key,
      ...(r.description?.trim() ? { fromFile: true } : {}),
      ...("lines" in r && r.lines ? { lines: r.lines } : {}),
    })),
    warnings,
  };
}

/** Descriptions list → unique texts (case ignored), in sheet order. Only the "Description" column is read. */
export function rowsToDescriptions(rows: string[][]): { texts: string[]; warnings: string[] } {
  if (!rows.length) throw new SheetError("The file is empty");
  const col = exactColumns(rows[0], { text: ["description", "descriptions"] }, ["text"]);
  const seen = new Set<string>();
  const texts: string[] = [];
  const warnings: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    const text = (rows[i][col.text!] ?? "").replace(/\s+/gu, " ").trim();
    if (!text) continue;
    if (text.length > 500) { warnings.push(`Row ${i + 1}: longer than 500 characters — skipped`); continue; }
    const k = text.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    texts.push(text);
  }
  if (!texts.length) throw new SheetError('No descriptions found under the "Description" header');
  if (texts.length > 1000) throw new SheetError("Too many descriptions (1,000 at most per upload)");
  return { texts, warnings };
}

export interface PartySheetRow {
  name: string; address: string; prefix: string;
  /** From the Document Model column; missing = blank cell, no column, or not a model (warned). */
  layout?: DocLayout;
  /** From the Wallet Address column: each wallet once, as written. */
  wallets: string[];
}

/** Company / client list → profiles. Only the "Company Name", "Address" and "Shortcut" / "Prefix" columns are read. */
export function rowsToParties(rows: string[][]): { rows: PartySheetRow[]; warnings: string[]; walletColumn: boolean } {
  if (!rows.length) throw new SheetError("The file is empty");
  const col = partyColumns(rows[0], rows);
  const get = (r: string[], k: keyof typeof PARTY_HEADERS) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const out: PartySheetRow[] = [];
  const warnings: string[] = [...col.notes];
  for (let i = 1; i < rows.length; i++) {
    const name = get(rows[i], "name");
    if (!name) { warnings.push(`Row ${i + 1}: no Company Name — skipped`); continue; }
    const raw = get(rows[i], "prefix");
    const prefix = cleanPrefix(raw);
    if (raw && prefix !== raw.trim().toUpperCase()) warnings.push(`Row ${i + 1}: shortcut "${raw}" saved as "${prefix}" (letters and digits only, 12 at most)`);
    const modelText = get(rows[i], "model");
    const { layout, guessed } = modelText ? readDocLayout(modelText) : { layout: null, guessed: false };
    if (modelText && !layout) warnings.push(`Row ${i + 1}: Document Model "${modelText}" is not Classic or Model 1–50 — not changed`);
    if (layout && guessed) warnings.push(`Row ${i + 1}: Document Model "${modelText}" read as ${layout === "classic" ? "Classic" : `Model ${layout.slice(1)}`}`);
    const wallets: string[] = [];
    for (const w of get(rows[i], "wallet").split(/[,;\r\n]+/u).map(cleanWallet).filter(Boolean)) {
      if (w.length > 200) warnings.push(`Row ${i + 1}: wallet "${w.slice(0, 24)}…" is longer than 200 characters — skipped`);
      else if (!wallets.includes(w)) wallets.push(w);
    }
    out.push({ name: name.slice(0, 200), address: get(rows[i], "address").slice(0, 500), prefix, ...(layout ? { layout } : {}), wallets });
  }
  if (!out.length) throw new SheetError("No company names found under the \"Company Name\" header");
  if (out.length > 1000) throw new SheetError("Too many rows (1,000 at most per import)");
  return { rows: out, warnings, walletColumn: col.wallet !== undefined };
}

const esc = (s: string) => s.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

/** Writes a one-sheet .xlsx. Cells are text, except numbers in the columns listed in `numeric` (below the header). */
export async function writeXlsx(sheetName: string, rows: string[][], widths: number[], numeric: number[] = []): Promise<Buffer> {
  const letter = (j: number) => String.fromCharCode(65 + j);
  const cell = (ref: string, v: string, isNumber: boolean) =>
    isNumber ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
  const sheetRows = rows.map((r, i) =>
    `<row r="${i + 1}">${r.map((v, j) => cell(`${letter(j)}${i + 1}`, v, i > 0 && numeric.includes(j) && /^\d+(\.\d+)?$/u.test(v))).join("")}</row>`).join("");
  const cols = widths.map((w, j) => `<col min="${j + 1}" max="${j + 1}" width="${w}" customWidth="1"/>`).join("");
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${esc(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${cols}</cols><sheetData>${sheetRows}</sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** A workbook cell: text, or a number / date with a display format; `total` makes it bold; `sum` adds a SUM formula over rows. */
export type BookCell = string | { num: string; fmt: "money" | "int" | "date"; total?: boolean; sum?: [number, number]; formula?: string } | { text: string; total?: boolean };
export interface BookSheet { name: string; rows: BookCell[][]; widths: number[] }

/** Writes an .xlsx with several sheets: bold shaded header row (frozen), real dates and number formats, bold totals. */
export async function writeWorkbook(sheets: BookSheet[]): Promise<Buffer> {
  const letter = (j: number) => String.fromCharCode(65 + j);
  // Styles: 0 plain, 1 header, 2 date, 3 money, 4 integer, 5 bold text, 6 bold money, 7 bold integer.
  const style = (c: BookCell, header: boolean) => {
    if (header) return 1;
    if (typeof c === "string") return 0;
    if ("text" in c) return c.total ? 5 : 0;
    return c.fmt === "date" ? 2 : (c.fmt === "money" ? 3 : 4) + (c.total ? 3 : 0);
  };
  const serial = (iso: string) => String(Math.round((Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(1899, 11, 30)) / 864e5));
  const cell = (c: BookCell, ref: string, col: string, header: boolean) => {
    const st = style(c, header);
    if (typeof c === "string" || "text" in c) {
      const t = typeof c === "string" ? c : c.text;
      return t === "" ? `<c r="${ref}" s="${st}"/>` : `<c r="${ref}" s="${st}" t="inlineStr"><is><t xml:space="preserve">${esc(t)}</t></is></c>`;
    }
    const v = c.fmt === "date" ? serial(c.num) : c.num;
    const f = c.formula ? `<f>${esc(c.formula)}</f>` : c.sum && c.sum[1] >= c.sum[0] ? `<f>SUM(${col}${c.sum[0]}:${col}${c.sum[1]})</f>` : "";
    return `<c r="${ref}" s="${st}">${f}<v>${v}</v></c>`;
  };
  const sheetXml = (sh: BookSheet) => {
    const rows = sh.rows.map((r, i) => `<row r="${i + 1}">${r.map((c, j) => cell(c, `${letter(j)}${i + 1}`, letter(j), i === 0)).join("")}</row>`).join("");
    const cols = sh.widths.map((w, j) => `<col min="${j + 1}" max="${j + 1}" width="${w}" customWidth="1"/>`).join("");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${rows}</sheetData></worksheet>`;
  };
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((sh, i) => `<sheet name="${esc(sh.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
  zip.file("xl/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="3"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="#,##0.00"/><numFmt numFmtId="166" formatCode="#,##0"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE0E7FF"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top style="thin"><color rgb="FF6366F1"/></top><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="8"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/><xf numFmtId="165" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/><xf numFmtId="166" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
  sheets.forEach((sh, i) => zip.file(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sh)));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** Invoice-data sample (SALES and VENDOR): two payments on 01-12-2026 add up to one document. */
export function sampleXlsx(): Promise<Buffer> {
  return writeXlsx("Payments", [
    ["Date", "Wallet Address", "Amount"],
    ["01-12-2026", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "1500"],
    ["01-12-2026", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "500"],
    ["02-12-2026", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "1650"],
    ["03-12-2026", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "900"],
  ], [13, 50, 12], [2]);
}

/** SALES sample: same columns as the VENDOR one. */
export function sampleSalesXlsx(): Promise<Buffer> {
  return sampleXlsx();
}

/** Our Company list sample: optional Document Model and Wallet Address (several wallets: comma-separated). */
export function sampleCompaniesXlsx(): Promise<Buffer> {
  return writeXlsx("Our Companies", [
    ["Company Name", "Address", "Shortcut", "Document Model", "Wallet Address"],
    ["Example Issuer Ltd.", "1 Example Road, Hong Kong", "EXIS", "Classic", "TExampleWalletAddress0000000000001"],
    ["Second Issuer Ltd.", "2 Sample Street, Singapore", "SCIS", "Model 5", "0xExampleWallet0000000000000000000002, 0xExampleWallet0000000000000000000003"],
  ], [28, 40, 12, 16, 60]);
}

/** Bill To list sample: optional Wallet Address (several wallets: comma-separated). */
export function sampleClientsXlsx(): Promise<Buffer> {
  return writeXlsx("Bill To", [
    ["Company Name", "Address", "Shortcut", "Wallet Address"],
    ["7searchppc", "29079 Whitegate Highland, CA 92346", "7SPPC", "TExampleClientWallet00000000000001"],
    ["Example Client Ltd.", "12 Example Street, Example City", "EXCL", "0xExampleClientWallet0000000000000002, 0xExampleClientWallet0000000000000003"],
  ], [28, 50, 12, 60]);
}

/** Company / client list sample for bulk import. */
export function samplePartiesXlsx(): Promise<Buffer> {
  return writeXlsx("Companies", [
    ["Company Name", "Address", "Shortcut"],
    ["7searchppc", "29079 Whitegate Highland, CA 92346", "7SPPC"],
    ["Example Client Ltd.", "12 Example Street, Example City", "EXCL"],
  ], [28, 50, 12]);
}
