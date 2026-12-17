// Reads Date, Amount and Tokens out of an invoice file (.pdf, .docx, .xlsx, .csv).
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import Decimal from "decimal.js";
import JSZip from "jszip";
import { parseDate, readCsv, readXlsx, SheetError } from "../invoices/sheet";

export class ExtractError extends Error {}

/** One piece of text and its column: points from the left for PDFs, column index × 1000 for tables. */
interface Cell { text: string; x: number }
/** One line of the document (a PDF text line, a table row, a paragraph). */
type Line = Cell[];

export interface Extracted { date: string | null; amount: string | null; tokens: string | null; wallet: string | null }
export interface ExtractResult { records: Extracted[]; warnings: string[] }

const COL = 1000;
const clean = (s: string) => s.replace(/ /gu, " ").replace(/\s+/gu, " ").trim();
const cellsOf = (texts: string[]): Line => texts.map((t, i) => ({ text: clean(t), x: i * COL })).filter(c => c.text);

// ---------- reading the files ----------

/** PDF text, line by line (items on the same baseline, split into cells where there is a visible gap). */
export async function pdfLines(data: Buffer): Promise<Line[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(data), disableFontFace: true, verbosity: 0,
      standardFontDataUrl: join(root, "standard_fonts") + "/",
    }).promise;
  } catch {
    throw new ExtractError("This PDF could not be opened (damaged or password-protected)");
  }
  const lines: Line[] = [];
  try {
    for (let p = 1; p <= Math.min(doc.numPages, 20); p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items = (content.items as { str?: string; transform?: number[]; width?: number; height?: number }[])
        .filter(i => typeof i.str === "string" && i.transform)
        .map(i => ({ str: i.str as string, x: i.transform![4], y: i.transform![5], w: i.width ?? 0, h: Math.abs(i.height ?? i.transform![3] ?? 10) || 10 }));
      // Rows: items whose baselines are within 3 pt, top of the page first.
      items.sort((a, b) => b.y - a.y || a.x - b.x);
      const rows: (typeof items)[] = [];
      for (const it of items) {
        const row = rows.find(r => Math.abs(r[0].y - it.y) <= 3);
        if (row) row.push(it); else rows.push([it]);
      }
      rows.sort((a, b) => b[0].y - a[0].y);
      for (const row of rows) {
        row.sort((a, b) => a.x - b.x);
        const line: Line = [];
        let end = -Infinity;
        // Blank runs are ignored: PDF writers often stretch them across the gap to the next column.
        for (const it of row) {
          if (!it.str.trim()) continue;
          const gap = it.x - end;
          const last = line[line.length - 1];
          if (last && gap < Math.max(6, it.h * 0.9)) last.text += (gap > it.h * 0.15 && !it.str.startsWith(" ") ? " " : "") + it.str;
          else line.push({ text: it.str, x: it.x });
          end = it.x + it.w;
        }
        const out = line.map(c => ({ ...c, text: clean(c.text) })).filter(c => c.text);
        if (out.length) lines.push(out);
      }
    }
  } finally {
    await doc.destroy();
  }
  return lines;
}

const unescapeXml = (s: string) => s.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&apos;/gu, "'")
  .replace(/&#(\d+);/gu, (_m, n) => String.fromCodePoint(Number(n))).replace(/&amp;/gu, "&");

/** Text of a Word paragraph; tabs become cell breaks. */
function paragraphCells(xml: string): string[] {
  const parts = [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/gu)];
  const cells = [""];
  for (const m of parts) {
    if (m[1] !== undefined) cells[cells.length - 1] += unescapeXml(m[1]);
    else cells.push("");
  }
  return cells;
}

/** Word document text: each paragraph is a line (tabs split it into cells); each table row is a line of cells. */
async function docxLines(data: Buffer): Promise<Line[]> {
  let xml: string | undefined;
  try { xml = await (await JSZip.loadAsync(data)).file("word/document.xml")?.async("string"); } catch { /* below */ }
  if (!xml) throw new ExtractError("This is not a valid .docx file");
  const lines: Line[] = [];
  for (const m of xml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[\s>][\s\S]*?<\/w:p>/gu)) {
    if (m[0].startsWith("<w:tbl>")) {
      for (const row of m[0].matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/gu)) {
        const cells = [...row[0].matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/gu)]
          .map(tc => [...tc[0].matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/gu)].map(p => paragraphCells(p[0]).join(" ")).join(" "));
        const line = cellsOf(cells);
        if (line.length) lines.push(line);
      }
    } else {
      const line = cellsOf(paragraphCells(m[0]));
      if (line.length) lines.push(line);
    }
  }
  return lines;
}

// ---------- values ----------

const MONTH: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};
const MONTH_RE = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const pad = (n: number) => String(n).padStart(2, "0");
function isoOf(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d && y >= 2000 && y <= 2100 ? `${y}-${pad(m)}-${pad(d)}` : null;
}

/** First date in a piece of text: 2026-12-15, 15/12/2026, 15-12-26, 15 Dec 2026, December 15, 2026, 15th Dec, 2026. */
export function findDate(text: string, allowSerial = false): string | null {
  const s = text.toLowerCase();
  if (allowSerial && /^\d{5}(\.\d+)?$/u.test(s.trim())) return parseDate(s.trim());
  let m = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/u.exec(s);
  if (m) return isoOf(+m[1], +m[2], +m[3]);
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[\\s.-]*${MONTH_RE}\\.?[\\s,.-]*(\\d{4}|\\d{2})\\b`, "u").exec(s);
  if (m) return isoOf(+m[3], MONTH[m[2].slice(0, m[2].startsWith("sept") ? 4 : 3)] ?? MONTH[m[2].slice(0, 3)], +m[1]);
  m = new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, "u").exec(s);
  if (m) return isoOf(+m[3], MONTH[m[1].slice(0, 3)], +m[2]);
  m = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/u.exec(s);
  if (m) {
    // Day first (15/12/2026), unless the first number can only be a month (12/15/2026).
    const [a, b, y] = [+m[1], +m[2], +m[3]];
    return a <= 12 && b > 12 ? isoOf(y, a, b) : isoOf(y, b, a);
  }
  return null;
}

const GROUPED = String.raw`\d{1,3}(?:,\d{2})*(?:,\d{3})+`;
const NUMBER = new RegExp(`-?${GROUPED}(?:\\.\\d+)?|-?\\d+(?:\\.\\d+)?`, "u");
const decimal = (raw: string) => { try { return new Decimal(raw.replace(/,/gu, "")); } catch { return null; } };

/** Money in a piece of text: "$2,450.75", "USD 2450.75", "2,450.75 USDT" → "2450.75". Dates are not amounts. */
export function findAmount(text: string): string | null {
  const s = text.replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/gu, " ");
  const m = NUMBER.exec(s);
  const d = m ? decimal(m[0]) : null;
  return d && d.gt(0) ? d.toFixed() : null;
}

/** A token count: "1,250,000", "1.25M", "850K tokens" → "1250000". */
export function findTokens(text: string): string | null {
  const m = new RegExp(`(${GROUPED}(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)\\s*([kmb])?\\b`, "iu").exec(text.replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/gu, " "));
  if (!m) return null;
  const d = decimal(m[1]);
  if (!d || d.lte(0)) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? "").toLowerCase()] ?? 1;
  return d.times(mult).toFixed();
}

// ---------- labels ----------

type Field = "date" | "amount" | "tokens";
interface Label { re: RegExp; rank: number; skip?: RegExp }
/** Lower rank wins. "skip" rejects cells that match the label but mean something else. */
const LABELS: Record<Field, Label[]> = {
  date: [
    { re: /\b(invoice|issue|issued|billing|bill)\s*(date|dt\.?)\b|\bdate\s*of\s*(issue|invoice)\b|\bissued\s*on\b/iu, rank: 1 },
    { re: /\bdate\b/iu, rank: 2, skip: /\b(due|expir\w*|paid|payment|delivery|period|start|end|from|to|until)\b/iu },
  ],
  amount: [
    { re: /\b(grand\s*total|total\s*amount|invoice\s*(total|amount)|amount\s*(due|payable)|total\s*(due|payable)|balance\s*due|net\s*(payable|amount)|total\s*\(?(usd|usdt|inr)\)?)\b/iu, rank: 1, skip: /\btokens?\b/iu },
    { re: /\btotal\b/iu, rank: 2, skip: /\b(sub\s*-?\s*total|tokens?|tax|vat|gst|qty|quantity|items?|pages?|hours?)\b|subtotal/iu },
    { re: /\bamount\b/iu, rank: 3, skip: /\b(paid|tax|discount|tokens?)\b/iu },
  ],
  tokens: [
    { re: /\b(total\s*tokens|tokens?\s*(used|consumed|count|quantity|qty|issued|sold)|no\.?\s*of\s*tokens|number\s*of\s*tokens|token\s*(count|qty|quantity))\b/iu, rank: 1 },
    { re: /\btokens?\b/iu, rank: 2, skip: /\b(price|rate|per|cost|value|amount|address|id)\b/iu },
  ],
};
const finder = (f: Field, allowSerial: boolean) =>
  f === "date" ? (t: string) => findDate(t, allowSerial) : f === "amount" ? findAmount : findTokens;

interface Candidate { value: string; rank: number; order: number }

/** True when a cell carries any field label (Date, Total, Amount, Tokens, …). */
const isLabel = (text: string) => Object.values(LABELS).flat().some(l => l.re.test(text) && !l.skip?.test(text));
/** A number right at the end of some text ("Usage: 850K" → 850000). */
function numberBefore(text: string): string | null {
  const m = new RegExp(`(${GROUPED}(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)\\s*([kmb])?\\s*$`, "iu").exec(text);
  return m ? findTokens(m[0]) : null;
}

/** Every labelled value for a field: after the label in the same cell, in a cell to its right, or below it. */
function candidates(lines: Line[], field: Field, allowSerial: boolean): Candidate[] {
  const find = finder(field, allowSerial);
  const out: Candidate[] = [];
  let order = 0;
  lines.forEach((line, li) => {
    line.forEach((cell, ci) => {
      for (const label of LABELS[field]) {
        const hit = label.re.exec(cell.text);
        if (!hit || label.skip?.test(cell.text)) continue;
        // A count written before its word: "850K tokens".
        let value = field === "tokens" ? numberBefore(cell.text.slice(0, hit.index)) : null;
        // Text after the label in the same cell ("Total: $2,450.75").
        value ??= find(cell.text.slice(hit.index + hit[0].length).replace(/^[\s:#-]+/u, ""));
        // A cell to the right on the same line.
        for (let k = ci + 1; !value && k < line.length && k <= ci + 3; k++) {
          if (isLabel(line[k].text) && !/\d/u.test(line[k].text)) break;
          value = find(line[k].text);
        }
        // The cell below (a column header with its value on the next lines) — never a cell that has a label itself.
        for (let k = li + 1; !value && k < lines.length && k <= li + 4; k++) {
          const below = lines[k].reduce<Cell | null>((best, c) => {
            const d = Math.abs(c.x - cell.x);
            return d <= (cell.x % COL === 0 && c.x % COL === 0 ? 0 : 90) && (!best || d < Math.abs(best.x - cell.x)) ? c : best;
          }, null);
          if (below && isLabel(below.text)) break;
          if (below) value = find(below.text);
        }
        if (value) out.push({ value, rank: label.rank, order: order++ });
        break;
      }
    });
  });
  return out;
}

/** Best value: the strongest label; among equals the first date, the last total, the first token count. */
function pick(cs: Candidate[], field: Field): string | null {
  if (!cs.length) return null;
  const best = Math.min(...cs.map(c => c.rank));
  const top = cs.filter(c => c.rank === best);
  return (field === "amount" ? top[top.length - 1] : top[0]).value;
}

/** Date, Amount and Tokens of one invoice from its lines of text. */
export function extractFromLines(lines: Line[], allowSerial = false): Extracted {
  const all = lines.map(l => l.map(c => c.text).join("  ")).join("\n");
  let date = pick(candidates(lines, "date", allowSerial), "date");
  if (!date) {
    // No "Date" label: the first date that isn't a due/expiry date.
    for (const l of all.split("\n")) if (!/\b(due|expir)/iu.test(l) && (date = findDate(l))) break;
  }
  let amount = pick(candidates(lines, "amount", allowSerial), "amount");
  if (!amount) {
    // No total label: the largest amount written with a currency.
    const num = `${GROUPED}(?:\\.\\d+)?|\\d+(?:\\.\\d+)?`;
    const money = [...all.matchAll(new RegExp(`(?:[$€£₹]|\\b(?:usd|usdt|usdc|inr|eur|rs\\.?)\\b)\\s*(${num})|(${num})\\s*(?:usd|usdt|usdc|inr|eur)\\b`, "giu"))]
      .map(m => decimal(m[1] ?? m[2])).filter((d): d is Decimal => !!d && d.gt(0));
    if (money.length) amount = Decimal.max(...money).toFixed();
  }
  let tokens = pick(candidates(lines, "tokens", allowSerial), "tokens");
  if (!tokens) {
    const m = new RegExp(`(${GROUPED}|\\d+(?:\\.\\d+)?\\s*[kmb]?)\\s*tokens?\\b`, "iu").exec(all);
    if (m) tokens = findTokens(m[1]);
  }
  return { date, amount, tokens, wallet: findWalletIn(lines) };
}

// ---------- wallet address ----------

const B58 = "[1-9A-HJ-NP-Za-km-z]";
/** Formats that can't be mistaken for anything else: EVM, TRON, BTC bech32. */
const SURE_WALLET = new RegExp(`^(0x[0-9a-fA-F]{40}|T${B58}{33}|bc1[02-9ac-hj-np-z]{11,71})$`, "u");
/** Solana (32–44) and legacy BTC (1… / 3…, 26–35): base58 with digits and both cases — trusted only beside a wallet label. */
const BASE58_WALLET = new RegExp(`^${B58}{26,44}$`, "u");
const WALLET_LABEL = /\b(wallet|address|pay(ment)?\s*to|recipient|beneficiary|deposit|receiving)\b/iu;

/** The first wallet address in some text (`labelled` also accepts Solana / legacy BTC). */
export function findWallet(text: string, labelled = true): string | null {
  for (const raw of text.split(/[\s|,;()[\]<>"']+/u)) {
    const w = raw.replace(/^[:#.-]+|[:.]+$/gu, "");
    if (SURE_WALLET.test(w)) return w;
    if (labelled && BASE58_WALLET.test(w) && /\d/u.test(w) && /[a-z]/u.test(w) && /[A-Z]/u.test(w)) return w;
  }
  return null;
}

/** A wallet next to (or under) a "Wallet" / "Address" / "Pay to" label; else an unmistakable address anywhere. */
function findWalletIn(lines: Line[]): string | null {
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    for (let ci = 0; ci < line.length; ci++) {
      const hit = WALLET_LABEL.exec(line[ci].text);
      if (!hit) continue;
      const found = findWallet(line[ci].text.slice(hit.index + hit[0].length))
        ?? line.slice(ci + 1, ci + 3).map(c => findWallet(c.text)).find(Boolean)
        ?? (lines[li + 1] ? findWallet(lines[li + 1].map(c => c.text).join(" ")) : null);
      if (found) return found;
    }
  }
  for (const line of lines) for (const c of line) { const w = findWallet(c.text, false); if (w) return w; }
  return null;
}

// ---------- spreadsheets that list many invoices ----------

/**
 * A sheet with a header row (Date + Amount columns, Tokens optional) and two or more dated rows below it is a
 * list of invoices: one record per row. Anything else is one invoice. Returns null when it is not such a list.
 */
function sheetList(rows: string[][]): Extracted[] | null {
  const text = rows.map(r => r.join(" ")).join("\n");
  // A single invoice usually says what it totals to; a list of invoices doesn't.
  if (/\b(grand\s*total|total\s*amount|amount\s*due|balance\s*due|bill\s*to|invoice\s*(no|number|#))\b/iu.test(text)) return null;
  for (let h = 0; h < Math.min(rows.length, 15); h++) {
    const head = rows[h].map(c => clean(String(c ?? "")).toLowerCase());
    const col = (f: Field) => {
      for (const label of LABELS[f]) {
        const i = head.findIndex(c => label.re.test(c) && !label.skip?.test(c));
        if (i >= 0) return i;
      }
      return -1;
    };
    const dc = col("date"), ac = col("amount"), tc = col("tokens");
    const wc = head.findIndex(c => WALLET_LABEL.test(c));
    if (dc < 0 || ac < 0 || dc === ac) continue;
    const records = rows.slice(h + 1).map(r => ({
      date: findDate(String(r[dc] ?? ""), true),
      amount: findAmount(String(r[ac] ?? "")),
      tokens: tc >= 0 && tc !== ac ? findTokens(String(r[tc] ?? "")) : null,
      wallet: wc >= 0 ? findWallet(String(r[wc] ?? "")) : null,
    })).filter(r => r.date && (r.amount || r.tokens));
    if (records.length >= 2) return records;
  }
  return null;
}

// ---------- entry point ----------

/** Reads the invoice(s) in an uploaded file. */
export async function extractInvoices(fileName: string, data: Buffer): Promise<ExtractResult> {
  const lower = fileName.toLowerCase();
  const warnings: string[] = [];
  let lines: Line[];
  let allowSerial = false;
  if (lower.endsWith(".pdf") || data.subarray(0, 5).toString("latin1") === "%PDF-") {
    lines = await pdfLines(data);
    if (!lines.length) throw new ExtractError("No text found in this PDF (a scanned image?) — add the invoice by hand");
  } else if (lower.endsWith(".docx")) {
    lines = await docxLines(data);
  } else if (lower.endsWith(".xlsx") || lower.endsWith(".csv")) {
    let rows: string[][];
    try { rows = lower.endsWith(".csv") ? readCsv(data.toString("utf8")) : await readXlsx(data); } catch (err) {
      throw new ExtractError(err instanceof SheetError ? err.message : `Could not read ${fileName}`);
    }
    const list = sheetList(rows);
    if (list) return { records: list, warnings: [`${list.length} invoices found in this sheet`] };
    lines = rows.map(r => cellsOf(r.map(c => String(c ?? ""))));
    allowSerial = lower.endsWith(".xlsx");
  } else if (/\.(doc|xls)$/u.test(lower)) {
    throw new ExtractError(`Old .${lower.split(".").pop()} files are not supported — save it as .${lower.endsWith(".doc") ? "docx" : "xlsx"} or PDF`);
  } else {
    throw new ExtractError("Upload a .pdf, .docx, .xlsx or .csv invoice");
  }
  const rec = extractFromLines(lines, allowSerial);
  const missing = (["date", "amount", "tokens"] as const).filter(f => !rec[f]).map(f => f[0].toUpperCase() + f.slice(1));
  if (!rec.date && !rec.amount) throw new ExtractError("No invoice date or amount found in this file — add the invoice by hand");
  if (missing.length) warnings.push(`${missing.join(" and ")} not found — fill ${missing.length > 1 ? "them" : "it"} in on the row`);
  return { records: [rec], warnings };
}
