// Classic invoices inside an uploaded letterhead (.docx): the letterhead's header, footer, page size and
// margins are kept untouched; the full Classic invoice is added to its body.
import JSZip from "jszip";
import { letterheadBodyDocx } from "./docx";
import type { FromInvoice } from "./docx";

export const MAX_LETTERHEAD_BYTES = 5 * 1024 * 1024;

export class LetterheadError extends Error {}

const DOC = "word/document.xml";
const STYLES = "word/styles.xml";

/**
 * Styles of the invoice content. A letterhead's own Normal style (justified text, extra spacing, indents…) and
 * default table style (grid borders, banded shading…) would otherwise restyle the invoice; these plain styles,
 * based on nothing, keep only the invoice's own formatting.
 */
const PARA_STYLE = "GridbotInvoice";
const TABLE_STYLE = "GridbotInvoiceTable";
const NO_BORDER = (side: string) => `<w:${side} w:val="nil"/>`;
const INVOICE_STYLES =
  `<w:style w:type="paragraph" w:customStyle="1" w:styleId="${PARA_STYLE}"><w:name w:val="Gridbot Invoice"/><w:qFormat/>` +
  `<w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="0" w:right="0" w:firstLine="0"/><w:jc w:val="left"/></w:pPr>` +
  `<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:b w:val="0"/><w:i w:val="0"/><w:color w:val="1F2937"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>` +
  `<w:style w:type="table" w:customStyle="1" w:styleId="${TABLE_STYLE}"><w:name w:val="Gridbot Invoice Table"/>` +
  `<w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>` +
  `<w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(NO_BORDER).join("")}</w:tblBorders>` +
  `<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>`;

/** Index of the body's own section properties (the last <w:sectPr> before </w:body>). */
function bodySectPr(xml: string): number {
  const end = xml.lastIndexOf("</w:body>");
  if (end < 0) return -1;
  const i = xml.lastIndexOf("<w:sectPr", end);
  return i > xml.indexOf("<w:body") ? i : -1;
}

/** Text width of the letterhead's page in twips (page width − left/right margins). */
function textWidth(xml: string): number {
  const sect = xml.slice(bodySectPr(xml));
  const num = (re: RegExp) => { const m = re.exec(sect); return m ? Number(m[1]) : NaN; };
  const page = num(/<w:pgSz\b[^>]*\bw:w="(\d+)"/u);
  const left = num(/<w:pgMar\b[^>]*\bw:left="(-?\d+)"/u);
  const right = num(/<w:pgMar\b[^>]*\bw:right="(-?\d+)"/u);
  const w = page - (left || 0) - (right || 0);
  return Number.isFinite(w) && w >= 4000 && w <= 20000 ? Math.round(w) : 10466; // A4 with 0.5" margins
}

/** Gives every paragraph and table of the invoice content the invoice styles (first child of pPr / tblPr). */
function withInvoiceStyles(content: string): string {
  return content
    .replace(/<w:p>(?!<w:pPr>)/gu, "<w:p><w:pPr></w:pPr>")
    .replace(/<w:p\/>/gu, "<w:p><w:pPr></w:pPr></w:p>")
    .replace(/<w:pPr>/gu, `<w:pPr><w:pStyle w:val="${PARA_STYLE}"/>`)
    .replace(/<w:tblPr>/gu, `<w:tblPr><w:tblStyle w:val="${TABLE_STYLE}"/>`);
}

/** Checks an uploaded letterhead: a Word .docx with a body. Throws LetterheadError when it is not usable. */
export async function checkLetterhead(file: Buffer): Promise<void> {
  if (!file.length) throw new LetterheadError("The letterhead file is empty");
  if (file.length > MAX_LETTERHEAD_BYTES) throw new LetterheadError("The letterhead must be 5 MB or smaller");
  let xml: string | undefined;
  try {
    xml = await (await JSZip.loadAsync(file)).file(DOC)?.async("string");
  } catch {
    throw new LetterheadError("The letterhead must be a Word .docx file (not .doc or PDF)");
  }
  if (!xml) throw new LetterheadError("The letterhead must be a Word .docx file (not .doc or PDF)");
  if (bodySectPr(xml) < 0) throw new LetterheadError("This .docx has no page layout Word can use — save it again from Word as .docx");
  if (xml.includes("purl.oclc.org/ooxml/wordprocessingml")) {
    throw new LetterheadError("This .docx is saved as \"Strict Open XML\" — in Word use File → Save As → \"Word Document (*.docx)\" and upload that");
  }
}

/**
 * The invoice in the letterhead: header and footer parts, page size, margins and the letterhead's own body
 * content are left as they are; the styled Classic invoice is added after its body content.
 */
export async function fillLetterhead(template: Buffer, inv: FromInvoice): Promise<Buffer> {
  const zip = await JSZip.loadAsync(template);
  const xml = await zip.file(DOC)!.async("string");
  const at = bodySectPr(xml);

  const body = await (await JSZip.loadAsync(await letterheadBodyDocx(inv, textWidth(xml)))).file(DOC)!.async("string");
  const open = body.indexOf(">", body.indexOf("<w:body")) + 1;
  let content = body.slice(open, bodySectPr(body));

  const styles = await zip.file(STYLES)?.async("string");
  if (styles?.includes("</w:styles>")) {
    if (!styles.includes(`w:styleId="${PARA_STYLE}"`)) zip.file(STYLES, styles.replace("</w:styles>", `${INVOICE_STYLES}</w:styles>`));
    content = withInvoiceStyles(content);
  }

  zip.file(DOC, xml.slice(0, at) + content + xml.slice(at));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
