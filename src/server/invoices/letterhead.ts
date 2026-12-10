// Classic invoices inside an uploaded letterhead (.docx): the letterhead keeps its own header, logo,
// colours, borders, footer, page size and margins; the invoice content is added to its body.
import JSZip from "jszip";
import { letterheadBodyDocx } from "./docx";
import type { FromInvoice } from "./docx";

export const MAX_LETTERHEAD_BYTES = 5 * 1024 * 1024;

export class LetterheadError extends Error {}

const DOC = "word/document.xml";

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
}

/** The invoice in the letterhead: everything of the letterhead is kept; the invoice is added after its body content. */
export async function fillLetterhead(template: Buffer, inv: FromInvoice): Promise<Buffer> {
  const zip = await JSZip.loadAsync(template);
  const xml = await zip.file(DOC)!.async("string");
  const at = bodySectPr(xml);

  const body = await (await JSZip.loadAsync(await letterheadBodyDocx(inv, textWidth(xml)))).file(DOC)!.async("string");
  const open = body.indexOf(">", body.indexOf("<w:body")) + 1;
  const content = body.slice(open, bodySectPr(body));

  zip.file(DOC, xml.slice(0, at) + content + xml.slice(at));
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
