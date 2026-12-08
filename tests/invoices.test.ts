import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { addDays, addMonths, displayDate, incrementNumber, isIsoDate } from "../src/shared/invoices";
import { dayRecordDocx, fromInvoiceDocx } from "../src/server/invoices/docx";
import { InvoiceError, InvoiceService } from "../src/server/invoices/service";
import { dayTotal, dayWallets, groupByDate, parseAmount, parseDate, readCsv, readUpload, rowsToPayments, sampleXlsx } from "../src/server/invoices/sheet";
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
