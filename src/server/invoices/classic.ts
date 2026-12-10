// The Classic invoice: the original String Fintech invoice (templates/classic-invoice.docx), filled in.
// Everything visual comes from that file — table structure, borders, shading, fonts, colours, the double
// orange rules, the logo in the header and the footer; only the {{TOKENS}} are replaced.
import { readFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import type { FromInvoice } from "./docx";
import { readLogo } from "./docx";
import type { Letterhead, LetterheadPart } from "./letterhead";

const TEMPLATE = path.join(process.cwd(), "src", "server", "invoices", "templates", "classic-invoice.docx");
const DOC = "word/document.xml";
const HEADER = "word/header1.xml";
const HEADER_RELS = "word/_rels/header1.xml.rels";
const FOOTER = "word/footer1.xml";

/** The company whose logo is in the template's header. */
const TEMPLATE_COMPANY = "stringfintechhkltd";
const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/gu, "");

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

let template: Promise<Buffer> | null = null;
const loadTemplate = () => (template ??= readFile(TEMPLATE));

const esc = (s: string) => s.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
const oneLine = (s: string) => s.split(/\r?\n/u).map(x => x.trim()).filter(Boolean).join(", ");

/** "14", "th" for 2024-08-14 (the template writes the suffix as superscript). */
export function dayParts(iso: string): { day: string; ord: string; month: string; year: string } {
  const [y, m, d] = iso.split("-").map(Number);
  const ord = d % 100 >= 11 && d % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[d % 10] ?? "th";
  return { day: String(d), ord, month: MONTHS[m - 1] ?? "", year: String(y) };
}

/** A phone number gets the template's "Ph:" label; anything else (an e-mail) is written as it is. */
const contactLine = (contact: string) => {
  const c = contact.trim();
  if (!c) return "";
  return /^[+\d][\d\s()./-]{5,}$/u.test(c) ? `Ph: ${c}` : c;
};

/** The <w:tr> / <w:tbl> element around position `at`. */
function around(xml: string, at: number, tag: "w:tr" | "w:tbl"): [number, number] {
  let start = at;
  for (;;) {
    start = xml.lastIndexOf(`<${tag}`, start - 1);
    if (start < 0) throw new Error(`template: no <${tag}> around token`);
    const next = xml[start + tag.length + 1];
    if (next === " " || next === ">") break;
  }
  const end = xml.indexOf(`</${tag}>`, at) + tag.length + 3;
  return [start, end];
}

/** Replaces the header logo: the company's own logo (same height, its own width), or none. */
async function setLogo(zip: JSZip, logoUrl: string | null): Promise<void> {
  let header = await zip.file(HEADER)!.async("string");
  const logo = readLogo(logoUrl);
  if (!logo) {
    zip.file(HEADER, header.replace(/<w:drawing>.*?<\/w:drawing>/gsu, ""));
    return;
  }
  const ext = logo.type === "png" ? "png" : "jpeg";
  const target = `media/logo.${ext}`;
  zip.file(`word/${target}`, logo.data);
  const rels = await zip.file(HEADER_RELS)!.async("string");
  zip.file(HEADER_RELS, rels.replace(/Target="media\/image2\.png"/u, `Target="${target}"`));
  zip.remove("word/media/image2.png");
  const types = await zip.file("[Content_Types].xml")!.async("string");
  if (!types.includes(`Extension="${ext}"`)) {
    zip.file("[Content_Types].xml", types.replace("<Default ", `<Default Extension="${ext}" ContentType="image/${ext}"/><Default `));
  }
  // Keep the template's logo height; the width follows the image (at most about 2.4 times the height).
  const cy = Number(/<wp:extent cx="\d+" cy="(\d+)"/u.exec(header)?.[1] ?? 933450);
  const cx = Math.round(Math.min(cy * 2.4, (cy * logo.width) / Math.max(1, logo.height)));
  header = header.replace(/(<wp:extent cx=")\d+(" cy=")\d+(")/u, `$1${cx}$2${cy}$3`).replace(/(<a:ext cx=")\d+(" cy=")\d+(")/u, `$1${cx}$2${cy}$3`);
  zip.file(HEADER, header);
}

/** Puts a letterhead header/footer in place of the template's (word/header1.xml or word/footer1.xml). */
async function placePart(zip: JSZip, kind: "header" | "footer", part: LetterheadPart): Promise<void> {
  const name = `word/${kind}1.xml`;
  const relsName = `word/_rels/${kind}1.xml.rels`;
  // The template's own files for this part (its logo) go; the letterhead's come in.
  const old = await zip.file(relsName)?.async("string");
  for (const m of old?.matchAll(/Target="([^"]+)"/gu) ?? []) if (!/^[a-z]+:/iu.test(m[1])) zip.remove(`word/${m[1]}`);
  zip.file(name, part.xml);
  let types = await zip.file("[Content_Types].xml")!.async("string");
  for (const file of part.files) {
    zip.file(`word/media/${file.name}`, file.data);
    const ext = path.posix.extname(file.name).slice(1).toLowerCase();
    const known = new RegExp(`<Default Extension="${ext}" ContentType="([^"]*)"`, "iu").exec(types);
    if (!known && ext) types = types.replace("<Default ", `<Default Extension="${ext}" ContentType="${esc(file.contentType)}"/><Default `);
    else if (!ext || known![1] !== file.contentType) {
      types = types.replace("</Types>", `<Override PartName="/word/media/${esc(file.name)}" ContentType="${esc(file.contentType)}"/></Types>`);
    }
  }
  zip.file("[Content_Types].xml", types);
  if (!part.rels.length) {
    zip.remove(relsName);
    return;
  }
  const rels = part.rels.map(r => `<Relationship Id="${esc(r.id)}" Type="${esc(r.type)}" Target="${esc(r.external ? r.target : `media/${r.target}`)}"${r.external ? ' TargetMode="External"' : ""}/>`).join("");
  zip.file(relsName, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`);
}

/** The letterhead's header (logo, company details) and footer on the Classic body; the body itself is not changed. */
async function applyLetterhead(zip: JSZip, doc: string, lh: Letterhead): Promise<string> {
  if (lh.header) await placePart(zip, "header", lh.header);
  if (lh.footer) await placePart(zip, "footer", lh.footer);
  // Styles the letterhead's header/footer use that the template does not have.
  let styles = await zip.file("word/styles.xml")!.async("string");
  const extra = lh.styles.filter(st => !styles.includes(`w:styleId="${st.id}"`)).map(st => st.xml).join("");
  if (extra) zip.file("word/styles.xml", styles = styles.replace("</w:styles>", `${extra}</w:styles>`));
  // Header/footer distances from the letterhead; page margins at least the template's, so the body keeps its place.
  return doc.replace(/<w:pgMar [^>]*\/>/u, tag => tag.replace(/w:(top|bottom|header|footer)="(-?\d+)"/gu, (all, k: "top" | "bottom" | "header" | "footer", v: string) => {
    const mine = Number(v);
    const theirs = lh.margins[k];
    if (theirs === undefined) return all;
    const n = k === "top" || k === "bottom" ? Math.max(Math.abs(mine), theirs) : theirs;
    return `w:${k}="${n}"`;
  }));
}

/**
 * The Classic invoice (.docx) for one invoice. With a letterhead, its header (logo, company details) and footer
 * replace the template's; when its header carries the company details, they are not repeated in the body.
 */
export async function classicInvoiceDocx(inv: FromInvoice, letterhead?: Letterhead | null): Promise<Buffer> {
  const zip = await JSZip.loadAsync(await loadTemplate());
  let doc = await zip.file(DOC)!.async("string");

  // Line items: one copy of the prototype row per line.
  const proto = doc.indexOf("{{ITEM_DESC}}");
  const [rowStart, rowEnd] = around(doc, proto, "w:tr");
  const row = doc.slice(rowStart, rowEnd);
  const rows = inv.lines.map(l => row.replace("{{ITEM_DESC}}", esc(l.description)).replace("{{ITEM_AMOUNT}}", esc(l.amount))).join("");
  doc = doc.slice(0, rowStart) + rows + doc.slice(rowEnd);

  // No payment wallet: the Wallet Details table goes.
  if (!inv.wallet) {
    const [a, b] = around(doc, doc.indexOf("{{NETWORK}}"), "w:tbl");
    doc = doc.slice(0, a) + doc.slice(b);
  }

  const lh = letterhead ?? null;
  const companyInHeader = !!lh?.header?.hasText;
  if (lh) doc = await applyLetterhead(zip, doc, lh);

  const address = oneLine(inv.sender.address);
  const bill = inv.client.address.split(/\r?\n/u).map(x => x.trim()).filter(Boolean);
  const date = dayParts(inv.date);
  const values: Record<string, string> = {
    CO_NAME: companyInHeader ? "" : inv.sender.name,
    CO_ADDRESS: companyInHeader || !address ? "" : `Address: ${address}`,
    CO_ADDRESS_PLAIN: address,
    CO_CONTACT: companyInHeader ? "" : contactLine(inv.sender.contact),
    BILL_NAME: inv.client.name,
    BILL_ADDR1: bill[0] ?? "",
    BILL_ADDR2: bill.slice(1).join(", "),
    INV_NO: inv.number,
    DAY: date.day, ORD: date.ord, MONTH: date.month, YEAR: date.year,
    TOTAL: inv.amount,
    NETWORK: inv.wallet?.label ?? "",
    WALLET: inv.wallet?.address ?? "",
  };
  const fill = (xml: string) => xml.replace(/\{\{([A-Z_0-9]+)\}\}/gu, (_m, k: string) => esc(values[k] ?? ""));
  zip.file(DOC, fill(doc));
  if (!lh?.footer) zip.file(FOOTER, fill(await zip.file(FOOTER)!.async("string")));

  if (!lh?.header && nameKey(inv.sender.name) !== TEMPLATE_COMPANY) await setLogo(zip, inv.sender.logo ?? null);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
