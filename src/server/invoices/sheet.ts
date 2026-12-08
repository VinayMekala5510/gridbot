// TO mode upload: reads a 3-column sheet (Date, Payment Wallet, Amount) from .xlsx or .csv, and groups
// the rows by date with their amounts summed. Also writes the sample .xlsx.
import Decimal from "decimal.js";
import JSZip from "jszip";
import { incrementNumber, isIsoDate } from "../../shared/invoices";
import type { DayRecord } from "../../shared/invoices";

export interface SheetRow { date: string; wallet: string; amount: string }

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

/** Simple CSV reader (comma or semicolon, quoted fields with "" escapes). */
export function readCsv(text: string): string[][] {
  const body = text.replace(/^﻿/u, "");
  const firstLine = body.split(/\r?\n/u)[0] ?? "";
  const sep = (firstLine.match(/;/gu)?.length ?? 0) > (firstLine.match(/,/gu)?.length ?? 0) ? ";" : ",";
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
 * Turns sheet rows into payments. Columns are found by their header (Date / Wallet / Amount);
 * without a header row they are taken as A = Date, B = Payment Wallet, C = Amount.
 * Rows that cannot be read are skipped and reported in `warnings`.
 */
export function rowsToPayments(rows: string[][]): { rows: SheetRow[]; warnings: string[] } {
  if (!rows.length) throw new SheetError("The file is empty");
  let col = { date: 0, wallet: 1, amount: 2 };
  let start = 0;
  const head = rows[0].map(c => c.trim().toLowerCase());
  const find = (re: RegExp) => head.findIndex(h => re.test(h));
  if (head.some(h => /date|wallet|amount/u.test(h))) {
    const date = find(/date/u), wallet = find(/wallet|address|account/u), amount = find(/amount|total|value/u);
    if (date < 0 || wallet < 0 || amount < 0) {
      throw new SheetError("The header row needs three columns: Date, Payment Wallet and Amount");
    }
    col = { date, wallet, amount };
    start = 1;
  }
  const out: SheetRow[] = [];
  const warnings: string[] = [];
  for (let i = start; i < rows.length; i++) {
    const r = rows[i];
    const line = i + 1;
    const date = parseDate(r[col.date] ?? "");
    const amount = parseAmount(r[col.amount] ?? "");
    const wallet = (r[col.wallet] ?? "").trim();
    if (!date) { warnings.push(`Row ${line}: date "${r[col.date] ?? ""}" not recognised — skipped (use DD-MM-YYYY or YYYY-MM-DD)`); continue; }
    if (!amount) { warnings.push(`Row ${line}: amount "${r[col.amount] ?? ""}" is not a positive number — skipped`); continue; }
    out.push({ date, wallet, amount });
  }
  if (!out.length) throw new SheetError(`No usable rows found.${warnings.length ? ` ${warnings[0]}` : ""}`);
  if (out.length > 20_000) throw new SheetError("Too many rows (20,000 at most per upload)");
  return { rows: out, warnings };
}

/**
 * One record per date (oldest first), every payment of that date kept in file order. Record numbers
 * start at `firstNumber` (blank = left for the user to fill in) and go up by 1 per day.
 */
export function groupByDate(rows: SheetRow[], firstNumber = "", description = "Daily sales"): DayRecord[] {
  const byDate = new Map<string, SheetRow[]>();
  for (const r of rows) byDate.set(r.date, [...(byDate.get(r.date) ?? []), r]);
  return [...byDate.keys()].sort().map((date, i) => ({
    number: firstNumber ? incrementNumber(firstNumber, i) : "",
    date,
    description,
    payments: byDate.get(date)!.map(r => ({ wallet: r.wallet, amount: r.amount })),
  }));
}

/** Total of a day's payments. */
export function dayTotal(day: Pick<DayRecord, "payments">): string {
  return day.payments.reduce((s, p) => s.plus(p.amount || 0), new Decimal(0)).toFixed();
}

/** Distinct wallets of a day, in first-seen order (blank ones left out). */
export function dayWallets(day: Pick<DayRecord, "payments">): string[] {
  return [...new Set(day.payments.map(p => p.wallet.trim()).filter(Boolean))];
}

/** Reads an uploaded .xlsx / .csv into payments. */
export async function readUpload(fileName: string, data: Buffer): Promise<{ rows: SheetRow[]; warnings: string[] }> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".csv") || lower.endsWith(".txt")) return rowsToPayments(readCsv(data.toString("utf8")));
  if (lower.endsWith(".xlsx")) return rowsToPayments(await readXlsx(data));
  if (lower.endsWith(".xls")) throw new SheetError("Old .xls files are not supported — save it as .xlsx or .csv in Excel");
  throw new SheetError("Upload an .xlsx or .csv file");
}

const esc = (s: string) => s.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

/** Sample .xlsx with the three columns and a few example rows (two on the same date, to show grouping). */
export async function sampleXlsx(): Promise<Buffer> {
  const rows = [
    ["Date", "Payment Wallet", "Amount"],
    ["01-12-2026", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "120.50"],
    ["01-12-2026", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "80"],
    ["01-12-2026", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "45.25"],
    ["02-12-2026", "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d", "210"],
  ];
  const cell = (ref: string, v: string, isNumber: boolean) =>
    isNumber ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`;
  const sheetRows = rows.map((r, i) =>
    `<row r="${i + 1}">${r.map((v, j) => cell(`${"ABC"[j]}${i + 1}`, v, i > 0 && j === 2)).join("")}</row>`).join("");
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file("xl/workbook.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Payments" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file("xl/_rels/workbook.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file("xl/worksheets/sheet1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="14" customWidth="1"/><col min="2" max="2" width="50" customWidth="1"/><col min="3" max="3" width="12" customWidth="1"/></cols><sheetData>${sheetRows}</sheetData></worksheet>`);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
