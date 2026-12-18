import assert from "node:assert/strict";
import { test } from "node:test";
import { AlignmentType, Document, Packer, Paragraph, Table, TableCell, TableRow, TabStopType, TextRun, WidthType } from "docx";
import { showDate, showNumber } from "../src/shared/agentium";
import { extractInvoices, findAmount, findDate, findTokens, findWallet } from "../src/server/agentium/extract";
import { AgentiumError, AgentiumService } from "../src/server/agentium/service";
import JSZip from "jszip";
import { readXlsx, writeXlsx } from "../src/server/invoices/sheet";
import { MemoryStore } from "../src/server/store/memory";

/** A one-page PDF with Helvetica text runs at [x, y, size, text]. */
function textPdf(runs: [number, number, number, string][]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/gu, m => `\\${m}`);
  const content = runs.map(([x, y, size, t]) => `BT /F1 ${size} Tf ${x} ${y} Td (${esc(t)}) Tj ET`).join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
  ];
  let out = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out, "latin1")); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** Column layout: labels on the left, values in a second column, a line-item table with a Tokens column. */
const PDF_COLUMNS = textPdf([
  [50, 780, 20, "INVOICE"], [400, 780, 11, "Invoice No: AG-1042"],
  [50, 740, 11, "Invoice Date:"], [160, 740, 11, "15 Dec 2026"],
  [50, 720, 11, "Due Date:"], [160, 720, 11, "30 Dec 2026"],
  [50, 680, 11, "Description"], [300, 680, 11, "Tokens"], [450, 680, 11, "Amount"],
  [50, 660, 11, "API usage"], [300, 660, 11, "1,250,000"], [450, 660, 11, "$2,450.75"],
  [350, 620, 11, "Subtotal"], [450, 620, 11, "$2,227.95"],
  [350, 605, 11, "Tax (10%)"], [450, 605, 11, "$222.80"],
  [350, 590, 11, "Total Amount"], [450, 590, 11, "$2,450.75"],
]);
/** Everything in sentences: "Date: …", "Grand Total: …", "… tokens". */
const PDF_INLINE = textPdf([
  [50, 780, 16, "Fenaxa.io - Tax Invoice"],
  [50, 750, 11, "Date: December 3, 2026"],
  [50, 730, 11, "Usage: 850K tokens of model inference"],
  [50, 700, 11, "Grand Total: USD 1,020.00"],
]);
/** No amount anywhere: saved, flagged for review. */
const PDF_NO_AMOUNT = textPdf([[50, 780, 14, "Statement"], [50, 750, 11, "Issue Date: 2026-12-01"], [50, 730, 11, "Tokens used: 42,000"]]);

test("agentium: dates, amounts and token counts in many spellings", () => {
  for (const s of ["15 Dec 2026", "December 15, 2026", "15th December, 2026", "2026-12-15", "15/12/2026", "12/15/2026", "15.12.26", "Dec 15 2026"]) {
    assert.equal(findDate(s), "2026-12-15", s);
  }
  assert.equal(findDate("Sept 3, 2026"), "2026-09-03");
  assert.equal(findDate("31/02/2026"), null);
  assert.equal(findDate("46006", true), "2025-12-15");
  assert.equal(findDate("46006"), null);
  assert.deepEqual(["$2,450.75", "USD 2450", "2,450.75 USDT", "Rs. 1,20,000", "₹ 99.5", "0", "abc"].map(findAmount),
    ["2450.75", "2450", "2450.75", "120000", "99.5", null, null]);
  assert.equal(findAmount("on 15/12/2026 paid 300"), "300", "a date is not an amount");
  assert.deepEqual(["1,250,000", "1.25M", "850K tokens", "12,00,000"].map(findTokens), ["1250000", "1250000", "850000", "1200000"]);
});

test("agentium: reads Date, Amount and Tokens from PDF layouts", async () => {
  assert.deepEqual((await extractInvoices("ag.pdf", PDF_COLUMNS)).records, [{ date: "2026-12-15", amount: "2450.75", tokens: "1250000", wallet: null }]);
  assert.deepEqual((await extractInvoices("fx.pdf", PDF_INLINE)).records, [{ date: "2026-12-03", amount: "1020", tokens: "850000", wallet: null }]);
  const partial = await extractInvoices("st.pdf", PDF_NO_AMOUNT);
  assert.deepEqual(partial.records, [{ date: "2026-12-01", amount: null, tokens: "42000", wallet: null }]);
  assert.match(partial.warnings[0], /Amount not found/u);
  await assert.rejects(extractInvoices("blank.pdf", textPdf([[50, 780, 12, "Hello"]])), /No invoice date or amount/u);
  await assert.rejects(extractInvoices("bad.pdf", Buffer.from("%PDF-1.4 not really")), /could not be opened/u);
});

test("agentium: reads a Word invoice (tab-separated lines and a table)", async () => {
  const cell = (t: string) => new TableCell({ width: { size: 3000, type: WidthType.DXA }, children: [new Paragraph(t)] });
  const doc = new Document({ sections: [{ children: [
    new Paragraph({ children: [new TextRun({ text: "MYCREATOR.FUN", bold: true })] }),
    new Paragraph({ tabStops: [{ type: TabStopType.LEFT, position: 3000 }], children: [new TextRun("Invoice Date:"), new TextRun({ text: "\t07-12-2026" })] }),
    new Table({ rows: [
      new TableRow({ children: [cell("Service"), cell("Tokens"), cell("Amount")] }),
      new TableRow({ children: [cell("Creator credits"), cell("300,000"), cell("₹ 45,500.00")] }),
    ] }),
    new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun("Total Due: ₹ 45,500.00")] }),
  ] }] });
  const data = await Packer.toBuffer(doc);
  assert.deepEqual((await extractInvoices("mc.docx", Buffer.from(data))).records, [{ date: "2026-12-07", amount: "45500", tokens: "300000", wallet: null }]);
  await assert.rejects(extractInvoices("x.docx", Buffer.from("not a zip")), /not a valid \.docx/u);
  await assert.rejects(extractInvoices("old.doc", Buffer.from("x")), /save it as \.docx/u);
});

test("agentium: spreadsheets — one invoice laid out as labels, or a list with one invoice per row", async () => {
  const single = await writeXlsx("Invoice", [
    ["AGNTROYALE"], ["Invoice Date", "46006"], ["Invoice No", "R-77"], [""], ["Item", "Tokens", "Amount"],
    ["Agents", "75000", "300"], ["Total Amount", "", "300"],
  ], [20, 12, 12]);
  assert.deepEqual((await extractInvoices("one.xlsx", single)).records, [{ date: "2025-12-15", amount: "300", tokens: "75000", wallet: null }]);

  const list = await writeXlsx("Invoices", [
    ["Date", "Amount", "Tokens"], ["2026-12-01", "100.50", "1000"], ["02/12/2026", "1,200", "2,000"], ["", "", ""], ["2026-12-03", "50", ""],
  ], [12, 12, 12]);
  const many = await extractInvoices("list.xlsx", list);
  assert.deepEqual(many.records, [
    { date: "2026-12-01", amount: "100.5", tokens: "1000", wallet: null },
    { date: "2026-12-02", amount: "1200", tokens: "2000", wallet: null },
    { date: "2026-12-03", amount: "50", tokens: null, wallet: null },
  ]);
  const csv = Buffer.from("Invoice Date;Total;Tokens\n2026-11-30;75.25;500\n2026-12-01;80;600\n");
  assert.equal((await extractInvoices("list.csv", csv)).records.length, 2);
  const csvOne = Buffer.from("Invoice Date,2026-12-09\nTokens used,9000\nAmount Due,USD 90\n");
  assert.deepEqual((await extractInvoices("one.csv", csvOne)).records, [{ date: "2026-12-09", amount: "90", tokens: "9000", wallet: null }]);
  await assert.rejects(extractInvoices("x.txt", Buffer.from("hi")), /Upload a \.pdf, \.docx, \.xlsx or \.csv/u);
});

test("agentium: uploads, duplicates, totals, date ranges, edits and CSV per company", async () => {
  const svc = new AgentiumService(new MemoryStore());
  const b64 = (b: Buffer) => `data:application/octet-stream;base64,${b.toString("base64")}`;
  let st = await svc.state();
  assert.deepEqual(st.summaries.map(s => [s.name, s.count, s.total, s.from]), [["AGNTROYALE", 0, "0", null], ["FENAXA.IO", 0, "0", null], ["MYCREATOR.FUN", 0, "0", null]]);

  const a = await svc.upload("agntroyale", "AG-1042.pdf", b64(PDF_COLUMNS));
  assert.equal(a.status, "added");
  assert.equal((await svc.upload("agntroyale", "inline.pdf", b64(PDF_INLINE))).status, "added");
  // The exact same file again — here or in another company — is skipped.
  const again = await svc.upload("agntroyale", "copy of AG-1042.pdf", b64(PDF_COLUMNS));
  assert.equal(again.status, "duplicate");
  assert.match(again.message, /as AG-1042\.pdf/u);
  const elsewhere = await svc.upload("fenaxa", "AG-1042.pdf", b64(PDF_COLUMNS));
  assert.match(elsewhere.message, /to AGNTROYALE/u);
  // Unreadable files are reported, not saved.
  assert.equal((await svc.upload("fenaxa", "blank.pdf", b64(textPdf([[50, 700, 12, "Hello"]])))).status, "error");
  await assert.rejects(svc.upload("acme", "x.pdf", b64(PDF_INLINE)), AgentiumError);

  const partial = await svc.upload("agntroyale", "statement.pdf", b64(PDF_NO_AMOUNT));
  st = await svc.state();
  const ag = st.summaries[0];
  assert.deepEqual([ag.count, ag.total, ag.tokens, ag.from, ag.to, ag.needsReview], [3, "3470.75", "2142000", "2026-12-01", "2026-12-15", 1]);
  assert.deepEqual(st.invoices.map(i => i.date), ["2026-12-01", "2026-12-03", "2026-12-15"], "oldest first");

  // Fix the missing amount on the row; an edit needs a date and an amount.
  const id = partial.added[0].id;
  await assert.rejects(svc.update(id, { date: "2026-12-01", amount: "" }), /Enter the amount/u);
  await assert.rejects(svc.update(id, { date: "2026-12-01", amount: "ten" }), /must be a number/u);
  await assert.rejects(svc.update(id, { date: "soon", amount: "10" }), /real date/u);
  const fixed = await svc.update(id, { date: "2026-12-01", amount: "$1,000.25", tokens: "42,000" });
  assert.deepEqual([fixed.amount, fixed.tokens, fixed.sourceFile], ["1000.25", "42000", "statement.pdf"]);

  // Manual entry, then the same date + amount from a file warns (it may be the same invoice).
  await svc.add("fenaxa", { date: "2026-12-03", amount: "1020", tokens: "" });
  const twin = await svc.upload("fenaxa", "fx.pdf", b64(textPdf([[50, 750, 11, "Date: 3 Dec 2026"], [50, 700, 11, "Total: $1,020"]])));
  assert.equal(twin.status, "added");
  assert.match(twin.warnings.join(" "), /already saved/u);
  await assert.rejects(svc.add("fenaxa", { date: "", amount: "5" }), /Enter the invoice date/u);

  // Deleting an uploaded invoice lets its file be uploaded again.
  const first = (await svc.state()).invoices.find(i => i.sourceFile === "AG-1042.pdf")!;
  await svc.remove(first.id);
  await assert.rejects(svc.remove(first.id), /no longer exists/u);
  assert.equal((await svc.upload("agntroyale", "AG-1042.pdf", b64(PDF_COLUMNS))).status, "added");

  const csv = await svc.csv("agntroyale");
  assert.match(csv.fileName, /^AGNTROYALE-invoices-\d{4}-\d{2}-\d{2}\.csv$/u);
  assert.equal(csv.data.toString("utf8"), "Date,Amount,Tokens\r\n2026-12-01,1000.25,42000\r\n2026-12-03,1020.00,850000\r\n2026-12-15,2450.75,1250000\r\n");
  assert.match((await svc.csv("mycreator")).data.toString("utf8"), /^Date,Amount,Tokens\r\n$/u);
});

test("agentium: display helpers", () => {
  assert.equal(showDate("2026-12-05"), "5 Dec 2026");
  assert.equal(showDate(null), "—");
  assert.equal(showNumber("1234567.5", true), "1,234,567.50");
  assert.equal(showNumber("2450", true), "2,450.00");
  assert.equal(showNumber("0.123", true), "0.123");
  assert.equal(showNumber("1250000"), "1,250,000");
  assert.equal(showNumber(null), "—");
});

test("agentium: the original file is kept, served per row, and removed with its last row", async () => {
  const store = new MemoryStore();
  const svc = new AgentiumService(store);
  const b64 = (b: Buffer) => b.toString("base64");
  const pdf = (await svc.upload("agntroyale", "AG-1042.pdf", b64(PDF_COLUMNS))).added[0];
  const f = await svc.file(pdf.id);
  assert.deepEqual([f.fileName, f.mime], ["AG-1042.pdf", "application/pdf"]);
  assert.ok(f.data.equals(PDF_COLUMNS), "the exact bytes come back");

  // A spreadsheet that became three rows is stored once and shared.
  const list = await writeXlsx("Invoices", [["Date", "Amount"], ["2026-12-01", "10"], ["2026-12-02", "20"], ["2026-12-03", "30"]], [12, 12]);
  const rows = (await svc.upload("fenaxa", "week.xlsx", b64(list))).added;
  assert.equal(rows.length, 3);
  assert.equal(store.agentiumFiles.size, 2);
  assert.equal((await svc.file(rows[2].id)).mime, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  await svc.remove(rows[0].id);
  await svc.remove(rows[1].id);
  assert.equal(store.agentiumFiles.size, 2, "kept while a row still uses it");
  await svc.remove(rows[2].id);
  assert.equal(store.agentiumFiles.size, 1, "gone with its last row");

  // Files that weren't read are not kept; manual rows have no file.
  await svc.upload("fenaxa", "blank.pdf", b64(textPdf([[50, 700, 12, "Hello"]])));
  assert.equal(store.agentiumFiles.size, 1);
  const manual = await svc.add("mycreator", { date: "2026-12-05", amount: "9" });
  await assert.rejects(svc.file(manual.id), /added by hand/u);
  await svc.remove(pdf.id);
  assert.equal(store.agentiumFiles.size, 0);
  await assert.rejects(svc.file(pdf.id), /no longer exists/u);
});

const SOL = "Aium62QYbdAC4ZBFStvx8uyeuGLTAodpYsVcyMsbnTAA";
const EVM = "0x52908400098527886E0F7030069857D2E4169EE7";
const TRX = "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE";

test("agentium: wallet addresses — labelled Solana, unmistakable EVM / TRON / BTC anywhere, nothing else", async () => {
  assert.equal(findWallet(`Recipient Wallet: ${SOL}`), SOL);
  assert.equal(findWallet(`pay ${EVM}.`, false), EVM);
  assert.equal(findWallet(`(${TRX})`, false), TRX);
  assert.equal(findWallet("bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", false), "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq");
  assert.equal(findWallet(SOL, false), null, "an unlabelled base58 string could be anything");
  assert.equal(findWallet("32 N Gould St, Sheridan, WY 82801"), null);
  assert.equal(findWallet("AG-AR-2026-009 INVOICENUMBERWITHOUTDIGITSXXXXXXXXXXXXXX"), null);

  // The layout of the real Agentium invoices: label and wallet in two cells of one line.
  const agentium = textPdf([
    [40, 800, 16, "AGENTIUM, CORP"], [420, 800, 16, "INVOICE"],
    [40, 760, 10, "Invoice Date"], [160, 760, 10, "December 17, 2026"],
    [40, 740, 10, "Payment Due"], [160, 740, 10, "December 18, 2026, 00:09 UTC"],
    [40, 700, 10, "Payment Mode"], [160, 700, 10, "Cryptocurrency - USDT / USDC"], [330, 700, 10, "Total Tokens Used"], [470, 700, 10, "168,539,100"],
    [40, 680, 10, "Blockchain Network"], [160, 680, 10, "Solana"], [330, 680, 10, "Subtotal"], [470, 680, 10, "$3,033.70"],
    [40, 660, 10, "Recipient Wallet"], [160, 660, 10, SOL],
    [40, 630, 12, "TOTAL AMOUNT DUE"], [400, 630, 12, "USD $3,033.70"],
  ]);
  assert.deepEqual((await extractInvoices("AG-AR-2026-12-17.pdf", agentium)).records,
    [{ date: "2026-12-17", amount: "3033.7", tokens: "168539100", wallet: SOL }]);
  // A list with a wallet column.
  const csv = Buffer.from(`Date,Amount,Tokens,Wallet Address\n2026-12-01,10,100,${TRX}\n2026-12-02,20,200,\n`);
  assert.deepEqual((await extractInvoices("l.csv", csv)).records.map(r => r.wallet), [TRX, null]);
});

test("agentium: wallet is saved, editable, validated, and filled in for rows saved before", async () => {
  const store = new MemoryStore();
  const svc = new AgentiumService(store);
  const pdf = textPdf([[50, 750, 11, "Invoice Date: 2026-12-05"], [50, 730, 11, "Total: $50"], [50, 710, 11, `Wallet Address: ${EVM}`]]);
  const row = (await svc.upload("fenaxa", "w.pdf", pdf.toString("base64"))).added[0];
  assert.equal(row.wallet, EVM);
  assert.equal((await svc.update(row.id, { date: "2026-12-05", amount: "50" })).wallet, EVM, "no wallet in the edit keeps it");
  assert.equal((await svc.update(row.id, { date: "2026-12-05", amount: "50", wallet: ` ${TRX} ` })).wallet, TRX);
  assert.equal((await svc.update(row.id, { date: "2026-12-05", amount: "50", wallet: "" })).wallet, null);
  await assert.rejects(svc.update(row.id, { date: "2026-12-05", amount: "50", wallet: "my wallet" }), /doesn't look like/u);
  assert.equal((await svc.add("mycreator", { date: "2026-12-06", amount: "5", wallet: SOL })).wallet, SOL);

  // A row saved before wallets were read gets it from its stored file on the next load.
  const old = new MemoryStore();
  const bytes = textPdf([[50, 750, 11, "Invoice Date: 2026-12-07"], [50, 730, 11, "Total: $70"], [50, 710, 11, `Recipient Wallet: ${SOL}`]]);
  await old.saveAgentiumFile("h1", { fileName: "old.pdf", mime: "application/pdf", data: bytes });
  await old.addAgentiumInvoice({ company: "agntroyale", date: "2026-12-07", amount: "70", tokens: null, wallet: null, sourceFile: "old.pdf", fileHash: "h1" });
  assert.equal((await new AgentiumService(old).state()).invoices[0].wallet, SOL);
});

test("agentium: Download All Invoices (.ZIP) and Download Master Excel (.XLSX)", async () => {
  const svc = new AgentiumService(new MemoryStore());
  const b64 = (b: Buffer) => b.toString("base64");
  const a = textPdf([[50, 750, 11, "Invoice Date: 2026-12-10"], [50, 730, 11, "Total: $1,000.50"], [50, 710, 11, `Recipient Wallet: ${SOL}`], [50, 690, 11, "Tokens used: 5,000"]]);
  const b = textPdf([[50, 750, 11, "Invoice Date: 2026-12-09"], [50, 730, 11, "Total: $99.50"]]);
  await svc.upload("agntroyale", "inv.pdf", b64(a));
  await svc.upload("agntroyale", "inv.pdf", b64(b)); // same name, different file
  const list = await writeXlsx("L", [["Date", "Amount", "Tokens"], ["2026-12-01", "10", "1"], ["2026-12-02", "20", "2"]], [10, 10, 10]);
  await svc.upload("fenaxa", "week.xlsx", b64(list));
  await svc.add("fenaxa", { date: "2026-11-30", amount: "5" });

  const z = await svc.zip();
  assert.equal(z.fileName, "AGENTIUM.zip");
  assert.equal(z.files, 3, "the 2-row spreadsheet is one file; manual rows have none");
  const zip = await JSZip.loadAsync(z.data);
  const names = Object.keys(zip.files).sort();
  assert.deepEqual(names, ["AGENTIUM/", "AGENTIUM/AGNTROYALE/", "AGENTIUM/AGNTROYALE/inv (2).pdf", "AGENTIUM/AGNTROYALE/inv.pdf",
    "AGENTIUM/FENAXA.IO/", "AGENTIUM/FENAXA.IO/week.xlsx", "AGENTIUM/MYCREATOR.FUN/"]);
  // Files are in date order: the 9 Dec invoice keeps the plain name.
  assert.ok((await zip.file("AGENTIUM/AGNTROYALE/inv.pdf")!.async("nodebuffer")).equals(b));
  assert.ok((await zip.file("AGENTIUM/FENAXA.IO/week.xlsx")!.async("nodebuffer")).equals(list));

  const x = await svc.masterXlsx();
  assert.equal(x.fileName, "AGENTIUM.xlsx");
  const book = await JSZip.loadAsync(x.data);
  const wb = await book.file("xl/workbook.xml")!.async("string");
  assert.deepEqual([...wb.matchAll(/<sheet name="([^"]+)"/gu)].map(m => m[1]), ["AGNTROYALE", "FENAXA.IO", "MYCREATOR.FUN"]);
  const s1 = await book.file("xl/worksheets/sheet1.xml")!.async("string");
  assert.match(s1, /<t xml:space="preserve">Date<\/t>.*Amount.*Tokens.*Wallet Address/u);
  assert.match(s1, /<f>SUM\(B2:B3\)<\/f><v>1100<\/v>/u, "total row sums the amounts");
  assert.match(s1, /<f>SUM\(C2:C3\)<\/f><v>5000<\/v>/u);
  assert.ok(s1.indexOf("<v>99.5</v>") < s1.indexOf("<v>1000.5</v>"), "oldest first");
  assert.match(s1, new RegExp(SOL, "u"));
  // Excel opens it: the first sheet reads back as a table (dates as serial numbers).
  const rows = await readXlsx(x.data);
  assert.deepEqual(rows[0], ["Date", "Amount", "Tokens", "Wallet Address", "Status"]);
  assert.deepEqual(rows.slice(1).map(r => [r[0], r[1], r[2], r[4] ?? ""]), [
    ["46365", "99.5", "", "Unpaid"], ["46366", "1000.5", "5000", "Unpaid"], ["Total", "1100", "5000", ""], ["Paid", "0", "", ""], ["Pending", "1100", "", ""],
  ]);
  const s2 = await book.file("xl/worksheets/sheet2.xml")!.async("string");
  assert.match(s2, /SUM\(B2:B4\)<\/f><v>35<\/v>/u);
  const s3 = await book.file("xl/worksheets/sheet3.xml")!.async("string");
  assert.match(s3, /Total.*<v>0<\/v>/u, "an empty company still has its header and a zero total");
});

test("agentium: paid / unpaid — new invoices start unpaid, one-click toggle, paid and pending totals, Excel status", async () => {
  const svc = new AgentiumService(new MemoryStore());
  const pdf = (day: number, amount: string) => textPdf([[50, 750, 11, `Invoice Date: 2026-12-${day}`], [50, 730, 11, `Total: $${amount}`]]).toString("base64");
  const a = (await svc.upload("agntroyale", "a.pdf", pdf(10, "100.25"))).added[0];
  const b = (await svc.upload("agntroyale", "b.pdf", pdf(11, "200"))).added[0];
  const c = await svc.add("agntroyale", { date: "2026-12-12", amount: "50" });
  assert.deepEqual([a.paid, b.paid, c.paid, a.paidAt], [false, false, false, null], "uploaded and typed-in invoices start unpaid");

  let ag = (await svc.state()).summaries[0];
  assert.deepEqual([ag.total, ag.paid, ag.pending, ag.paidCount, ag.pendingCount], ["350.25", "0", "350.25", 0, 3]);

  const paidA = await svc.setPaid(a.id, true);
  assert.equal(paidA.paid, true);
  assert.ok(paidA.paidAt && paidA.paidAt > 0);
  await svc.setPaid(c.id, true);
  ag = (await svc.state()).summaries[0];
  assert.deepEqual([ag.total, ag.paid, ag.pending, ag.paidCount, ag.pendingCount], ["350.25", "150.25", "200", 2, 1]);
  assert.equal((await svc.state()).summaries[1].pending, "0", "other companies are separate");

  // Marking paid again keeps the first paid time; unpaid clears it.
  assert.equal((await svc.setPaid(a.id, true)).paidAt, paidA.paidAt);
  assert.deepEqual([(await svc.setPaid(c.id, false)).paid, (await svc.setPaid(c.id, false)).paidAt], [false, null]);
  // Editing the row's date / amount doesn't change its status.
  assert.equal((await svc.update(a.id, { date: "2026-12-10", amount: "100.25", tokens: "5" })).paid, true);
  await assert.rejects(svc.setPaid(9999, true), /no longer exists/u);

  // AGENTIUM.xlsx: Status column, and Paid / Pending rows that recalculate from it.
  const book = await JSZip.loadAsync((await svc.masterXlsx()).data);
  const s1 = await book.file("xl/worksheets/sheet1.xml")!.async("string");
  assert.match(s1, /Wallet Address.*Status/u);
  assert.equal([...s1.matchAll(/>Paid<\/t>/gu)].length, 2, "row a is Paid, plus the Paid summary row");
  assert.equal([...s1.matchAll(/>Unpaid<\/t>/gu)].length, 2);
  assert.match(s1, /<f>SUMIF\(E2:E4,"Paid",B2:B4\)<\/f><v>100.25<\/v>/u);
  assert.match(s1, /<f>SUMIF\(E2:E4,"Unpaid",B2:B4\)<\/f><v>250<\/v>/u);
});
