// Word (.docx) documents for the two invoice modes.
//   FROM: our company's fixed orange invoice template.
//   TO:   a daily payments record issued by the selected Company profile (one clean teal template).
import {
  AlignmentType, BorderStyle, Document, Footer, ImageRun, Packer, Paragraph, ShadingType, Table, TableCell, VerticalAlignTable,
  TableLayoutType, TableRow, TextRun, WidthType,
} from "docx";
import type { IBorderOptions, ITableCellBorders } from "docx";
import { displayDate, money } from "../../shared/invoices";
import type { InvoiceParty } from "../../shared/invoices";

const PAGE_W = 11906, MARGIN = 720, CONTENT = PAGE_W - MARGIN * 2; // A4, 0.5" margins (twips)

const NONE: IBorderOptions = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const NO_BORDERS: ITableCellBorders = { top: NONE, bottom: NONE, left: NONE, right: NONE };
const TABLE_NO_BORDERS = { top: NONE, bottom: NONE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE };
const line = (color: string, size = 4): IBorderOptions => ({ style: BorderStyle.SINGLE, size, color });
const allBorders = (color: string, size = 4): ITableCellBorders => ({ top: line(color, size), bottom: line(color, size), left: line(color, size), right: line(color, size) });

interface Theme { accent: string; soft: string; text: string; muted: string; font: string }
const ORANGE: Theme = { accent: "F97316", soft: "FFF7ED", text: "1F2937", muted: "6B7280", font: "Calibri" };
const TEAL: Theme = { accent: "0F766E", soft: "F0FDFA", text: "1F2937", muted: "6B7280", font: "Calibri" };

// ── Images ─────────────────────────────────────────────────────────────

interface Logo { type: "png" | "jpg"; data: Buffer; width: number; height: number }

/** PNG/JPEG data URL → bytes and pixel size; null when it is not a PNG or JPEG. */
export function readLogo(dataUrl: string | null): Logo | null {
  if (!dataUrl) return null;
  const m = /^data:image\/(png|jpe?g);base64,(.+)$/u.exec(dataUrl);
  if (!m) return null;
  const data = Buffer.from(m[2], "base64");
  if (m[1] === "png") {
    if (data.length < 24 || data.readUInt32BE(12) !== 0x49484452) return null; // IHDR
    return { type: "png", data, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  // JPEG: walk the segments to the first SOFn marker.
  let i = 2;
  while (i + 9 < data.length) {
    if (data[i] !== 0xff) return null;
    const marker = data[i + 1];
    const len = data.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { type: "jpg", data, height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

/** Logo scaled to fit inside a box (pixels), keeping its shape. */
function logoRun(logo: Logo, maxW: number, maxH: number): ImageRun {
  const scale = Math.min(maxW / logo.width, maxH / logo.height, 1);
  return new ImageRun({
    type: logo.type, data: logo.data,
    transformation: { width: Math.max(1, Math.round(logo.width * scale)), height: Math.max(1, Math.round(logo.height * scale)) },
  });
}

// ── Building blocks ────────────────────────────────────────────────────

const run = (text: string, t: Theme, o: { bold?: boolean; size?: number; color?: string; font?: string; italics?: boolean } = {}) =>
  new TextRun({ text, bold: o.bold, italics: o.italics, size: o.size ?? 20, color: o.color ?? t.text, font: o.font ?? t.font });

const para = (children: TextRun[] | ImageRun[], o: { align?: (typeof AlignmentType)[keyof typeof AlignmentType]; after?: number; before?: number } = {}) =>
  new Paragraph({ children, alignment: o.align, spacing: { after: o.after ?? 40, before: o.before ?? 0 } });

const cell = (children: (Paragraph | Table)[], width: number, o: {
  borders?: ITableCellBorders; fill?: string; valign?: (typeof VerticalAlignTable)[keyof typeof VerticalAlignTable];
  margins?: { top: number; bottom: number; left: number; right: number };
} = {}) => new TableCell({
  children, width: { size: width, type: WidthType.DXA }, borders: o.borders ?? NO_BORDERS,
  shading: o.fill ? { type: ShadingType.CLEAR, fill: o.fill, color: "auto" } : undefined,
  verticalAlign: o.valign ?? VerticalAlignTable.TOP,
  margins: o.margins ?? { top: 60, bottom: 60, left: 100, right: 100 },
});

const table = (rows: TableRow[], widths: number[], borders = TABLE_NO_BORDERS) => new Table({
  rows, columnWidths: widths, width: { size: widths.reduce((a, b) => a + b, 0), type: WidthType.DXA },
  layout: TableLayoutType.FIXED, borders,
});

/** Lines of a multi-line address as separate paragraphs. */
const lines = (text: string, t: Theme, o: { size?: number; color?: string } = {}) =>
  text.split(/\r?\n|,\s*(?=\S)/u).map(s => s.trim()).filter(Boolean)
    .map(s => para([run(s, t, { size: o.size ?? 18, color: o.color ?? t.muted })], { after: 0 }));

/** Solid colour bar across the content width. */
const bar = (t: Theme, height = 240) => table([new TableRow({
  height: { value: height, rule: "exact" },
  children: [cell([new Paragraph({ children: [] })], CONTENT, { fill: t.accent, margins: { top: 0, bottom: 0, left: 0, right: 0 } })],
})], [CONTENT]);

/** Header row: logo (only when one is uploaded) | name, address, contact | big title. Without a logo the name starts at the left edge. */
function header(party: InvoiceParty, title: string, t: Theme): Table {
  const logo = readLogo(party.logo);
  const titleWidth = CONTENT - 1250 - 5400;
  const w = logo ? [1250, 5400, titleWidth] : [CONTENT - titleWidth, titleWidth];
  const details = cell([
    para([run(party.name, t, { bold: true, size: 28 })], { after: 40 }),
    ...lines(party.address, t),
    ...(party.contact ? [para([run(party.contact, t, { size: 18, color: t.muted })], { after: 0 })] : []),
  ], logo ? w[1] : w[0], { valign: VerticalAlignTable.CENTER, margins: { top: 60, bottom: 60, left: logo ? 200 : 0, right: 100 } });
  return table([new TableRow({
    height: { value: 1150, rule: "atLeast" },
    children: [
      ...(logo ? [cell([para([logoRun(logo, 90, 70)], { after: 0 })], w[0], { valign: VerticalAlignTable.CENTER })] : []),
      details,
      cell([para([run(title, t, { bold: true, size: title.length > 12 ? 36 : 52, color: t.accent })], { align: AlignmentType.RIGHT, after: 0 })],
        titleWidth, { valign: VerticalAlignTable.CENTER }),
    ],
  })], w);
}

const divider = (t: Theme) => new Paragraph({
  children: [], spacing: { before: 120, after: 200 },
  border: { bottom: { style: BorderStyle.SINGLE, size: 18, color: t.accent, space: 1 } },
});

const label = (text: string, t: Theme) => para([run(text, t, { bold: true, size: 18, color: t.accent })], { after: 60 });

/** Two columns: left block | right list of "Label: value" lines. */
function twoBlocks(leftLabel: string, left: Paragraph[], rightLabel: string, right: [string, string][], t: Theme): Table {
  const w = [CONTENT / 2, CONTENT / 2];
  return table([new TableRow({
    children: [
      cell([label(leftLabel, t), ...left], w[0], { margins: { top: 0, bottom: 0, left: 0, right: 200 } }),
      cell([label(rightLabel, t), ...right.map(([k, v]) => para([run(`${k}  `, t, { size: 20, color: t.muted }), run(v, t, { bold: true, size: 20 })], { after: 40 }))],
        w[1], { margins: { top: 0, bottom: 0, left: 200, right: 0 } }),
    ],
  })], w);
}

const spacer = (after = 200) => new Paragraph({ children: [], spacing: { after } });

function footer(text: string, t: Theme): Footer {
  return new Footer({
    children: [new Paragraph({
      alignment: AlignmentType.CENTER, spacing: { before: 0, after: 0 },
      shading: { type: ShadingType.CLEAR, fill: t.accent, color: "auto" },
      children: [run(text, t, { size: 18, color: "FFFFFF", bold: true })],
    })],
  });
}

const document = (t: Theme, children: (Paragraph | Table)[], footerText: string) => new Document({
  styles: { default: { document: { run: { font: t.font, size: 20, color: t.text } } } },
  sections: [{
    properties: { page: { size: { width: PAGE_W, height: 16838 }, margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN, footer: 360 } } },
    footers: { default: footer(footerText, t) },
    children,
  }],
});

// ── FROM: our company's invoice (orange) ──────────────────────────────

export interface FromInvoice {
  sender: InvoiceParty;
  client: InvoiceParty;
  number: string;
  date: string;
  /** One or more lines; the total is `amount`. */
  lines: { description: string; amount: string }[];
  amount: string;
  wallet: { label: string; address: string } | null;
}

export async function fromInvoiceDocx(inv: FromInvoice): Promise<Buffer> {
  const t = ORANGE;
  const w = [CONTENT - 3000, 3000];
  const head = (text: string, align: (typeof AlignmentType)[keyof typeof AlignmentType]) =>
    para([run(text, t, { bold: true, size: 18, color: "FFFFFF" })], { align, after: 0 });
  const items = table([
    new TableRow({ tableHeader: true, children: [
      cell([head("DESCRIPTION", AlignmentType.LEFT)], w[0], { fill: t.accent, borders: allBorders(t.accent) }),
      cell([head("AMOUNT (USD)", AlignmentType.RIGHT)], w[1], { fill: t.accent, borders: allBorders(t.accent) }),
    ] }),
    ...inv.lines.map(l => new TableRow({ height: { value: inv.lines.length > 1 ? 420 : 600, rule: "atLeast" }, children: [
      cell([para([run(l.description, t)], { after: 0 })], w[0], { borders: allBorders("D1D5DB"), valign: VerticalAlignTable.CENTER }),
      cell([para([run(money(l.amount), t)], { align: AlignmentType.RIGHT, after: 0 })], w[1], { borders: allBorders("D1D5DB"), valign: VerticalAlignTable.CENTER }),
    ] })),
    new TableRow({ children: [
      cell([para([run("TOTAL", t, { bold: true, size: 22 })], { align: AlignmentType.RIGHT, after: 0 })], w[0], { fill: t.soft, borders: allBorders("D1D5DB") }),
      cell([para([run(`USD ${money(inv.amount)}`, t, { bold: true, size: 22, color: t.accent })], { align: AlignmentType.RIGHT, after: 0 })], w[1], { fill: t.soft, borders: allBorders("D1D5DB") }),
    ] }),
  ], w);
  const walletBox = inv.wallet ? [spacer(300), table([new TableRow({ children: [cell([
    label("PAYMENT WALLET", t),
    para([run(`${inv.wallet.label} :  `, t, { bold: true, size: 20 }), run(inv.wallet.address, t, { size: 20, font: "Consolas" })], { after: 0 }),
  ], CONTENT, { fill: t.soft, borders: allBorders(t.accent, 12), margins: { top: 160, bottom: 160, left: 240, right: 240 } })] })], [CONTENT])] : [];

  const doc = document(t, [
    bar(t),
    spacer(160),
    header(inv.sender, "INVOICE", t),
    divider(t),
    twoBlocks("BILL TO", [para([run(inv.client.name, t, { bold: true, size: 22 })], { after: 40 }), ...lines(inv.client.address, t, { size: 20 }),
      ...(inv.client.contact ? [para([run(inv.client.contact, t, { size: 20, color: t.muted })], { after: 0 })] : [])],
    "INVOICE DETAILS", [["Invoice No:", inv.number], ["Date:", displayDate(inv.date)]], t),
    spacer(300),
    items,
    ...walletBox,
  ], `Thank you for your business${inv.sender.contact ? `  ·  ${inv.sender.contact}` : ""}`);
  return Packer.toBuffer(doc);
}

// ── TO: daily payments record (teal) ──────────────────────────────────

/** VENDOR payment voucher: issued by our company, Paid To the vendor. */
export interface DayDocument {
  company: InvoiceParty;
  vendor: InvoiceParty;
  title: string;
  currency: string;
  number: string;
  date: string;
  description: string;
  /** `description` = that line's text (line 1 uses the voucher's description). */
  payments: { wallet: string; amount: string; description?: string }[];
  total: string;
  wallets: string[];
}

export async function dayRecordDocx(rec: DayDocument): Promise<Buffer> {
  const t = TEAL;
  const cur = rec.currency.trim();
  const w = [700, CONTENT - 700 - 2600, 2600];
  const head = (text: string, align: (typeof AlignmentType)[keyof typeof AlignmentType]) =>
    para([run(text, t, { bold: true, size: 18, color: "FFFFFF" })], { align, after: 0 });
  const body = (i: number) => ({ borders: allBorders("D1D5DB"), fill: i % 2 ? "F9FAFB" : undefined });
  const payments = table([
    new TableRow({ tableHeader: true, children: [
      cell([head("#", AlignmentType.CENTER)], w[0], { fill: t.accent, borders: allBorders(t.accent) }),
      cell([head("DESCRIPTION", AlignmentType.LEFT)], w[1], { fill: t.accent, borders: allBorders(t.accent) }),
      cell([head(`AMOUNT${cur ? ` (${cur})` : ""}`, AlignmentType.RIGHT)], w[2], { fill: t.accent, borders: allBorders(t.accent) }),
    ] }),
    ...rec.payments.map((p, i) => new TableRow({ children: [
      cell([para([run(String(i + 1), t, { size: 18 })], { align: AlignmentType.CENTER, after: 0 })], w[0], body(i)),
      cell([para([run((i === 0 ? rec.description : p.description) || rec.description || "Payment", t, { size: 20 })], { after: 0 })], w[1], body(i)),
      cell([para([run(money(p.amount), t, { size: 20 })], { align: AlignmentType.RIGHT, after: 0 })], w[2], body(i)),
    ] })),
    new TableRow({ children: [
      cell([para([], { after: 0 })], w[0], { fill: t.soft, borders: allBorders("D1D5DB") }),
      cell([para([run(`TOTAL  (${rec.payments.length} payment${rec.payments.length === 1 ? "" : "s"})`, t, { bold: true, size: 22 })], { align: AlignmentType.RIGHT, after: 0 })], w[1], { fill: t.soft, borders: allBorders("D1D5DB") }),
      cell([para([run(`${cur ? `${cur} ` : ""}${money(rec.total)}`, t, { bold: true, size: 22, color: t.accent })], { align: AlignmentType.RIGHT, after: 0 })], w[2], { fill: t.soft, borders: allBorders("D1D5DB") }),
    ] }),
  ], w);
  const walletBox = rec.wallets.length ? [spacer(300), table([new TableRow({ children: [cell([
    label(rec.wallets.length === 1 ? "PAYMENT WALLET" : "PAYMENT WALLETS", t),
    ...rec.wallets.map(a => para([run(a, t, { size: 18, font: "Consolas" })], { after: 20 })),
  ], CONTENT, { fill: t.soft, borders: { ...NO_BORDERS, left: line(t.accent, 24) }, margins: { top: 140, bottom: 140, left: 240, right: 240 } })] })], [CONTENT])] : [];

  const doc = document(t, [
    bar(t, 120),
    spacer(160),
    header(rec.company, rec.title.toUpperCase(), t),
    divider(t),
    twoBlocks("PAID TO", [para([run(rec.vendor.name, t, { bold: true, size: 22 })], { after: 40 }), ...lines(rec.vendor.address, t, { size: 20 }),
      ...(rec.vendor.contact ? [para([run(rec.vendor.contact, t, { size: 20, color: t.muted })], { after: 0 })] : [])],
    "VOUCHER DETAILS", [["Voucher No:", rec.number], ["Date:", displayDate(rec.date)], ["Payments:", String(rec.payments.length)]], t),
    spacer(160),
    payments,
    ...walletBox,
  ], `${rec.company.name}${rec.company.contact ? `  ·  ${rec.company.contact}` : ""}`);
  return Packer.toBuffer(doc);
}
