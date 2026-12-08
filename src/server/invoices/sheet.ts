// Spreadsheet uploads for Invoices (.xlsx, .csv or text pasted from Excel):
// - VENDOR: Date, Vendor, Payment Wallet, Amount, Description → one voucher per vendor per date, amounts summed.
// - SALES: Bill To, Invoice Number, Date, Description, Amount, Payment Wallet → one invoice per row.
// - Profiles: Name, Address, Contact → bulk import of companies / clients.
// Also writes the sample .xlsx files.
import Decimal from "decimal.js";
import JSZip from "jszip";
import { addDays, addMonths, incrementNumber, isIsoDate } from "../../shared/invoices";

/** One VENDOR sheet row. */
export interface SheetRow { date: string; wallet: string; amount: string; vendor: string; description: string }

const VENDOR_FIELDS: [keyof SheetRow, RegExp][] = [
  ["wallet", /wallet|address|account/u],
  ["date", /date/u],
  ["amount", /amount|total|value|usd/u],
  ["description", /desc|item|service|detail|note|purpose|particular/u],
  ["vendor", /vendor|supplier|payee|paid\s*to|company|party|^name$/u],
];

export class SheetError extends Error {}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Date cell → YYYY-MM-DD. Accepts an Excel date serial, YYYY-MM-DD, and day-first DD-MM-YYYY /
 * DD/MM/YYYY / DD.MM.YYYY (two-digit years are 20xx). Returns null when it is not a real date.
 */
export function parseDate(raw: string): string | null {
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

/**
 * Turns a VENDOR sheet into payments. Columns are found by their header: Date, Vendor, Payment Wallet,
 * Amount and an optional Description, in any order (only Date and Amount are required). Without a header
 * row: 3 columns = Date, Payment Wallet, Amount; 4 or more = Date, Vendor, Payment Wallet, Amount, Description.
 * Rows that cannot be read are skipped and reported in `warnings`.
 */
export function rowsToPayments(rows: string[][]): { rows: SheetRow[]; warnings: string[] } {
  if (!rows.length) throw new SheetError("The file is empty");
  const found = headerColumns(rows[0], VENDOR_FIELDS);
  const isHeader = found.date !== undefined && found.amount !== undefined && !rows[0].some(c => parseAmount(c) || parseDate(c));
  const width = Math.max(...rows.slice(0, 20).map(r => r.length));
  const col: Partial<Record<keyof SheetRow, number>> = isHeader ? found
    : width >= 4 ? { date: 0, vendor: 1, wallet: 2, amount: 3, description: 4 } : { date: 0, wallet: 1, amount: 2 };
  if (!isHeader && (found.date !== undefined || found.amount !== undefined) && !rows[0].some(c => parseAmount(c) || parseDate(c))) {
    throw new SheetError("The header row needs at least a Date and an Amount column");
  }
  const get = (r: string[], k: keyof SheetRow) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const out: SheetRow[] = [];
  const warnings: string[] = [];
  for (let i = isHeader ? 1 : 0; i < rows.length; i++) {
    const r = rows[i];
    const line = i + 1;
    const date = parseDate(get(r, "date"));
    const amount = parseAmount(get(r, "amount"));
    if (!date) { warnings.push(`Row ${line}: date "${get(r, "date")}" not recognised — skipped (use DD-MM-YYYY or YYYY-MM-DD)`); continue; }
    if (!amount) { warnings.push(`Row ${line}: amount "${get(r, "amount")}" is not a positive number — skipped`); continue; }
    out.push({ date, amount, wallet: get(r, "wallet"), vendor: get(r, "vendor").slice(0, 200), description: get(r, "description").slice(0, 500) });
  }
  if (!out.length) throw new SheetError(`No usable rows found.${warnings.length ? ` ${warnings[0]}` : ""}`);
  if (out.length > 20_000) throw new SheetError("Too many rows (20,000 at most per upload)");
  return { rows: out, warnings };
}

/** A VENDOR voucher as grouped from the sheet; `vendor` is the name from the sheet ("" = default vendor). */
export interface VendorDay {
  number: string;
  date: string;
  description: string;
  vendor: string;
  payments: { wallet: string; amount: string }[];
}

/**
 * One voucher per vendor per date: oldest date first, vendors in the order they first appear that day,
 * payments in file order. Voucher numbers start at `firstNumber` (blank = left for the user to fill in)
 * and go up by 1 per voucher. The description is the first one given in the group, else `description`.
 */
export function groupByDate(rows: SheetRow[], firstNumber = "", description = "Advertising Services"): VendorDay[] {
  const groups = new Map<string, SheetRow[]>();
  for (const r of rows) {
    const key = `${r.date}\u0000${r.vendor.toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const keys = [...groups.keys()];
  keys.sort((a, b) => (a.slice(0, 10) < b.slice(0, 10) ? -1 : a.slice(0, 10) > b.slice(0, 10) ? 1 : keys.indexOf(a) - keys.indexOf(b)));
  return keys.map((key, i) => {
    const g = groups.get(key)!;
    return {
      number: firstNumber ? incrementNumber(firstNumber, i) : "",
      date: g[0].date,
      description: g.find(r => r.description)?.description ?? description,
      vendor: g[0].vendor,
      payments: g.map(r => ({ wallet: r.wallet, amount: r.amount })),
    };
  });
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

/**
 * Finds columns by header text. `fields` is checked in order and each header cell goes to the first
 * field (not yet taken) whose pattern matches it.
 */
function headerColumns<K extends string>(row: string[], fields: [K, RegExp][]): Partial<Record<K, number>> {
  const out: Partial<Record<K, number>> = {};
  row.map(c => c.trim().toLowerCase()).forEach((h, i) => {
    const hit = fields.find(([k, re]) => out[k] === undefined && re.test(h));
    if (hit) out[hit[0]] = i;
  });
  return out;
}

/** One SALES row as read from the sheet (Bill To and wallet are names/addresses, matched later). */
export interface SalesSheetRow { client: string; number: string; date: string; description: string; amount: string; wallet: string }

export interface SalesFill {
  /** Number for the first row when the sheet has none; later blanks count up from the row above. */
  firstNumber: string;
  /** Date for the first row when the sheet has none; later blanks step from the row above. */
  startDate: string;
  step: "day" | "month";
  /** One invoice per Bill To per date, amounts added up (for daily payment sheets). */
  combine?: boolean;
  /** Used when a row and every row above it have no description. */
  description: string;
}

const SALES_FIELDS: [keyof SalesSheetRow, RegExp][] = [
  ["wallet", /wallet|address|pay(ment)?\s*to/u],
  ["date", /date/u],
  ["amount", /amount|total|price|value|usd/u],
  ["description", /desc|item|service|detail|particular/u],
  ["number", /number|invoice|^no\.?$|^#$|ref/u],
  ["client", /client|bill|customer|company|name|party/u],
];

/**
 * SALES sheet → one invoice per row. Columns found by header (Bill To, Invoice Number, Date, Description,
 * Amount, Payment Wallet — any order, only Amount required); without a header the order is exactly that.
 * Blank number = row above + 1 (first row: `firstNumber`); blank date = row above + 1 day / month
 * (first row: `startDate`); blank description = the row above's. Blank Bill To / wallet stay blank
 * (the default selected on the page is used).
 */
export function rowsToSales(rows: string[][], fill: SalesFill, combine = false): { rows: SalesSheetRow[]; warnings: string[] } {
  if (!rows.length) throw new SheetError("The file is empty");
  const found = headerColumns(rows[0], SALES_FIELDS);
  // A header row has an Amount-like title and no amounts or dates in it.
  const isHeader = found.amount !== undefined && !rows[0].some(c => parseAmount(c) || parseDate(c));
  // Without a header: 4 columns = Date, Client, Wallet, Amount; otherwise the full order below.
  const width = Math.max(...rows.slice(0, 20).map(r => r.length));
  const col: Partial<Record<keyof SalesSheetRow, number>> = isHeader ? found
    : width === 4 ? { date: 0, client: 1, wallet: 2, amount: 3 } : { client: 0, number: 1, date: 2, description: 3, amount: 4, wallet: 5 };
  const get = (r: string[], k: keyof SalesSheetRow) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const warnings: string[] = [];

  // 1. Read rows; a blank date continues from the row above.
  type Raw = { line: number; client: string; number: string; date: string; description: string; amount: string; wallet: string };
  let raw: Raw[] = [];
  for (let i = isHeader ? 1 : 0; i < rows.length; i++) {
    const r = rows[i];
    const line = i + 1;
    const amount = parseAmount(get(r, "amount"));
    if (!amount) { warnings.push(`Row ${line}: amount "${get(r, "amount")}" is not a positive number — skipped`); continue; }
    const rawDate = get(r, "date");
    const prev = raw[raw.length - 1];
    let date: string | null;
    if (rawDate) {
      date = parseDate(rawDate);
      if (!date) { warnings.push(`Row ${line}: date "${rawDate}" not recognised — skipped (use DD-MM-YYYY or YYYY-MM-DD)`); continue; }
    } else if (prev) date = fill.step === "day" ? addDays(prev.date, 1) : addMonths(prev.date, 1);
    else if (isIsoDate(fill.startDate)) date = fill.startDate;
    else { warnings.push(`Row ${line}: no date and no start date — skipped`); continue; }
    raw.push({ line, client: get(r, "client"), number: get(r, "number"), date, description: get(r, "description"), amount, wallet: get(r, "wallet") });
  }
  if (!raw.length) throw new SheetError(`No usable rows found.${warnings.length ? ` ${warnings[0]}` : ""}`);

  // 2. Optionally one invoice per client per day: amounts added up, oldest date first.
  if (combine) {
    const groups = new Map<string, Raw[]>();
    for (const r of raw) {
      const key = `${r.date}\u0000${r.client.toLowerCase()}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    raw = [...groups.values()]
      .map((g, order) => ({ g, order }))
      .sort((a, b) => (a.g[0].date < b.g[0].date ? -1 : a.g[0].date > b.g[0].date ? 1 : a.order - b.order))
      .map(({ g }) => {
        const wallets = [...new Set(g.map(r => r.wallet).filter(Boolean))];
        if (wallets.length > 1) {
          warnings.push(`${g[0].client || "Default Bill To"} on ${g[0].date}: ${wallets.length} different wallets — the invoice shows the first (${wallets[0]})`);
        }
        return {
          ...g[0],
          number: g.find(r => r.number)?.number ?? "",
          description: g.find(r => r.description)?.description ?? "",
          amount: g.reduce((s, r) => s.plus(r.amount), new Decimal(0)).toFixed(),
          wallet: wallets[0] ?? "",
        };
      });
  }

  // 3. Blank numbers count on from the invoice above; blank descriptions copy it.
  const out: SalesSheetRow[] = [];
  for (const r of raw) {
    const prev = out[out.length - 1];
    out.push({
      client: r.client, date: r.date, amount: r.amount, wallet: r.wallet,
      number: r.number || (prev ? incrementNumber(prev.number) : fill.firstNumber.trim() || "INV-0001"),
      description: r.description || prev?.description || fill.description.trim() || "Advertising Services",
    });
  }
  if (out.length > 500) throw new SheetError(`Too many invoices (${out.length}) — 500 at most per upload`);
  return { rows: out, warnings };
}

export interface PartySheetRow { name: string; address: string; contact: string }

type PartyField = keyof PartySheetRow | "email" | "phone";
const PARTY_FIELDS: [PartyField, RegExp][] = [
  ["address", /address|addr|location/u],
  ["email", /e-?mail/u],
  ["phone", /phone|mobile|tel|whatsapp/u],
  ["contact", /contact/u],
  // Whole-cell match only, so a first row like "Example Company Ltd" is not taken for a header.
  ["name", /^((company|client|customer|party)\s*)?(name|company|client|customer|party|bill\s*to)(\s*\/.*)?$/u],
];

/**
 * Company / client list → profiles. Columns by header (Name, Address, Contact — or separate Email and
 * Phone columns, which are joined); without a header: A = Name, B = Address, C = Contact.
 */
export function rowsToParties(rows: string[][]): { rows: PartySheetRow[]; warnings: string[] } {
  if (!rows.length) throw new SheetError("The file is empty");
  const found = headerColumns(rows[0], PARTY_FIELDS);
  const isHeader = found.name !== undefined;
  const col: Partial<Record<PartyField, number>> = isHeader ? found : { name: 0, address: 1, contact: 2 };
  const get = (r: string[], k: PartyField) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const out: PartySheetRow[] = [];
  const warnings: string[] = [];
  for (let i = isHeader ? 1 : 0; i < rows.length; i++) {
    const r = rows[i];
    const name = get(r, "name");
    if (!name) { warnings.push(`Row ${i + 1}: no name — skipped`); continue; }
    const contact = [get(r, "contact"), get(r, "email"), get(r, "phone")].filter(Boolean).join(" · ");
    out.push({ name: name.slice(0, 200), address: get(r, "address").slice(0, 500), contact: contact.slice(0, 200) });
  }
  if (!out.length) throw new SheetError("No names found — the first column (or a \"Name\" column) must hold the company name");
  if (out.length > 1000) throw new SheetError("Too many rows (1,000 at most per import)");
  return { rows: out, warnings };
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

/** VENDOR sample: two vendors, two payments to one vendor on the same day (summed into one voucher). */
export function sampleXlsx(): Promise<Buffer> {
  return writeXlsx("Payments", [
    ["Date", "Vendor", "Payment Wallet", "Amount", "Description"],
    ["01-12-2026", "Example Vendor A", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "120.50", "Server hosting"],
    ["01-12-2026", "Example Vendor A", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "80", ""],
    ["01-12-2026", "Example Vendor B", "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T", "45.25", "Design work"],
    ["02-12-2026", "Example Vendor A", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "210", "Server hosting"],
  ], [13, 22, 50, 12, 24], [3]);
}

/**
 * SALES sample: Date, Client, Payment Wallet, Amount. With "one invoice per client per day" on, the two
 * 7searchppc rows on 01-12-2026 become one invoice of 2,000.
 */
export function sampleSalesXlsx(): Promise<Buffer> {
  return writeXlsx("Invoices", [
    ["Date", "Client", "Payment Wallet", "Amount", "Invoice Number", "Description"],
    ["01-12-2026", "7searchppc", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "1500", "INV-0001", "Advertising Services"],
    ["01-12-2026", "7searchppc", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "500", "", ""],
    ["02-12-2026", "7searchppc", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "1650", "", ""],
    ["03-12-2026", "7searchppc", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "900", "", ""],
  ], [13, 24, 50, 12, 16, 24], [3]);
}

/** Company / client list sample for bulk import. */
export function samplePartiesXlsx(): Promise<Buffer> {
  return writeXlsx("Companies", [
    ["Name", "Address", "Contact"],
    ["7searchppc", "29079 Whitegate Highland, CA 92346", ""],
    ["Example Client Ltd.", "12 Example Street, Example City", "accounts@example.com"],
  ], [28, 50, 30]);
}
