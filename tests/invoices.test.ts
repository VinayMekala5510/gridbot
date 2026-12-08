import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { addDays, addMonths, displayDate, incrementNumber, isIsoDate } from "../src/shared/invoices";
import { dayRecordDocx, fromInvoiceDocx } from "../src/server/invoices/docx";
import { InvoiceError, InvoiceService } from "../src/server/invoices/service";
import {
  dayTotal, dayWallets, groupByDate, parseAmount, parseDate, readCsv, readTable, readUpload, rowsToParties, rowsToPayments, rowsToSales,
  samplePartiesXlsx, sampleSalesXlsx, sampleXlsx,
} from "../src/server/invoices/sheet";
import { MemoryStore } from "../src/server/store/memory";

async function docText(buf: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file("word/document.xml")!.async("string");
  return xml.replace(/<[^>]+>/gu, "");
}

test("incrementNumber keeps prefix, suffix and width", () => {
  assert.equal(incrementNumber("INV-2026/084"), "INV-2026/085");
  assert.equal(incrementNumber("#0099"), "#0100");
  assert.equal(incrementNumber("BILL-903A"), "BILL-904A");
  assert.equal(incrementNumber("REC-0001", 9), "REC-0010");
  assert.equal(incrementNumber("ABC"), "ABC-2");
  assert.equal(incrementNumber("ABC", 0), "ABC");
});

test("date helpers", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addMonths("2026-01-31", 1), "2026-02-28");
  assert.equal(addMonths("2026-11-15", 2), "2027-01-15");
  assert.equal(displayDate("2026-12-01"), "01 Dec 2026");
  assert.ok(isIsoDate("2028-02-29"));
  assert.ok(!isIsoDate("2026-02-30"));
});

test("parseDate reads day-first, ISO and Excel serial dates", () => {
  assert.equal(parseDate("01-12-2026"), "2026-12-01");
  assert.equal(parseDate("1/12/26"), "2026-12-01");
  assert.equal(parseDate("2026-12-01"), "2026-12-01");
  assert.equal(parseDate("46357"), "2026-12-01");
  assert.equal(parseDate("31-02-2026"), null);
  assert.equal(parseDate("hello"), null);
  assert.equal(parseAmount("$1,250.50"), "1250.5");
  assert.equal(parseAmount("abc"), null);
});

test("CSV rows are grouped by date with summed amounts and numbered from the starting number", () => {
  const csv = "Date,Payment Wallet,Amount\n02-12-2026,walletB,5\n01-12-2026,walletA,10.5\n01-12-2026,walletA,4.5\n01-12-2026,walletC,1\nbad,row,x\n";
  const { rows, warnings } = rowsToPayments(readCsv(csv));
  assert.equal(rows.length, 4);
  assert.equal(warnings.length, 1);
  const days = groupByDate(rows, "TC/2026/0099", "Walk-in sales");
  assert.deepEqual(days.map(d => [d.number, d.date, dayTotal(d)]), [
    ["TC/2026/0099", "2026-12-01", "16"],
    ["TC/2026/0100", "2026-12-02", "5"],
  ]);
  assert.deepEqual(dayWallets(days[0]), ["walletA", "walletC"]);
  assert.equal(days[0].description, "Walk-in sales");
});

test("sample .xlsx reads back through the upload parser", async () => {
  const { rows, warnings } = await readUpload("sample.xlsx", await sampleXlsx());
  assert.deepEqual(warnings, []);
  assert.ok(rows.length >= 4);
  assert.deepEqual([...new Set(rows.map(r => r.date))], ["2026-12-01", "2026-12-02"]);
});

test(".docx builders produce Word files with the key text", async () => {
  const from = await fromInvoiceDocx({
    sender: { name: "STRING FINTECH HK LTD.", address: "HK", contact: "info@stringfintech.com", logo: null },
    client: { name: "7searchppc", address: "CA 92346", contact: "", logo: null },
    number: "INV-0007", date: "2026-12-01", description: "Advertising services", amount: "1500",
    wallet: { label: "SOL", address: "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d" },
  } as Parameters<typeof fromInvoiceDocx>[0]);
  const t1 = await docText(from);
  // No logo uploaded: no image and no initials badge, the text starts with the company name.
  assert.equal(Object.keys((await JSZip.loadAsync(from)).files).filter(n => n.startsWith("word/media/")).length, 0);
  assert.ok(t1.trimStart().startsWith("STRING FINTECH HK LTD."), t1.slice(0, 40));
  for (const s of ["INVOICE", "INV-0007", "BILL TO", "7searchppc", "Advertising services", "1,500.00", "PAYMENT WALLET", "2wPsp7"]) assert.ok(t1.includes(s), s);

  const day = await dayRecordDocx({
    company: { name: "Company Name", address: "Address", contact: "Contact", logo: null },
    title: "Daily Sales Record", receivedFrom: "Walk-in customers", currency: "USDT",
    number: "REC-0001", date: "2026-12-01", description: "Daily sales",
    payments: [{ wallet: "walletA", amount: "10" }, { wallet: "walletB", amount: "2.5" }],
    total: "12.5", wallets: ["walletA", "walletB"],
  } as Parameters<typeof dayRecordDocx>[0]);
  const t2 = await docText(day);
  for (const s of ["REC-0001", "Walk-in customers", "walletA", "walletB", "12.50", "01 Dec 2026"]) assert.ok(t2.includes(s), s);
});

test("service: defaults, generate FROM and TO, history and zip", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const setup = await inv.setup();
  assert.equal(setup.parties.sender[0].name, "STRING FINTECH HK LTD.");
  assert.equal(setup.parties.client[0].name, "7searchppc");
  assert.equal(setup.parties.company[0].name, "Company Name");
  assert.equal(setup.wallets[0].label, "SOL");

  const from = await inv.generateFrom({
    senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id,
    rows: [
      { number: "INV-1", date: "2026-12-01", description: "Ads", amount: "100", walletId: setup.wallets[0].id },
      { number: "INV-2", date: "2027-01-01", description: "Ads", amount: "1,200.5", walletId: null },
    ],
  });
  assert.equal(from.invoices.length, 2);
  assert.equal(from.invoices[1].total, "1200.5");

  await assert.rejects(inv.generateFrom({
    senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id,
    rows: [{ number: "X", date: "2026-12-01", description: "", amount: "0", walletId: null }],
  }), InvoiceError);
  await assert.rejects(inv.generateFrom({
    senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id,
    rows: [
      { number: "D", date: "2026-12-01", description: "", amount: "1", walletId: null },
      { number: "D", date: "2026-12-02", description: "", amount: "1", walletId: null },
    ],
  }), InvoiceError);

  const to = await inv.generateTo({
    companyId: setup.parties.company[0].id, title: "Daily Sales Record", receivedFrom: "Walk-in customers", currency: "USDT",
    days: [{ number: "REC-0001", date: "2026-12-01", description: "Daily sales", payments: [{ wallet: "w1", amount: "3" }, { wallet: "w1", amount: "4" }] }],
  });
  assert.equal(to.invoices[0].total, "7");

  const history = await inv.history();
  assert.equal(history.length, 3);
  const file = await inv.file(to.invoices[0].id);
  assert.ok((await docText(file.docx)).includes("REC-0001"));
  const z = await inv.zip(from.batchId);
  const names = Object.keys((await JSZip.loadAsync(z.data)).files);
  assert.equal(names.length, 2);
  assert.ok(names.every(n => n.endsWith(".docx")));

  // The last profile of a kind cannot be removed.
  await assert.rejects(inv.deleteParty(setup.parties.client[0].id), InvoiceError);
});

const fill = { firstNumber: "INV-0100", startDate: "2026-12-01", step: "day" as const, description: "Advertising services" };

test("SALES sheet: header in any order, blanks continue from the row above", () => {
  const csv = "Amount,Date,Client Name / Bill To,Invoice Number,Description,Payment Wallet\n" +
    "1500,01-12-2026,Acme,INV-0007,Ads,W1\n1600,,Beta,,,\n1700,,,,Banners,W2\nabc,,,,,\n1800,31-11-2026,,,,\n";
  const { rows, warnings } = rowsToSales(readCsv(csv), fill);
  assert.deepEqual(rows.map(r => [r.client, r.number, r.date, r.description, r.amount, r.wallet]), [
    ["Acme", "INV-0007", "2026-12-01", "Ads", "1500", "W1"],
    ["Beta", "INV-0008", "2026-12-02", "Ads", "1600", ""],
    ["", "INV-0009", "2026-12-03", "Banners", "1700", "W2"],
  ]);
  assert.equal(warnings.length, 2);
  // Monthly step, no header (fixed column order), start number/date from the page.
  const monthly = rowsToSales([["Acme", "", "", "", "100", ""], ["Acme", "", "", "", "100", ""]], { ...fill, step: "month" });
  assert.deepEqual(monthly.rows.map(r => [r.number, r.date, r.description]), [["INV-0100", "2026-12-01", "Advertising services"], ["INV-0101", "2027-01-01", "Advertising services"]]);
});

test("pasted tab-separated text and profile lists", () => {
  assert.deepEqual(readCsv("a\tb, c\td\n1\t2\t3"), [["a", "b, c", "d"], ["1", "2", "3"]]);
  const withHeader = rowsToParties(readCsv("Company Name,Address,Email,Phone\nAcme,1 Main St,a@acme.com,+1 555\n,No name,,\n"));
  assert.deepEqual(withHeader.rows, [{ name: "Acme", address: "1 Main St", contact: "a@acme.com · +1 555" }]);
  assert.equal(withHeader.warnings.length, 1);
  // A first row that only mentions "Company" inside a name is data, not a header.
  const noHeader = rowsToParties(readCsv("Example Company Ltd\t2 High St\tx@example.com\nOther Co\t\t"));
  assert.deepEqual(noHeader.rows.map(r => r.name), ["Example Company Ltd", "Other Co"]);
});

test("sample sheets read back", async () => {
  const sales = rowsToSales(await readTable("s.xlsx", await sampleSalesXlsx()), fill);
  assert.deepEqual(sales.warnings, []);
  assert.deepEqual(sales.rows.map(r => r.number), ["INV-0001", "INV-0002", "INV-0003", "INV-0004"]);
  const parties = rowsToParties(await readTable("p.xlsx", await samplePartiesXlsx()));
  assert.equal(parties.rows.length, 2);
});

test("service: SALES upload matches/creates clients and wallets; per-row Bill To; bulk import upserts", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const setup = await inv.setup();
  const csv = "Bill To,Amount,Payment Wallet\n7SEARCHPPC,100,SOL\nNew Client Co,200,NEWWALLETADDR\n,300,\n";
  const parsed = await inv.parseSales("x.csv", Buffer.from(csv).toString("base64"), fill);
  const after = await inv.setup();
  const newClient = after.parties.client.find(c => c.name === "New Client Co")!;
  assert.ok(newClient);
  assert.deepEqual(parsed.rows.map(r => r.clientId), [setup.parties.client[0].id, newClient.id, null]);
  assert.equal(parsed.rows[0].walletId, setup.wallets[0].id);
  assert.ok(after.wallets.some(w => w.address === "NEWWALLETADDR" && parsed.rows[1].walletId === w.id));
  assert.equal(parsed.rows[2].walletId, null);
  assert.ok(parsed.warnings.some(w => w.includes("New Client Co")));

  const gen = await inv.generateFrom({ senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id, rows: parsed.rows });
  assert.deepEqual(gen.invoices.map(i => i.billTo), ["7searchppc", "New Client Co", "7searchppc"]);

  const imp = await inv.importParties("client", "list.tsv",
    Buffer.from("Name\tAddress\tContact\nnew client co\t9 Road, Town\tbill@new.co\nThird Ltd\t3 Lane\t\n7searchppc\t\t\n").toString("base64"));
  assert.deepEqual([imp.added, imp.updated, imp.unchanged], [1, 1, 1]);
  const clients = (await inv.setup()).parties.client;
  assert.equal(clients.find(c => c.id === newClient.id)!.address, "9 Road, Town");
  assert.equal(clients.find(c => c.name === "7searchppc")!.address, "29079 Whitegate Highland, CA 92346");
  assert.equal(clients.length, 3);
});
