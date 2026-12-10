// Word (.docx) documents for the two invoice modes.
//   FROM: our company's fixed orange invoice template.
//   TO:   a daily payments record issued by the selected Company profile (one clean teal template).
import {
  AlignmentType, BorderStyle, Document, Footer, ImageRun, Packer, Paragraph, ShadingType, Table, TableCell, VerticalAlignTable,
  TableLayoutType, TableRow, TextRun, WidthType,
} from "docx";
import type { IBorderOptions, ITableCellBorders } from "docx";
import { displayDate, money } from "../../shared/invoices";
import { layoutSpec, MODEL_PALETTES } from "../../shared/invoices";
import type { InvoiceParty, LayoutSpec } from "../../shared/invoices";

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
  new TextRun({ text, bold: o.bold, italics: o.italics, size: o.size ?? 20, color: o.color ?? t.text, font: o.font ?? (t.font || undefined) });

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
const bar = (t: Theme, height = 240, W = CONTENT) => table([new TableRow({
  height: { value: height, rule: "exact" },
  children: [cell([new Paragraph({ children: [] })], W, { fill: t.accent, margins: { top: 0, bottom: 0, left: 0, right: 0 } })],
})], [W]);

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
function twoBlocks(leftLabel: string, left: Paragraph[], rightLabel: string, right: [string, string][], t: Theme, W = CONTENT): Table {
  const w = [Math.round(W / 2), W - Math.round(W / 2)];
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

/** Classic invoice content below the issuer block (Bill To + details, lines, total, wallet), W twips wide. */
function classicBody(inv: FromInvoice, t: Theme, W: number): (Paragraph | Table)[] {
  const w = [W - 3000, 3000];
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
  ], W, { fill: t.soft, borders: allBorders(t.accent, 12), margins: { top: 160, bottom: 160, left: 240, right: 240 } })] })], [W])] : [];

  return [
    twoBlocks("BILL TO", [para([run(inv.client.name, t, { bold: true, size: 22 })], { after: 40 }), ...lines(inv.client.address, t, { size: 20 }),
      ...(inv.client.contact ? [para([run(inv.client.contact, t, { size: 20, color: t.muted })], { after: 0 })] : [])],
    "INVOICE DETAILS", [["Invoice No:", inv.number], ["Date:", displayDate(inv.date)]], t, W),
    spacer(300),
    items,
    ...walletBox,
  ];
}

/**
 * The full Classic invoice for the body of an uploaded letterhead, W twips wide: orange bar, INVOICE title,
 * Bill To / Invoice Details, line table with orange header row and TOTAL, payment wallet card
 * and an orange thank-you band. The issuer's logo and details come from the letterhead's own header and footer.
 */
export async function letterheadBodyDocx(inv: FromInvoice, W: number): Promise<Buffer> {
  const t = ORANGE;
  // The letterhead's header already names the company: the title row is just INVOICE (number and date follow below).
  const title = para([run("INVOICE", t, { bold: true, size: 52, color: t.accent })], { align: AlignmentType.RIGHT, after: 0 });
  const thanks = table([new TableRow({ children: [cell([
    para([run(`Thank you for your business${inv.sender.contact ? `  ·  ${inv.sender.contact}` : ""}`, t, { bold: true, size: 18, color: "FFFFFF" })], { align: AlignmentType.CENTER, after: 0 }),
  ], W, { fill: t.accent, margins: { top: 80, bottom: 80, left: 120, right: 120 } })] })], [W]);
  return Packer.toBuffer(new Document({ sections: [{ children: [
    bar(t, 160, W),
    spacer(160),
    title,
    divider(t),
    ...classicBody(inv, t, W),
    spacer(360),
    thanks,
  ] }] }));
}

export async function fromInvoiceDocx(inv: FromInvoice): Promise<Buffer> {
  const spec = layoutSpec(inv.sender.layout ?? "classic");
  if (spec) return modelDocx(spec, fromModel(inv), { ...ORANGE, accent: MODEL_PALETTES[spec.palette].accent, soft: MODEL_PALETTES[spec.palette].soft });
  const t = ORANGE;
  const doc = document(t, [
    bar(t),
    spacer(160),
    header(inv.sender, "INVOICE", t),
    divider(t),
    ...classicBody(inv, t, CONTENT),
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
  const spec = layoutSpec(rec.company.layout ?? "classic");
  if (spec) return modelDocx(spec, dayModel(rec), TEAL);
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

// ── Layout models (one per issuing company: Our Company profile → Document layout) ──────────
// Model 01–50 are built from parts: header × details × table × typography × wallet (see layoutSpec).

type Align = (typeof AlignmentType)[keyof typeof AlignmentType];
type Block = Paragraph | Table;

/** What every layout draws, whatever the mode. */
interface DocModel {
  issuer: InvoiceParty;
  title: string;
  toLabel: string;
  to: InvoiceParty;
  details: [string, string][];
  amountHead: string;
  lines: { description: string; amount: string }[];
  numbered: boolean;
  totalLabel: string;
  totalText: string;
  walletLabel: string;
  wallets: { label?: string; address: string }[];
  footerText: string;
}

const DARK = "1E293B", GRID = "D1D5DB", HAIR = "E5E7EB", SHADE = "F3F4F6", STRIP_FILL = "F1F5F9";

const textLines = (text: string, t: Theme, o: { size?: number; color?: string; align?: Align } = {}) =>
  text.split(/\r?\n|,\s*(?=\S)/u).map(s => s.trim()).filter(Boolean)
    .map(s => para([run(s, t, { size: o.size ?? 18, color: o.color ?? t.muted })], { align: o.align, after: 0 }));

/** Name, address and contact of a company. */
const partyBlock = (p: InvoiceParty, t: Theme, o: { size?: number; color?: string; sub?: string; align?: Align } = {}) => [
  para([run(p.name, t, { bold: true, size: o.size ?? 22, color: o.color })], { align: o.align, after: 40 }),
  ...textLines(p.address, t, { size: 19, color: o.sub, align: o.align }),
  ...(p.contact ? [para([run(p.contact, t, { size: 19, color: o.sub ?? t.muted })], { align: o.align, after: 0 })] : []),
];

const smallLabel = (text: string, t: Theme, color = t.accent, align?: Align) =>
  para([run(text, t, { bold: true, size: 16, color })], { align, after: 60 });

const walletText = (w: { label?: string; address: string }) => (w.label ? `${w.label}: ${w.address}` : w.address);
const shortTotal = (m: DocModel) => m.totalLabel.replace(/\s*\(.*\)$/u, "");

/** Splits `total` into `n` widths: the first gets `first`, the rest share what is left. */
function widths(total: number, n: number, first: number): number[] {
  const rest = Math.floor((total - first) / (n - 1));
  const out = [first, ...Array.from({ length: n - 1 }, () => rest)];
  out[n - 1] += total - out.reduce((a, b) => a + b, 0);
  return out;
}

/** A table aligned to the right of the content (cards and boxes). */
const rightTable = (rows: TableRow[], w: number) => new Table({
  rows, columnWidths: [w], width: { size: w, type: WidthType.DXA }, layout: TableLayoutType.FIXED, borders: TABLE_NO_BORDERS, alignment: AlignmentType.RIGHT,
});

/** Word needs every table cell to end with a paragraph. */
const endCell = (children: Block[]) => (children[children.length - 1] instanceof Table ? [...children, para([], { after: 0 })] : children);

const accentRule = (t: Theme, color = t.accent, size = 18) => new Paragraph({
  children: [], spacing: { before: 120, after: 0 }, border: { bottom: { style: BorderStyle.SINGLE, size, color, space: 1 } },
});

// ── Headers ──
function headerPart(kind: number, m: DocModel, t: Theme, W: number): Block[] {
  const logo = readLogo(m.issuer.logo);
  const number = m.details[0][1];
  const titleSize = m.title.length > 12 ? 34 : 46;
  if (kind === 0) { // Classic split: issuer left, title right, accent rule
    const tw = 3600;
    return [table([new TableRow({ children: [
      cell([...(logo ? [para([logoRun(logo, 110, 60)], { after: 80 })] : []), ...partyBlock(m.issuer, t, { size: 28 })], W - tw, { valign: VerticalAlignTable.CENTER, margins: { top: 0, bottom: 0, left: 0, right: 120 } }),
      cell([
        para([run(m.title, t, { bold: true, size: titleSize, color: t.accent })], { align: AlignmentType.RIGHT, after: 60 }),
        para([run(number, t, { bold: true, size: 20, color: t.muted })], { align: AlignmentType.RIGHT, after: 0 }),
      ], tw, { valign: VerticalAlignTable.CENTER, margins: { top: 0, bottom: 0, left: 120, right: 0 } }),
    ] })], [W - tw, tw]), accentRule(t)];
  }
  if (kind === 1) { // Full-width dark banner
    const tw = 3800;
    return [table([new TableRow({ children: [
      cell([
        ...(logo ? [para([logoRun(logo, 130, 60)], { after: 100 })] : []),
        ...partyBlock(m.issuer, t, { size: 30, color: "FFFFFF", sub: "CBD5E1" }),
      ], W - tw, { fill: DARK, valign: VerticalAlignTable.CENTER, margins: { top: 360, bottom: 360, left: 400, right: 120 } }),
      cell([
        para([run(m.title, t, { bold: true, size: titleSize, color: "FFFFFF" })], { align: AlignmentType.RIGHT, after: 80 }),
        para([run(number, t, { bold: true, size: 20, color: "E2E8F0" })], { align: AlignmentType.RIGHT, after: 0 }),
      ], tw, { fill: DARK, valign: VerticalAlignTable.CENTER, margins: { top: 360, bottom: 360, left: 120, right: 400 } }),
    ] })], [W - tw, tw]), table([new TableRow({ height: { value: 70, rule: "exact" }, children: [cell([para([], { after: 0 })], W, { fill: t.accent, margins: { top: 0, bottom: 0, left: 0, right: 0 } })] })], [W])];
  }
  if (kind === 2) { // Centered minimal
    return [
      ...(logo ? [para([logoRun(logo, 110, 70)], { align: AlignmentType.CENTER, after: 120 })] : []),
      ...partyBlock(m.issuer, t, { size: 32, align: AlignmentType.CENTER }),
      accentRule(t, "9CA3AF", 4),
      new Paragraph({
        alignment: AlignmentType.CENTER, spacing: { before: 200, after: 0 },
        children: [new TextRun({ text: m.title, bold: true, size: 30, color: t.accent, font: t.font, characterSpacing: 120 })],
      }),
      para([run(number, t, { size: 19, color: t.muted })], { align: AlignmentType.CENTER, after: 0 }),
    ];
  }
  if (kind === 3) { // Left sidebar strip (the strip itself wraps the page in modelDocx)
    return [
      para([run(m.title, t, { bold: true, size: titleSize + 2, color: t.accent })], { after: 160 }),
      ...(logo ? [para([logoRun(logo, 100, 56)], { after: 80 })] : []),
      ...partyBlock(m.issuer, t, { size: 26 }),
    ];
  }
  // Right-aligned executive block: big title left, issuer block right behind an accent rule
  const bw = Math.round(W * 0.5);
  return [table([new TableRow({ children: [
    cell([
      para([run(m.title, t, { bold: true, size: titleSize + 4, color: DARK })], { after: 60 }),
      para([run(number, t, { bold: true, size: 22, color: t.accent })], { after: 0 }),
    ], W - bw, { valign: VerticalAlignTable.BOTTOM, margins: { top: 0, bottom: 0, left: 0, right: 200 } }),
    cell([
      ...(logo ? [para([logoRun(logo, 110, 60)], { align: AlignmentType.RIGHT, after: 80 })] : []),
      ...partyBlock(m.issuer, t, { size: 26, align: AlignmentType.RIGHT }),
    ], bw, { borders: { ...NO_BORDERS, right: line(t.accent, 36) }, margins: { top: 60, bottom: 60, left: 200, right: 240 } }),
  ] })], [W - bw, bw]), accentRule(t, HAIR, 8)];
}

// ── Details (recipient + number / date / total) ──
function detailsPart(kind: number, m: DocModel, t: Theme, W: number): Block[] {
  if (kind === 0) { // Two columns side by side
    const half = Math.round(W / 2);
    return [table([new TableRow({ children: [
      cell([smallLabel(m.toLabel, t), ...partyBlock(m.to, t)], half, { margins: { top: 0, bottom: 0, left: 0, right: 200 } }),
      cell([
        smallLabel("DETAILS", t),
        ...[...m.details, [shortTotal(m), m.totalText] as [string, string]].map(([k, v]) =>
          para([run(`${k}:  `, t, { size: 19, color: t.muted }), run(v, t, { bold: true, size: 19 })], { after: 40 })),
      ], W - half, { margins: { top: 0, bottom: 0, left: 200, right: 0 } }),
    ] })], [half, W - half])];
  }
  if (kind === 1) { // Horizontal summary strip
    const items: [string, Paragraph[]][] = [
      [m.toLabel, partyBlock(m.to, t, { size: 20 })],
      ...m.details.map(([k, v]): [string, Paragraph[]] => [k.toUpperCase(), [para([run(v, t, { bold: true, size: 20 })], { after: 0 })]]),
      [shortTotal(m).toUpperCase(), [para([run(m.totalText, t, { bold: true, size: 20, color: t.accent })], { after: 0 })]],
    ];
    const bw = widths(W, items.length, Math.round(W * 0.34));
    const sep: ITableCellBorders = { ...NO_BORDERS, right: line("FFFFFF", 24) };
    return [table([new TableRow({ children: items.map(([k, body], i) => cell([smallLabel(k, t), ...body], bw[i], {
      fill: STRIP_FILL, borders: i < items.length - 1 ? sep : NO_BORDERS, margins: { top: 160, bottom: 160, left: 180, right: 140 },
    })) })], bw)];
  }
  // Top-right bordered grid box
  const boxW = Math.min(4600, Math.round(W * 0.5));
  const gw = [Math.round(boxW * 0.38), boxW - Math.round(boxW * 0.38) - 200];
  const grid = table([...m.details, [shortTotal(m), m.totalText] as [string, string]].map(([k, v]) => new TableRow({ children: [
    cell([para([run(k, t, { size: 18, color: t.muted })], { after: 0 })], gw[0], { fill: SHADE, borders: allBorders("9CA3AF") }),
    cell([para([run(v, t, { bold: true, size: 19 })], { align: AlignmentType.RIGHT, after: 0 })], gw[1], { borders: allBorders("9CA3AF") }),
  ] })), gw);
  return [table([new TableRow({ children: [
    cell([smallLabel(m.toLabel, t), ...partyBlock(m.to, t)], W - boxW, { margins: { top: 0, bottom: 0, left: 0, right: 200 } }),
    cell(endCell([grid]), boxW, { margins: { top: 0, bottom: 0, left: 200, right: 0 } }),
  ] })], [W - boxW, boxW])];
}

// ── Line table and total ──
function tablePart(kind: number, m: DocModel, t: Theme, W: number): Block[] {
  const amountW = Math.min(2800, Math.round(W * 0.3));
  const w = m.numbered ? [650, W - 650 - amountW, amountW] : [W - amountW, amountW];
  const pad = { top: 100, bottom: 100, left: 110, right: 110 };
  const txt = (s: string, o: { bold?: boolean; size?: number; color?: string } = {}) => run(s, t, { size: o.size ?? 20, bold: o.bold, color: o.color });
  type CellStyle = { fill?: string; borders?: ITableCellBorders };
  /** One row: [#], description, amount — `style(col)` gives each cell's fill and borders. */
  const row = (cells: [string, string, string], o: { bold?: boolean; size?: number; color?: string; header?: boolean; amountColor?: string }, style: (col: number) => CellStyle) => {
    const cols = m.numbered ? cells : [cells[1], cells[2]];
    return new TableRow({ tableHeader: o.header, children: cols.map((c, j) => {
      const isAmount = j === cols.length - 1;
      const align = isAmount ? AlignmentType.RIGHT : m.numbered && j === 0 ? AlignmentType.CENTER : AlignmentType.LEFT;
      return cell([para([txt(c, { bold: o.bold, size: o.size, color: isAmount && o.amountColor ? o.amountColor : o.color })], { align, after: 0 })], w[j], { ...style(j), margins: pad });
    }) });
  };
  const head: [string, string, string] = ["#", "DESCRIPTION", m.amountHead];
  const body = m.lines.map((l, i): [string, string, string] => [String(i + 1), l.description, money(l.amount)]);
  const total: [string, string, string] = ["", m.totalLabel, m.totalText];
  const last = (m.numbered ? 3 : 2) - 1;

  if (kind === 0) { // Colored header grid
    return [table([
      row(head, { bold: true, size: 17, color: "FFFFFF", header: true }, () => ({ fill: t.accent, borders: allBorders(t.accent) })),
      ...body.map(r => row(r, {}, () => ({ borders: allBorders(GRID) }))),
      row(total, { bold: true, size: 21, amountColor: t.accent }, () => ({ fill: t.soft, borders: allBorders(GRID) })),
    ], w)];
  }
  if (kind === 1) { // Borderless horizontal dividers
    return [table([
      row(head, { bold: true, size: 17, color: DARK, header: true }, () => ({ borders: { ...NO_BORDERS, bottom: line(DARK, 12) } })),
      ...body.map(r => row(r, {}, () => ({ borders: { ...NO_BORDERS, bottom: line(HAIR, 4) } }))),
      row(total, { bold: true, size: 22, amountColor: t.accent }, () => ({ borders: { ...NO_BORDERS, top: line(DARK, 12) } })),
    ], w)];
  }
  if (kind === 2) { // Alternating shaded rows + detached total card
    const cardW = Math.min(3600, Math.round(W * 0.45));
    return [
      table([
        row(head, { bold: true, size: 17, color: t.accent, header: true }, () => ({ borders: { ...NO_BORDERS, bottom: line(t.accent, 12) } })),
        ...body.map((r, i) => row(r, {}, () => ({ fill: i % 2 === 0 ? SHADE : undefined }))),
      ], w),
      spacer(220),
      rightTable([new TableRow({ children: [cell([
        para([run(m.totalLabel.toUpperCase(), t, { bold: true, size: 16, color: "FFFFFF" })], { align: AlignmentType.RIGHT, after: 40 }),
        para([run(m.totalText, t, { bold: true, size: 28, color: "FFFFFF" })], { align: AlignmentType.RIGHT, after: 0 }),
      ], cardW, { fill: t.accent, margins: { top: 160, bottom: 160, left: 240, right: 240 } })] })], cardW),
    ];
  }
  // Thick left-accent boxed table
  const box = (col: number, rowIndex: number, rows: number, extra: Partial<ITableCellBorders> = {}): ITableCellBorders => ({
    top: rowIndex === 0 ? line(GRID) : NONE,
    bottom: rowIndex === rows - 1 ? line(GRID) : line(HAIR),
    left: col === 0 ? line(t.accent, 36) : NONE,
    right: col === last ? line(GRID) : NONE,
    ...extra,
  });
  const n = body.length + 2;
  return [table([
    row(head, { bold: true, size: 17, color: t.accent, header: true }, c => ({ fill: t.soft, borders: box(c, 0, n) })),
    ...body.map((r, i) => row(r, {}, c => ({ borders: box(c, i + 1, n) }))),
    row(total, { bold: true, size: 22, amountColor: t.accent }, c => ({ borders: box(c, n - 1, n, { top: line(t.accent, 8) }) })),
  ], w)];
}

// ── Wallet ──
function walletPart(kind: number, m: DocModel, t: Theme, W: number): Block[] {
  if (!m.wallets.length) return [];
  if (kind === 0) { // Bottom callout card
    return [spacer(360), table([new TableRow({ children: [cell([
      para([run(m.walletLabel, t, { bold: true, size: 18, color: t.accent })], { after: 80 }),
      ...m.wallets.map(x => para([run(walletText(x), t, { size: 18, font: "Consolas" })], { after: 20 })),
    ], W, { fill: t.soft, borders: allBorders(t.accent, 8), margins: { top: 200, bottom: 200, left: 280, right: 280 } })] })], [W])];
  }
  if (kind === 1) { // Inline footer bar
    return [spacer(360), table([new TableRow({ children: [cell([
      para([run(`${m.walletLabel}:  `, t, { bold: true, size: 17, color: "FFFFFF" }), run(m.wallets.map(walletText).join("   ·   "), t, { size: 17, font: "Consolas", color: "FFFFFF" })], { after: 0 }),
    ], W, { fill: DARK, margins: { top: 120, bottom: 120, left: 240, right: 240 } })] })], [W])];
  }
  // Side summary box (placed under the details, on the right)
  const bw = Math.min(4400, Math.round(W * 0.5));
  return [spacer(200), rightTable([new TableRow({ children: [cell([
    para([run(shortTotal(m).toUpperCase(), t, { bold: true, size: 16, color: t.accent })], { after: 20 }),
    para([run(m.totalText, t, { bold: true, size: 28 })], { after: 120 }),
    para([run(m.walletLabel, t, { bold: true, size: 16, color: t.accent })], { after: 40 }),
    ...m.wallets.map(x => para([run(walletText(x), t, { size: 16, font: "Consolas" })], { after: 20 })),
  ], bw, { fill: t.soft, borders: { ...NO_BORDERS, left: line(t.accent, 24) }, margins: { top: 180, bottom: 180, left: 240, right: 200 } })] })], bw)];
}

const STRIP = 420, STRIP_GAP = 380;

/** Builds one of Model 01–50 from its parts. */
function modelDocx(spec: LayoutSpec, m: DocModel, base: Theme): Promise<Buffer> {
  const t: Theme = { ...base, font: spec.font };
  const strip = spec.header === 3;
  const W = strip ? CONTENT - STRIP - STRIP_GAP : CONTENT;
  const parts: Block[] = [
    ...headerPart(spec.header, m, t, W),
    spacer(300),
    ...detailsPart(spec.details, m, t, W),
    ...(spec.wallet === 2 ? walletPart(2, m, t, W) : []),
    spacer(340),
    ...tablePart(spec.table, m, t, W),
    ...(spec.wallet !== 2 ? walletPart(spec.wallet, m, t, W) : []),
  ];
  const body: Block[] = strip ? [table([new TableRow({ children: [
    cell([para([], { after: 0 })], STRIP, { fill: t.accent, margins: { top: 0, bottom: 0, left: 0, right: 0 } }),
    cell(endCell(parts), CONTENT - STRIP, { margins: { top: 240, bottom: 240, left: STRIP_GAP, right: 0 } }),
  ] })], [STRIP, CONTENT - STRIP])] : parts;
  const serif = spec.family === 0;
  const doc = new Document({
    styles: { default: { document: { run: { font: t.font, size: 20, color: t.text } } } },
    sections: [{
      properties: { page: { size: { width: PAGE_W, height: 16838 }, margin: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN, footer: 360 } } },
      footers: { default: new Footer({ children: [para([run(m.footerText, t, { size: 16, color: t.muted, italics: serif })], { align: strip ? AlignmentType.LEFT : AlignmentType.CENTER, after: 0 })] }) },
      children: body,
    }],
  });
  return Packer.toBuffer(doc);
}

function fromModel(inv: FromInvoice): DocModel {
  return {
    issuer: inv.sender, title: "INVOICE", toLabel: "BILL TO", to: inv.client,
    details: [["Invoice No", inv.number], ["Date", displayDate(inv.date)]],
    amountHead: "AMOUNT (USD)", lines: inv.lines, numbered: false,
    totalLabel: "TOTAL", totalText: `USD ${money(inv.amount)}`,
    walletLabel: "PAYMENT WALLET", wallets: inv.wallet ? [inv.wallet] : [],
    footerText: `Thank you for your business${inv.sender.contact ? `  ·  ${inv.sender.contact}` : ""}`,
  };
}

function dayModel(rec: DayDocument): DocModel {
  const cur = rec.currency.trim();
  const n = rec.payments.length;
  return {
    issuer: rec.company, title: rec.title.toUpperCase(), toLabel: "PAID TO", to: rec.vendor,
    details: [["Voucher No", rec.number], ["Date", displayDate(rec.date)], ["Payments", String(n)]],
    amountHead: `AMOUNT${cur ? ` (${cur})` : ""}`, numbered: true,
    lines: rec.payments.map((p, i) => ({ description: (i === 0 ? rec.description : p.description) || rec.description || "Payment", amount: p.amount })),
    totalLabel: `TOTAL (${n} payment${n === 1 ? "" : "s"})`, totalText: `${cur ? `${cur} ` : ""}${money(rec.total)}`,
    walletLabel: rec.wallets.length === 1 ? "PAYMENT WALLET" : "PAYMENT WALLETS", wallets: rec.wallets.map(address => ({ address })),
    footerText: `${rec.company.name}${rec.company.contact ? `  ·  ${rec.company.contact}` : ""}`,
  };
}
