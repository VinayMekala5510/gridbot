// BILLING tab: printed-text bills on an uploaded layout image (shared by the server and the browser).

/** One printed text: left edge and baseline as fractions of the page width / height; size = font height / page width. */
export interface TextSpot { x: number; y: number; size: number }
/** The items list: first item's left edge and baseline; each item takes lineGap (fraction of page height). */
export interface ItemsSpot extends TextSpot { lineGap: number; doseSize: number; numbered: boolean }
export type BillingField = "name" | "age" | "sex" | "date";
export const BILLING_FIELDS: { key: BillingField; label: string }[] = [
  { key: "name", label: "Name" }, { key: "age", label: "Age" }, { key: "sex", label: "Sex" }, { key: "date", label: "Date" },
];
/** sans / serif are system fonts; vinay is the bundled Vinayfont; custom is the font uploaded in the BILLING tab. */
export type BillingFont = "sans" | "serif" | "vinay" | "custom";
export const BILLING_FONTS: { id: BillingFont; label: string }[] = [
  { id: "sans", label: "Sans" }, { id: "serif", label: "Serif" }, { id: "vinay", label: "Vinayfont" }, { id: "custom", label: "Custom font" },
];
/** The bundled font file (public/fonts). */
export const VINAYFONT_URL = "/fonts/Vinayfont-Regular.ttf";
export interface BillingPositions extends Record<BillingField, TextSpot> {
  items: ItemsSpot;
  color: string;
  font: BillingFont;
  /** Extra gap between letters for each font, as a fraction of the page width (negative = tighter). */
  spacing: Record<BillingFont, number>;
  /** Letter size for every printed text at once (1 = the sizes set per field). */
  textScale: number;
}

export interface BillingItem { name: string; dose: string }
export interface BillingFontInfo { fileName: string; updatedAt: number }
export interface BillingLayoutInfo { fileName: string; mime: string; width: number; height: number; updatedAt: number }
export interface BillingSetup {
  layout: BillingLayoutInfo | null;
  positions: BillingPositions;
  items: BillingItem[];
  itemsFile: string | null;
  /** The uploaded custom font, if any. */
  font: BillingFontInfo | null;
}
/** What the user fills in for one bill. */
export interface BillDraft { name: string; age: string; sex: string; date: string; lines: BillingItem[] }

/** Schedule shortcuts printed under an item (morning-afternoon-night). */
export const SCHEDULES = ["1-0-1", "0-0-1", "1-1-1", "0-1-0", "1-0-0", "0-0", "0-", "-0"] as const;

export const INK_COLORS: { id: string; label: string }[] = [
  { id: "#1b3f8b", label: "Blue" }, { id: "#111111", label: "Black" },
];

/** Default spots: the Name / Age / Sex / Date dotted line near the top of an A4 slip, items below it. */
export const DEFAULT_POSITIONS: BillingPositions = {
  name: { x: 0.145, y: 0.2395, size: 0.019 },
  age: { x: 0.643, y: 0.2395, size: 0.019 },
  sex: { x: 0.728, y: 0.2395, size: 0.019 },
  date: { x: 0.826, y: 0.2395, size: 0.0165 },
  items: { x: 0.125, y: 0.315, size: 0.02, lineGap: 0.042, doseSize: 0.016, numbered: true },
  color: "#1b3f8b",
  font: "sans",
  spacing: { sans: 0, serif: 0, vinay: 0, custom: 0 },
  textScale: 1,
};

/** Range of the Letter size control (share of the per-field sizes). */
export const TEXT_SCALE = { min: 0.5, max: 2, step: 0.05 } as const;
/** Letter spacing the slider offers, in pixels of the layout. */
export const SPACING_PX = { min: -6, max: 4, step: 0.5 } as const;
/** Letter spacing limit: ±2% of the page width (±25 px on a 1240 px layout). */
export const MAX_SPACING = 0.02;

const clamp = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

function spot(v: unknown, d: TextSpot): TextSpot {
  const o = (v ?? {}) as Partial<TextSpot>;
  return { x: clamp(o.x, 0, 1, d.x), y: clamp(o.y, 0, 1, d.y), size: clamp(o.size, 0.005, 0.08, d.size) };
}

/** The previous Blue (#1a3d9e) became #1b3f8b; any other #rrggbb is kept. */
function inkColor(v: unknown): string {
  if (typeof v !== "string" || !/^#[0-9a-f]{6}$/iu.test(v)) return DEFAULT_POSITIONS.color;
  const c = v.toLowerCase();
  return c === "#1a3d9e" ? "#1b3f8b" : c;
}

/** Saved positions with every value in range (missing or broken values fall back to the defaults). */
export function cleanPositions(v: unknown): BillingPositions {
  const o = (v ?? {}) as Partial<BillingPositions>;
  const d = DEFAULT_POSITIONS;
  const items = (o.items ?? {}) as Partial<ItemsSpot>;
  return {
    name: spot(o.name, d.name), age: spot(o.age, d.age), sex: spot(o.sex, d.sex), date: spot(o.date, d.date),
    items: {
      ...spot(items, d.items),
      lineGap: clamp(items.lineGap, 0.01, 0.2, d.items.lineGap),
      doseSize: clamp(items.doseSize, 0.005, 0.08, d.items.doseSize),
      numbered: typeof items.numbered === "boolean" ? items.numbered : d.items.numbered,
    },
    color: inkColor(o.color),
    font: BILLING_FONTS.some(f => f.id === o.font) ? o.font as BillingFont : d.font,
    spacing: Object.fromEntries(BILLING_FONTS.map(f => [f.id, clamp((o.spacing as Partial<Record<BillingFont, unknown>> | undefined)?.[f.id], -MAX_SPACING, MAX_SPACING, 0)])) as Record<BillingFont, number>,
    textScale: clamp(o.textScale, TEXT_SCALE.min, TEXT_SCALE.max, 1),
  };
}

const HEADER_ITEM = /^(items?|item name|name|food|foods?|product|products?|description|particulars|medicines?|menu)$/iu;
const HEADER_DOSE = /^(schedule|dose|dosage|timing|timings|frequency|sub ?line)$/iu;

/** Items from a spreadsheet: the "Item" column (else the first one), plus an optional "Schedule" column. */
export function itemsFromRows(rows: string[][]): { items: BillingItem[]; warnings: string[] } {
  const warnings: string[] = [];
  const first = (rows[0] ?? []).map(c => String(c ?? "").trim());
  let itemCol = first.findIndex(c => HEADER_ITEM.test(c));
  const doseCol = first.findIndex(c => HEADER_DOSE.test(c));
  const hasHeader = itemCol >= 0 || doseCol >= 0;
  if (itemCol < 0) itemCol = first.findIndex((_, j) => j !== doseCol);
  if (itemCol < 0) itemCol = 0;
  const seen = new Set<string>();
  const items: BillingItem[] = [];
  for (const row of rows.slice(hasHeader ? 1 : 0)) {
    const name = String(row[itemCol] ?? "").replace(/\s+/gu, " ").trim().slice(0, 120);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const dose = doseCol >= 0 ? String(row[doseCol] ?? "").trim().slice(0, 20) : "";
    items.push({ name, dose });
  }
  if (items.length > 5000) {
    warnings.push(`Only the first 5000 of ${items.length} items were kept`);
    items.length = 5000;
  }
  if (!items.length) warnings.push("No items found — put one item per row in the first column (or a column headed \"Item\")");
  return { items, warnings };
}

/** yyyy-mm-dd → dd-mm-yyyy (other text is printed as typed). */
export function printDate(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value.trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : value.trim();
}

/** One text to print: position and size as fractions (see TextSpot). */
export interface DrawOp { text: string; x: number; y: number; size: number; field: BillingField | "item" | "dose" }

/** Everything printed on a bill, in page fractions. Empty fields print nothing. */
export function billOps(p: BillingPositions, bill: BillDraft): DrawOp[] {
  const ops: DrawOp[] = [];
  const k = p.textScale;
  for (const { key } of BILLING_FIELDS) {
    const text = (key === "date" ? printDate(bill.date) : bill[key]).trim();
    if (text) ops.push({ text, ...p[key], size: p[key].size * k, field: key });
  }
  const it = p.items;
  let n = 0;
  for (const line of bill.lines) {
    const name = line.name.trim();
    const dose = line.dose.trim();
    if (!name && !dose) continue;
    const y = it.y + n * it.lineGap;
    n++;
    if (name) ops.push({ text: it.numbered ? `${n}. ${name}` : name, x: it.x, y, size: it.size * k, field: "item" });
    // The schedule sits under the item name, indented past the number.
    if (dose) ops.push({ text: dose, x: it.x + (it.numbered ? it.size * k * 1.6 : 0), y: y + it.lineGap * 0.45, size: it.doseSize * k, field: "dose" });
  }
  return ops;
}

/** How many item rows fit between the first item and the page bottom. */
export function itemsThatFit(p: BillingPositions): number {
  return Math.max(0, Math.floor((0.97 - p.items.y) / p.items.lineGap) + 1);
}

/** A one-page PDF holding a JPEG (DCT) image that fills an A4-wide page. */
export function jpegToPdf(jpeg: Uint8Array, widthPx: number, heightPx: number): Uint8Array {
  const w = 595.28;
  const h = Math.round((w * heightPx / widthPx) * 100) / 100;
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let size = 0;
  const push = (b: Uint8Array | string) => { const u = typeof b === "string" ? enc.encode(b) : b; parts.push(u); size += u.length; };
  const content = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const obj = (n: number, body: string) => { offsets[n] = size; push(`${n} 0 obj\n${body}\nendobj\n`); };
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  offsets[4] = size;
  push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${widthPx} /Height ${heightPx} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`);
  push(jpeg);
  push("\nendstream\nendobj\n");
  obj(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const xref = size;
  push(`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`);
  push(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
