import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import {
  addDays, addMonths, cleanPrefix, displayDate, DOC_LAYOUTS, incrementNumber, isIsoDate, layoutSpec, descriptionRotor, fillBlankLines, MODEL_PALETTES, modelPalette, nextCounters, numberRows, parseDocLayout, prefixNumber, readDocLayout, spreadNumber,
} from "../src/shared/invoices";
import { dayRecordDocx, fromInvoiceDocx } from "../src/server/invoices/docx";
import { Document, Footer, Header, ImageRun, Packer, Paragraph, TextRun } from "docx";
import { dayParts } from "../src/server/invoices/classic";
import { InvoiceError, InvoiceService } from "../src/server/invoices/service";
import {
  dayTotal, dayWallets, groupByDate, parseAmount, parseDate, readCsv, readTable, readUpload, rowsToParties, rowsToPayments, rowsToSales,
  sampleClientsXlsx, sampleCompaniesXlsx, samplePartiesXlsx, sampleSalesXlsx, sampleXlsx, shortDateOrder, writeXlsx,
} from "../src/server/invoices/sheet";
import { MemoryStore } from "../src/server/store/memory";
import { addressNetwork, networkLabel, receivingWallet, walletOptionLabel } from "../src/shared/invoices";
import type { InvoiceParty } from "../src/shared/invoices";

/** A store where STRING FINTECH HK LTD. was already added to Bill To once and then removed (one default client). */
function oneClientStore(): MemoryStore {
  const store = new MemoryStore();
  void store.setSetting("invoice.ownCompanyBillTo", "1");
  return store;
}

/** Fills the line 2+ descriptions that the user picks in the preview. */
const pickDays = <D extends { payments: { description?: string }[] }>(ds: D[]) =>
  ds.map(d => ({ ...d, payments: d.payments.map((p, j) => (j ? { ...p, description: p.description || "Hosting Services" } : p)) }));
const pickRows = <R extends { lines?: { description: string }[] }>(rs: R[]) =>
  rs.map(r => (r.lines ? { ...r, lines: r.lines.map((l, j) => (j ? { ...l, description: l.description || "Hosting Services" } : l)) } : r));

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

test(".docx builders produce Word files with the key text", async () => {
  const from = await fromInvoiceDocx({
    sender: { name: "STRING FINTECH HK LTD.", address: "HK", contact: "info@stringfintech.com", logo: null },
    client: { name: "7searchppc", address: "CA 92346", contact: "", logo: null },
    number: "INV-0007", date: "2026-12-01", lines: [{ description: "Advertising services", amount: "1500" }], amount: "1500",
    wallet: { label: "SOL", address: "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d" },
  } as Parameters<typeof fromInvoiceDocx>[0]);
  const t1 = await docText(from);
  // Classic: the original String Fintech invoice (its logo stays in the header), amounts written as in the original.
  assert.ok((await JSZip.loadAsync(from)).file("word/media/image2.png"));
  assert.ok(t1.trimStart().startsWith("STRING FINTECH HK LTD."), t1.slice(0, 40));
  for (const s of ["Invoice", "INV-0007", "Bill To", "7searchppc", "Advertising services", "1500", "Wallet Details:", "SOL", "2wPsp7"]) assert.ok(t1.includes(s), s);

  const day = await dayRecordDocx({
    company: { name: "STRING FINTECH HK LTD.", address: "HK", contact: "info@stringfintech.com", logo: null },
    vendor: { name: "Example Vendor A", address: "1 Vendor Road", contact: "billing@vendor-a.example", logo: null },
    title: "Payment Voucher", currency: "USDT",
    number: "PV-0001", date: "2026-12-01", description: "Server hosting",
    payments: [{ wallet: "walletA", amount: "10" }, { wallet: "walletB", amount: "2.5" }],
    total: "12.5", wallets: ["walletA", "walletB"],
  } as Parameters<typeof dayRecordDocx>[0]);
  const t2 = await docText(day);
  // Issued by our company (header), the vendor only appears as the payee.
  assert.ok(t2.trimStart().startsWith("STRING FINTECH HK LTD."), t2.slice(0, 40));
  // Line items show the description; each wallet address appears once, in the Payment Wallets section only.
  assert.equal(t2.split("Server hosting").length - 1, 2);
  assert.equal(t2.split("walletA").length - 1, 1);
  assert.ok(t2.indexOf("walletA") > t2.lastIndexOf("12.50"), "wallets come after the table");
  for (const s of ["PAYMENT VOUCHER", "PAID TO", "Example Vendor A", "1 Vendor Road", "VOUCHER DETAILS", "PV-0001", "walletA", "walletB", "12.50", "01 Dec 2026"]) assert.ok(t2.includes(s), s);
});

test("service: defaults, generate FROM and TO, history and zip", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  assert.equal(setup.parties.sender[0].name, "STRING FINTECH HK LTD.");
  assert.equal(setup.parties.client[0].name, "7searchppc");
  assert.deepEqual(setup.parties.vendor, []);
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

  const day = { number: "PV-0001", date: "2026-12-01", description: "Hosting", vendorId: null, payments: [{ wallet: "w1", amount: "3" }, { wallet: "w1", amount: "4", description: "Hosting" }] };
  // No vendor anywhere → refused.
  await assert.rejects(inv.generateTo({ companyId: setup.parties.sender[0].id, vendorId: null, title: "Payment Voucher", currency: "USDT", days: [day] }), InvoiceError);
  const vendor = await inv.saveParty({ kind: "vendor", name: "Example Vendor A", address: "1 Vendor Road", contact: "" });
  const to = await inv.generateTo({ companyId: setup.parties.sender[0].id, vendorId: vendor.id, title: "Payment Voucher", currency: "USDT", days: [day] });
  assert.equal(to.invoices[0].total, "7");
  assert.equal(to.invoices[0].issuer, "STRING FINTECH HK LTD.");
  assert.equal(to.invoices[0].billTo, "Example Vendor A");

  const history = await inv.history();
  assert.equal(history.length, 3);
  const file = await inv.file(to.invoices[0].id);
  assert.ok((await docText(file.docx)).includes("PV-0001"));
  const z = await inv.zip(from.batchId);
  const names = Object.keys((await JSZip.loadAsync(z.data)).files);
  assert.equal(names.length, 2);
  assert.ok(names.every(n => n.endsWith(".docx")));

  // The last profile of a kind cannot be removed.
  await assert.rejects(inv.deleteParty(setup.parties.client[0].id), InvoiceError);
});


const fill = { firstNumber: "INV-0100", startDate: "2026-12-01", step: "day" as const, description: "Advertising Services" };

/** A sheet with the three wanted columns in an odd order, surrounded by columns that must be ignored. */
const NOISY = "Client,Amount,Invoice Number,Txn ID,Date,Total USD,Wallet Address,Notes,Address\n" +
  "Acme,1000,X-9,tx1,01-12-2026,9999,walletA,ignore me,Other St\n" +
  "Beta,250.5,X-10,tx2,01-12-2026,9999,walletA,,\n" +
  "Gamma,400,,tx3,02-12-2026,9999,walletB,,\n";

test("invoice sheets: only Date, Amount and Wallet Address are read", () => {
  const { rows, warnings } = rowsToPayments(readCsv(NOISY));
  assert.deepEqual(warnings, []);
  assert.deepEqual(rows, [
    { date: "2026-12-01", amount: "1000", wallet: "walletA" },
    { date: "2026-12-01", amount: "250.5", wallet: "walletA" },
    { date: "2026-12-02", amount: "400", wallet: "walletB" },
  ]);
  // "Payment Wallet" is accepted as the wallet header; header case and spaces don't matter.
  assert.equal(rowsToPayments(readCsv("  DATE ,amount,Payment  Wallet\n01-12-2026,5,w9")).rows[0].wallet, "w9");
  // Look-alike headers are NOT used ("Total USD" is not Amount, "Address" is not Wallet Address).
  assert.throws(() => rowsToPayments(readCsv("Date,Total USD,Address\n01-12-2026,5,w")), /"Amount"/u);
  // A header row is required.
  assert.throws(() => rowsToPayments(readCsv("01-12-2026,w,5")), /header/u);
  // Without a wallet column the page's wallet is used (and the user is told).
  const noWallet = rowsToPayments(readCsv("Date,Amount\n01-12-2026,5"));
  assert.equal(noWallet.rows[0].wallet, "");
  assert.equal(noWallet.warnings.length, 1);
});

test("SALES: one invoice per day (summed) or per row, numbers from the page", () => {
  const combined = rowsToSales(readCsv(NOISY), fill, true);
  assert.deepEqual(combined.rows, [
    { number: "INV-0100", date: "2026-12-01", description: "Advertising Services", amount: "1250.5", wallet: "walletA", key: "",
      lines: [{ amount: "1000", wallet: "walletA" }, { amount: "250.5", wallet: "walletA" }] },
    { number: "INV-0101", date: "2026-12-02", description: "Advertising Services", amount: "400", wallet: "walletB", key: "" },
  ]);
  // The sheet's Invoice Number / Client columns were ignored.
  const perRow = rowsToSales(readCsv(NOISY), fill, false);
  assert.deepEqual(perRow.rows.map(r => [r.number, r.amount]), [["INV-0100", "1000"], ["INV-0101", "250.5"], ["INV-0102", "400"]]);

  // 3 months daily, two payments a day → 90 invoices.
  let big = "Date,Amount,Wallet Address,Client\n";
  for (let i = 0; i < 90; i++) {
    const d = new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10);
    big += `${d},100,w,Acme\n${d},50,w,Beta\n`;
  }
  const many = rowsToSales(readCsv(big), fill, true).rows;
  assert.equal(many.length, 90);
  assert.ok(many.every(r => r.amount === "150"));
  assert.deepEqual([many[89].number, many[89].date], ["INV-0189", "2027-02-28"]);
});

test("VENDOR: one voucher per date, extra columns ignored", () => {
  const days = groupByDate(rowsToPayments(readCsv(NOISY)).rows, "PV-0001");
  assert.deepEqual(days.map(d => [d.number, d.date, d.description, dayTotal(d), dayWallets(d).join("|")]), [
    ["PV-0001", "2026-12-01", "Advertising Services", "1250.5", "walletA"],
    ["PV-0002", "2026-12-02", "Advertising Services", "400", "walletB"],
  ]);
});

test("company lists: only Company Name and Address are read", () => {
  const csv = "ID,Company Name,Email,Address,Name,Phone\n1,Acme Ltd.,a@acme.com,1 Main St,IGNORED,555\n2,,x@y.z,No name,Also ignored,\n";
  const { rows, warnings } = rowsToParties(readCsv(csv));
  assert.deepEqual(rows, [{ name: "Acme Ltd.", address: "1 Main St", prefix: "", wallets: [] }]);
  assert.equal(warnings.length, 1);
  // "Name" is read when there is no "Company Name"; a sheet without any name column is refused.
  assert.deepEqual(rowsToParties(readCsv("Name,Address\nAcme,1 Main St")).rows.map(r => [r.name, r.address]), [["Acme", "1 Main St"]]);
  assert.throws(() => rowsToParties(readCsv("Firm,Address\nAcme,1 Main St")), /"Company Name", "Company", "Name"/u);
  // Pasted from Excel (tab-separated), Address optional.
  assert.deepEqual(rowsToParties(readCsv("company name\nBeta Co\nGamma Co")).rows.map(r => r.name), ["Beta Co", "Gamma Co"]);
});

test("sample sheets read back with the strict headers", async () => {
  const sales = rowsToSales(await readTable("s.xlsx", await sampleSalesXlsx()), fill, true);
  assert.deepEqual(sales.warnings, []);
  assert.deepEqual(sales.rows.map(r => [r.number, r.date, r.amount]), [
    ["INV-0100", "2026-12-01", "2000"], ["INV-0101", "2026-12-02", "1650"], ["INV-0102", "2026-12-03", "900"],
  ]);
  assert.equal((await readUpload("v.xlsx", await sampleXlsx())).rows.length, 4);
  assert.equal(rowsToParties(await readTable("p.xlsx", await samplePartiesXlsx())).rows.length, 2);
  const ours = rowsToParties(await readTable("c.xlsx", await sampleCompaniesXlsx()));
  assert.deepEqual(ours.warnings, []);
  assert.deepEqual(ours.rows.map(r => [r.layout, r.wallets.length]), [["classic", 1], ["m05", 2]]);
});

test("service: strict uploads use the page's Bill To / vendor; bulk import upserts addresses", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const b64 = (s: string) => Buffer.from(s).toString("base64");

  const sales = await inv.parseSales("s.csv", b64(NOISY), { ...fill, combine: true });
  assert.ok(sales.rows.every(r => r.clientId === null));
  assert.equal(sales.rows.length, 2);
  assert.ok(sales.warnings.some(w => w.includes("2 new payment wallets")));
  // No client was created from the ignored Client column.
  assert.equal((await inv.setup()).parties.client.length, 1);
  const gen = await inv.generateFrom({ senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id, rows: pickRows(sales.rows) });
  assert.ok(gen.invoices.every(i => i.billTo === "7searchppc"));

  const vendor = await inv.saveParty({ kind: "vendor", name: "Example Vendor A", address: "", contact: "" });
  const parsed = await inv.parseUpload("v.csv", b64(NOISY), "PV-0001", "");
  assert.equal(parsed.days.length, 2);
  assert.ok(parsed.days.every(d => d.vendorId === null));
  assert.equal((await inv.setup()).parties.vendor.length, 1);
  const out = await inv.generateTo({ companyId: setup.parties.sender[0].id, vendorId: vendor.id, title: "Payment Voucher", currency: "USDT", days: pickDays(parsed.days) });
  assert.ok(out.invoices.every(i => i.billTo === "Example Vendor A" && i.issuer === "STRING FINTECH HK LTD."));

  const imp = await inv.importParties("client", "list.tsv",
    b64("Company Name\tAddress\tEmail\n7searchppc\t\tignored@x.y\nNew Client Co\t9 Road, Town\t\nThird Ltd\t3 Lane\t\n"));
  assert.deepEqual([imp.added, imp.updated, imp.unchanged], [2, 0, 1]);
  const again = await inv.importParties("client", "list.csv", b64("Company Name,Address\nnew client co,10 New Road"));
  assert.deepEqual([again.added, again.updated], [0, 1]);
  const clients = (await inv.setup()).parties.client;
  assert.equal(clients.find(c => c.name === "New Client Co")!.address, "10 New Road");
  assert.equal(clients.find(c => c.name === "7searchppc")!.address, "29079 Whitegate Highland, CA 92346");
});

test("service: clear all vendors keeps generated vouchers and other profiles", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  await inv.importParties("vendor", "v.csv", Buffer.from("Company Name,Address\nVendor A,1 Road\nVendor B,2 Road\n").toString("base64"));
  const vendors = (await inv.setup()).parties.vendor;
  assert.equal(vendors.length, 2);
  const out = await inv.generateTo({
    companyId: setup.parties.sender[0].id, vendorId: vendors[0].id, title: "Payment Voucher", currency: "USDT",
    days: [{ number: "PV-0001", date: "2026-12-01", description: "Advertising Services", vendorId: null, payments: [{ wallet: "w", amount: "5" }] }],
  });
  assert.equal(await inv.clearVendors(), 2);
  const after = await inv.setup();
  assert.deepEqual(after.parties.vendor, []);
  assert.equal(after.parties.sender.length, 1);
  assert.equal(after.parties.client.length, 1);
  assert.equal((await inv.history()).length, 1);
  assert.ok((await inv.file(out.invoices[0].id)).docx.length > 0);
  // A fresh list can be uploaded afterwards.
  const again = await inv.importParties("vendor", "v.csv", Buffer.from("Company Name,Address\nVendor C,3 Road\n").toString("base64"));
  assert.equal(again.added, 1);
});

test("shortcut numbering helpers", () => {
  assert.equal(cleanPrefix(" idmg- "), "IDMG");
  assert.equal(prefixNumber("IDMG", 3), "IDMG-003");
  assert.equal(prefixNumber("IDMG", 1234), "IDMG-1234");
  assert.deepEqual(nextCounters(["IDMG-001", "idmg-002", "ABC-007", "INV-2026/084", "PV-0009"]), { IDMG: 3, ABC: 8, PV: 10 });
  const prefix = (id: number | null) => (id === 1 ? "IDMG" : id === 2 ? "ABC" : "");
  assert.deepEqual(numberRows([1, 2, null, 1, null, 2], prefix, { IDMG: 3 }, "PV-0001"),
    ["IDMG-003", "ABC-001", "PV-0001", "IDMG-004", "PV-0002", "ABC-002"]);
});

const b64 = (s: string) => Buffer.from(s).toString("base64");

test("VENDOR: wallets remember their vendor and each shortcut sequence continues across uploads", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const company = (await inv.setup()).parties.sender[0].id;
  const imp = await inv.importParties("vendor", "v.csv", b64("Company Name,Address,Shortcut\nIdlemine Gaming Company,1 Road,IDMG\nAbc Media,2 Road,abc\nPlain Vendor,3 Road,\n"));
  assert.equal(imp.added, 3);
  const vendors = (await inv.setup()).parties.vendor;
  const [idmg, abc, plain] = vendors;
  assert.deepEqual(vendors.map(v => v.prefix), ["IDMG", "ABC", ""]);
  const gen = (vendorId: number, days: Parameters<InvoiceService["generateTo"]>[0]["days"]) =>
    inv.generateTo({ companyId: company, vendorId, title: "Payment Voucher", currency: "USDT", days: pickDays(days) });

  // 1st upload: every wallet is new → "Paid to" (IDMG), numbers IDMG-001, IDMG-002.
  const first = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n01-12-2026,100,W1\n01-12-2026,50,W1\n02-12-2026,30,W2\n"), "PV-0001", "", idmg.id);
  assert.deepEqual(first.days.map(d => [d.number, d.vendorId, d.linkedTo]), [["IDMG-001", null, null], ["IDMG-002", null, null]]);
  assert.equal(first.remembered, 0);
  await gen(idmg.id, first.days);

  // Next month, "Paid to" = ABC: W1 is remembered as IDMG (continues at 003), new W3 starts ABC-001.
  const second = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n05-01-2027,10,W1\n05-01-2027,20,W3\n"), "PV-0001", "", abc.id);
  assert.deepEqual(second.days.map(d => [d.number, d.vendorId, dayWallets(d).join()]), [["IDMG-003", idmg.id, "W1"], ["ABC-001", null, "W3"]]);
  assert.equal(second.remembered, 1);
  await gen(abc.id, second.days);
  assert.deepEqual((await inv.setup()).counters.to, { IDMG: 4, ABC: 2 });

  // Changing W1 to ABC in the preview moves its link.
  const third = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n06-01-2027,10,W1\n"), "", "", abc.id);
  assert.deepEqual(third.days.map(d => [d.number, d.linkedTo]), [["IDMG-004", idmg.id]]);
  await gen(abc.id, [{ ...third.days[0], vendorId: abc.id, number: "ABC-002" }]);
  const fourth = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n07-01-2027,10,W1\n"), "", "", idmg.id);
  assert.deepEqual(fourth.days.map(d => [d.number, d.vendorId]), [["ABC-003", abc.id]]);

  // An issued shortcut number is never reused.
  await assert.rejects(gen(idmg.id, [{ number: "IDMG-001", date: "2027-01-08", description: "x", vendorId: null, payments: [{ wallet: "W9", amount: "1" }] }]),
    /IDMG-001 was already issued — the next free number for Idlemine Gaming Company is IDMG-004/u);

  // No shortcut → the page's default numbering.
  const fifth = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n08-01-2027,10,W7\n"), "PV-0001", "", plain.id);
  assert.deepEqual(fifth.days.map(d => d.number), ["PV-0001"]);

  // Clear all + upload the same names again: links and sequences come back.
  await inv.clearVendors();
  await inv.importParties("vendor", "v.csv", b64("Company Name,Address,Prefix\nIdlemine Gaming Company,1 Road,IDMG\nAbc Media,2 Road,ABC\n"));
  const back = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n09-01-2027,10,W2\n09-01-2027,10,W1\n"), "", "", null);
  const newIds = (await inv.setup()).parties.vendor;
  assert.deepEqual(back.days.map(d => [d.number, d.vendorId]), [["IDMG-004", newIds[0].id], ["ABC-003", newIds[1].id]]);
});

test("SALES: wallets remember their client; numbers follow Our Company (SFHK), whatever the Bill To", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  await inv.importParties("client", "c.csv", b64("Company Name,Address,Shortcut\n7searchppc,,7SP\nBeta Ads,1 Lane,BETA\n"));
  const [seven, beta] = (await inv.setup()).parties.client;
  assert.equal(seven.address, "29079 Whitegate Highland, CA 92346");
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,100,WA\n01-12-2026,50,WA\n02-12-2026,70,WA\n";
  const first = await inv.parseSales("s.csv", b64(sheet), { ...fill, combine: true, clientId: beta.id });
  const b1 = spreadNumber("SFHK", null), b2 = spreadNumber("SFHK", b1), b3 = spreadNumber("SFHK", b2), b4 = spreadNumber("SFHK", b3);
  assert.deepEqual(first.rows.map(r => [r.number, r.amount, r.clientId]), [[`SFHK-${b1}`, "150", null], [`SFHK-${b2}`, "70", null]]);
  await inv.generateFrom({ senderId: setup.parties.sender[0].id, clientId: beta.id, rows: pickRows(first.rows) });
  // Later, with another Bill To selected: WA is still Beta Ads; numbers continue the SFHK sequence for both clients.
  const later = await inv.parseSales("s.csv", b64("Date,Amount,Wallet Address\n05-01-2027,10,WA\n05-01-2027,20,WB\n"), { ...fill, combine: true, clientId: seven.id });
  assert.deepEqual(later.rows.map(r => [r.number, r.amount, r.clientId]), [[`SFHK-${b3}`, "10", beta.id], [`SFHK-${b4}`, "20", null]]);
  assert.equal(later.remembered, 1);
});

test("shortcut import: blank keeps the saved one, a taken one is refused", async () => {
  const inv = new InvoiceService(new MemoryStore());
  await inv.importParties("vendor", "v.csv", b64("Company Name,Shortcut\nA Co,AAA\nB Co,BBB\n"));
  const r = await inv.importParties("vendor", "v.csv", b64("Company Name,Shortcut\nA Co,\nB Co,AAA\n"));
  assert.ok(r.warnings.some(w => w.includes("AAA is already used by A Co")));
  assert.deepEqual((await inv.setup()).parties.vendor.map(v => v.prefix), ["AAA", "BBB"]);
  const [a] = (await inv.setup()).parties.vendor;
  await assert.rejects(inv.saveParty({ kind: "vendor", name: "C Co", address: "", contact: "", prefix: "aaa" }), /AAA is already used by A Co/u);
  assert.equal((await inv.saveParty({ ...a, prefix: "aaa1" })).prefix, "AAA1");
});

test("removing an uploaded list deletes only its profiles (keeping one Bill To)", async () => {
  const inv = new InvoiceService(oneClientStore());
  await inv.importParties("vendor", "old.csv", b64("Company Name\nKeep Co\n"));
  const r = await inv.importParties("vendor", "v.csv", b64("Company Name\nA Co\nB Co\nKeep Co\n"));
  assert.equal(r.ids.length, 3);
  assert.deepEqual(await inv.removeParties("vendor", r.ids), { removed: 3, kept: 0, unlinked: 0 });
  assert.deepEqual((await inv.setup()).parties.vendor, []);
  const c = await inv.importParties("client", "c.csv", b64("Company Name\n7searchppc\nNew Client\n"));
  assert.deepEqual(await inv.removeParties("client", c.ids), { removed: 1, kept: 1, unlinked: 0 });
  assert.equal((await inv.setup()).parties.client.length, 1);
});

test("exchange export headers: Date(UTC), Amount (not Converstion Amt), Address", async () => {
  const head = "Date(UTC),Coin,Network,Amount,High Rate,Low Rate,Avg Rate,Converstion Amt,Address";
  const csv = `${head}\n2026-12-01 08:15:22,USDT,TRC20,100,1.01,0.99,1,99.5,TXwalletA\n2026-12-01 19:02:10,USDT,TRC20,50,1,1,1,49.9,TXwalletA\n02-12-2026 03:00,USDT,TRC20,30,1,1,1,29.9,TXwalletB\n`;
  const { rows, warnings } = rowsToPayments(readCsv(csv));
  assert.deepEqual(warnings, []);
  assert.deepEqual(rows, [
    { date: "2026-12-01", amount: "100", wallet: "TXwalletA" },
    { date: "2026-12-01", amount: "50", wallet: "TXwalletA" },
    { date: "2026-12-02", amount: "30", wallet: "TXwalletB" },
  ]);
  // Same sheet as .xlsx, through both upload paths.
  const xlsx = await writeXlsx("Sheet1", readCsv(csv), [20, 8, 8, 10, 8, 8, 8, 14, 40], [3]);
  assert.equal((await readUpload("export.xlsx", xlsx)).rows.length, 3);
  assert.deepEqual(rowsToSales(await readTable("export.xlsx", xlsx), fill, true).rows.map(r => [r.date, r.amount]), [["2026-12-01", "150"], ["2026-12-02", "30"]]);
  // "Date (UTC)" with a space, any case; "Wallet Address" is preferred over a plain "Address".
  const both = rowsToPayments(readCsv("address,DATE (utc),amount,Wallet Address\nignored,01-12-2026,5,WalletCol\n")).rows;
  assert.deepEqual(both, [{ date: "2026-12-01", amount: "5", wallet: "WalletCol" }]);
  assert.throws(() => rowsToPayments(readCsv("When,Amount\n1,2")), /"Date" or "Date\(UTC\)" or "Date \(UTC\)"/u);
});

test("deleting history keeps profiles, wallets, links and number sequences", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const setup = await inv.setup();
  await inv.importParties("vendor", "v.csv", b64("Company Name,Shortcut\nIdlemine Gaming Company,IDMG\n"));
  const [idmg] = (await inv.setup()).parties.vendor;
  const gen = (number: string) => inv.generateTo({
    companyId: setup.parties.sender[0].id, vendorId: idmg.id, title: "Payment Voucher", currency: "USDT",
    days: [{ number, date: "2026-12-01", description: "x", vendorId: null, payments: [{ wallet: "W1", amount: "5" }] }],
  });
  const a = await gen("IDMG-001");
  await gen("IDMG-002");
  await inv.deleteInvoice(a.invoices[0].id);
  assert.deepEqual((await inv.history()).map(h => h.number), ["IDMG-002"]);
  await assert.rejects(inv.deleteInvoice(a.invoices[0].id), /not found/u);
  assert.equal(await inv.clearHistory(), 1);
  assert.deepEqual(await inv.history(), []);
  const after = await inv.setup();
  assert.equal(after.parties.vendor.length, 1);
  assert.equal(after.parties.sender.length, 1);
  assert.equal(after.wallets.length, 1);
  // Numbering continues at 003, the wallet is still linked, and old numbers stay used.
  assert.deepEqual(after.counters.to, { IDMG: 3 });
  const parsed = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n05-01-2027,9,W1\n"), "", "", null);
  assert.deepEqual(parsed.days.map(d => [d.number, d.vendorId]), [["IDMG-003", idmg.id]]);
  await assert.rejects(gen("IDMG-001"), /IDMG-001 was already issued — the next free number for Idlemine Gaming Company is IDMG-003/u);
  assert.equal((await gen("IDMG-003")).invoices[0].number, "IDMG-003");
});

test("descriptions list and line rule: line 1 Advertising Services, lines 2+ picked", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const imp = await inv.importDescriptions("d.csv", b64("Notes,Description\nx,Hosting Services\ny,  SEO   Services \nz,hosting services\n,\n"));
  assert.deepEqual([imp.added, imp.existing], [2, 0]);
  assert.deepEqual((await inv.setup()).descriptions.map(d => d.text), ["Hosting Services", "SEO Services"]);
  const again = await inv.importDescriptions("d2.csv", b64("description\nSEO Services\nContent Writing\n"));
  assert.deepEqual([again.added, again.existing, again.ids.length], [1, 1, 2]);
  await assert.rejects(inv.importDescriptions("d.csv", b64("Text\nHosting\n")), /"Description"/u);
  assert.equal(await inv.removeDescriptions(again.ids), 2);
  assert.deepEqual((await inv.setup()).descriptions.map(d => d.text), ["Hosting Services"]);

  const setup = await inv.setup();
  const vendor = await inv.saveParty({ kind: "vendor", name: "Vendor A", address: "", contact: "" });
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,100,WA\n01-12-2026,50,WA\n01-12-2026,25,WA\n02-12-2026,70,WA\n";
  // VENDOR: one voucher with 3 lines; line 1 is Advertising Services, lines 2+ take the saved list (only Hosting Services is left).
  const parsed = await inv.parseUpload("p.csv", b64(sheet), "PV-0001", "Advertising Services", vendor.id);
  assert.deepEqual(parsed.days.map(d => [d.description, d.payments.map(p => p.description ?? "(line 1)")]),
    [["Advertising Services", ["(line 1)", "Hosting Services", "Hosting Services"]], ["Advertising Services", ["(line 1)"]]]);
  const base = { companyId: setup.parties.sender[0].id, vendorId: vendor.id, title: "Payment Voucher", currency: "USDT" };
  // A line cleared by hand still blocks generating.
  const cleared = parsed.days.map(d => ({ ...d, payments: d.payments.map((p, j) => (j ? { ...p, description: "" } : p)) }));
  await assert.rejects(inv.generateTo({ ...base, days: cleared }), /PV-0001: choose a description for line 2/u);
  const days = parsed.days.map(d => ({ ...d, payments: d.payments.map((p, j) => (j ? { ...p, description: ["", "Hosting Services", "SEO Services"][j] } : p)) }));
  const out = await inv.generateTo({ ...base, days });
  assert.deepEqual(out.invoices.map(i => [i.number, i.total, i.description]), [["PV-0001", "175", "Advertising Services"], ["PV-0002", "70", "Advertising Services"]]);
  const xml = await docText((await inv.file(out.invoices[0].id))!.docx);
  assert.ok(["Advertising Services", "Hosting Services", "SEO Services", "175.00"].every(t => xml.includes(t)));

  // SALES (one invoice per day): the 3 payments become 3 lines on one invoice; every line from the saved list (only Hosting Services is left).
  const sales = await inv.parseSales("s.csv", b64(sheet), { firstNumber: "INV-0001", startDate: "", step: "day", description: "", combine: true });
  assert.deepEqual(sales.rows[0].lines!.map(l => [l.description, l.amount]), [["Hosting Services", "100"], ["Hosting Services", "50"], ["Hosting Services", "25"]]);
  assert.equal(sales.rows[1].lines, undefined);
  const req = { senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id };
  const blank = sales.rows.map(r => (r.lines ? { ...r, lines: r.lines.map((l, k) => (k ? { ...l, description: "" } : l)) } : r));
  await assert.rejects(inv.generateFrom({ ...req, rows: blank }), /SFHK-\d+: choose a description for line 2/u);
  const gen = await inv.generateFrom({ ...req, rows: pickRows(sales.rows) });
  assert.deepEqual(gen.invoices.map(i => [i.total, i.description]), [["175", "Hosting Services"], ["70", "Hosting Services"]]);
  const sx = await docText((await inv.file(gen.invoices[0].id))!.docx);
  assert.ok(["Hosting Services", "100", "50", "Total", "$175"].every(t => sx.includes(t)));
  // A single-line invoice with a blank description gets Advertising Services.
  const one = await inv.generateFrom({ ...req, rows: [{ number: "X-1", date: "2026-12-05", description: " ", amount: "9", walletId: null }] });
  assert.equal(one.invoices[0].description, "Advertising Services");
});

test("lines 2+ default: filled on upload in both modes, must be a saved description", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  await inv.importDescriptions("d.csv", b64("Description\nHosting Services\nSEO Services\n"));
  await assert.rejects(inv.setLineDefault("Something Else"), /not in the Descriptions list/u);
  assert.equal(await inv.setLineDefault("SEO Services"), "SEO Services");
  assert.equal((await inv.setup()).lineDefault, "SEO Services");
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,100,WA\n01-12-2026,50,WA\n01-12-2026,25,WA\n";
  const parsed = await inv.parseUpload("p.csv", b64(sheet), "PV-0001", "Advertising Services", null);
  assert.deepEqual(parsed.days[0].payments.map(p => p.description), [undefined, "SEO Services", "SEO Services"]);
  const sales = await inv.parseSales("s.csv", b64(sheet), { firstNumber: "INV-0001", startDate: "", step: "day", description: "", combine: true });
  // Line 1 takes the list in turn; lines 2+ take the lines 2+ default.
  assert.deepEqual(sales.rows[0].lines!.map(l => l.description), ["Hosting Services", "SEO Services", "SEO Services"]);
  // Ready to generate without picking anything.
  const setup = await inv.setup();
  const gen = await inv.generateFrom({ senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id, rows: sales.rows });
  assert.equal(gen.invoices[0].total, "175");
  // Deleting the default description clears it; blank lines then take the saved list in turn.
  const seo = setup.descriptions.find(d => d.text === "SEO Services")!;
  await inv.removeDescriptions([seo.id]);
  assert.equal((await inv.setup()).lineDefault, "");
  const after = await inv.parseUpload("p.csv", b64(sheet), "PV-0001", "Advertising Services", null);
  assert.deepEqual(after.days[0].payments.map(p => p.description), [undefined, "Hosting Services", "Hosting Services"]);
});


test("one document per wallet per date; a wallet's lines 2+ fill from the file, its memory, then the default", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const setup = await inv.setup();
  const vendor = await inv.saveParty({ kind: "vendor", name: "Vendor A", address: "", contact: "" });
  const base = { companyId: setup.parties.sender[0].id, vendorId: vendor.id, title: "Payment Voucher", currency: "USDT" };
  // 22 Nov: two payments from 0xFB25 and one from 0xb89F → two vouchers on the same date.
  const sheet = "Date(UTC),Amount,Address\n2024-11-22 08:00,100,0xFB25\n2024-11-22 09:00,40,0xb89F\n2024-11-22 10:00,25,0xFB25\n2024-11-23 10:00,70,0xb89F\n";
  const first = await inv.parseUpload("p.csv", b64(sheet), "PV-0001", "Advertising Services", null);
  assert.deepEqual(first.days.map(d => [d.number, d.date, dayWallets(d).join(), d.payments.length, d.total]),
    [["PV-0001", "2024-11-22", "0xFB25", 2, "125"], ["PV-0002", "2024-11-22", "0xb89F", 1, "40"], ["PV-0003", "2024-11-23", "0xb89F", 1, "70"]]);
  assert.deepEqual(first.days[0].payments.map(p => [p.description, p.from]), [[undefined, undefined], ["", undefined]]);
  await inv.generateTo({ ...base, days: first.days.map((d, i) => (i ? d : { ...d, payments: d.payments.map((p, j) => (j ? { ...p, description: "SEO Services" } : p)) })) });

  // Next upload: 0xFB25's extra lines fill from its saved description; a new wallet takes the default.
  await inv.importDescriptions("d.csv", b64("Description\nContent Writing\n"));
  await inv.setLineDefault("Content Writing");
  const second = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n01-12-2026,10,0xFB25\n01-12-2026,20,0xFB25\n01-12-2026,30,0xFB25\n01-12-2026,5,0xNEW\n01-12-2026,6,0xNEW\n"), "PV-0010", "Advertising Services", null);
  assert.deepEqual(second.days.map(d => [dayWallets(d).join(), d.payments.map(p => [p.description, p.from])]), [
    ["0xFB25", [[undefined, undefined], ["SEO Services", "wallet"], ["SEO Services", "wallet"]]],
    ["0xNEW", [[undefined, undefined], ["Content Writing", "default"]]],
  ]);

  // A Description column wins for new and remembered wallets, line 1 included; blank cells fall back.
  const withCol = "Date,Amount,Wallet Address,Description\n03-12-2026,10,0xFB25,Consulting\n03-12-2026,20,0xFB25,Design Work\n03-12-2026,30,0xFB25,\n";
  const third = await inv.parseUpload("p.csv", b64(withCol), "PV-0020", "Advertising Services", null);
  assert.equal(third.days[0].description, "Consulting");
  assert.deepEqual(third.days[0].payments.map(p => [p.description, p.from]), [[undefined, "file"], ["Design Work", "file"], ["SEO Services", "wallet"]]);

  // Editing a line and generating updates that wallet's saved description (the last line wins).
  await inv.generateTo({ ...base, days: third.days });
  const fourth = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n04-12-2026,1,0xFB25\n04-12-2026,2,0xFB25\n"), "PV-0030", "Advertising Services", null);
  assert.deepEqual(fourth.days[0].payments.map(p => p.description), [undefined, "SEO Services"]);

  // SALES: same grouping, its own wallet memory.
  const req = { senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id };
  const fill = { firstNumber: "INV-0001", startDate: "", step: "day" as const, description: "", combine: true };
  const s1 = await inv.parseSales("s.csv", b64(sheet), fill);
  assert.deepEqual(s1.rows.map(r => [r.number, r.date, r.lines?.[0].wallet ?? "", r.amount, r.lines?.length ?? 1]),
    [[`SFHK-${spreadNumber("SFHK", null)}`, "2024-11-22", "0xFB25", "125", 2], [`SFHK-${spreadNumber("SFHK", spreadNumber("SFHK", null))}`, "2024-11-22", "", "40", 1], [s1.rows[2].number, "2024-11-23", "", "70", 1]]);
  assert.deepEqual(s1.rows[0].lines!.map(l => [l.description, l.from]), [["Content Writing", "list"], ["Content Writing", "default"]]);
  assert.deepEqual(s1.warnings.filter(w => w.includes("different wallets")), []);
  await inv.generateFrom({ ...req, rows: s1.rows.map(r => (r.lines ? { ...r, lines: r.lines.map((l, j) => (j ? { ...l, description: "Media Buying" } : l)) } : r)) });
  const s2 = await inv.parseSales("s.csv", b64(sheet.replace(/2024-11-2/gu, "2024-12-0")), fill);
  assert.deepEqual(s2.rows[0].lines!.map(l => [l.description, l.from]), [["Content Writing", "list"], ["Media Buying", "wallet"]]);
  const s3 = await inv.parseSales("s.csv", b64(withCol), { ...fill, combine: false });
  assert.deepEqual(s3.rows.map(r => r.description), ["Consulting", "Design Work", "Content Writing"]);
});

test("document layouts: Classic + Model 01–50, all different, chosen per Our Company profile", async () => {
  assert.equal(DOC_LAYOUTS.length, 51);
  assert.deepEqual(DOC_LAYOUTS.slice(0, 3).map(l => [l.id, l.name]), [["classic", "Classic (original String Fintech invoice)"], ["m01", "Model 01"], ["m02", "Model 02"]]);
  assert.equal(DOC_LAYOUTS[50].name, "Model 50");
  const specs = DOC_LAYOUTS.slice(1).map(l => layoutSpec(l.id)!);
  assert.equal(new Set(specs.map(s => `${s.header}-${s.details}-${s.table}`)).size, 50, "structures differ");
  // Every style of every axis is used.
  for (const [k, n] of [["header", 5], ["details", 3], ["table", 4], ["family", 3], ["wallet", 3]] as const) {
    assert.equal(new Set(specs.map(s => s[k])).size, n, k);
  }
  assert.deepEqual([...new Set(specs.map(s => s.font))].sort(), ["Arial", "Calibri", "Georgia", "Segoe UI", "Tahoma", "Times New Roman", "Verdana"]);
  assert.equal(layoutSpec("m51" as never), null);
  // Colours: all 10 palettes used, 5 models each; neighbouring models differ; Classic stays orange.
  assert.equal(new Set(specs.map(s => s.palette)).size, MODEL_PALETTES.length);
  for (let p = 0; p < MODEL_PALETTES.length; p++) assert.equal(specs.filter(s => s.palette === p).length, 5);
  specs.slice(1).forEach((s, k) => assert.notEqual(s.palette, specs[k].palette, `m${k + 2} vs m${k + 1}`));
  assert.equal(new Set(specs.map(s => `${s.header}-${s.palette}`)).size > 10, true, "colours are not tied to headers");
  assert.equal(modelPalette("classic").accent, "F97316");

  const inv = new InvoiceService(new MemoryStore());
  const setup = await inv.setup();
  const sender = setup.parties.sender[0];
  assert.equal(sender.layout, "classic");
  await assert.rejects(inv.saveParty({ ...sender, layout: "m99" }), /Unknown document layout/u);
  assert.equal((await inv.saveParty({ id: sender.id, kind: "sender", name: sender.name, address: sender.address, contact: sender.contact, layout: "m37" })).layout, "m37");
  assert.equal((await inv.saveParty({ id: sender.id, kind: "sender", name: sender.name, address: "New address", contact: "" })).layout, "m37");

  for (const { id } of DOC_LAYOUTS) {
    for (const mode of ["from", "to"] as const) {
      const { fileName, docx } = await inv.layoutPreview(mode, id, sender.id);
      assert.equal(fileName, `Sample_${mode === "from" ? "Invoice" : "Voucher"}_${id}.docx`);
      const zip = await JSZip.loadAsync(docx);
      const xml = await zip.file("word/document.xml")!.async("string");
      const text = xml.replace(/<[^>]+>/gu, "");
      const original = id === "classic" && mode === "from"; // the original String Fintech invoice (see the Classic tests)
      for (const s of original
        ? [sender.name, "Sample Recipient Ltd", "SAMPLE-001", "Advertising Services", "Sample line 2", "125", "50", "$175", "Bill To", "Invoice", "Wallet Details:"]
        : [sender.name, "Sample Recipient Ltd", "SAMPLE-001", "Advertising Services", "Sample line 2", "125.00", "50.00", "175.00",
          mode === "from" ? "BILL TO" : "PAID TO", mode === "from" ? "INVOICE" : "PAYMENT VOUCHER", "PAYMENT WALLET"]) {
        assert.ok(text.includes(s), `${id}/${mode}: ${s}`);
      }
      if (original) continue;
      const font = layoutSpec(id)?.font ?? "Calibri";
      assert.ok((await zip.file("word/styles.xml")!.async("string")).includes(font), `${id}: font ${font}`);
      assert.ok(!/<\/w:tbl><\/w:tc>/u.test(xml), `${id}/${mode}: a table cell ends with a table`);
      // SALES uses the model's palette; VENDOR stays teal.
      const colour = mode === "from" ? modelPalette(id).accent : "0F766E";
      assert.ok(xml.includes(colour), `${id}/${mode}: colour ${colour}`);
      if (mode === "from" && id !== "classic") assert.ok(!xml.includes("F97316"), `${id}: no orange left`);
    }
  }

  // Generated documents follow the issuing company's model.
  const out = await inv.generateFrom({ senderId: sender.id, clientId: setup.parties.client[0].id, rows: [{ number: "L-1", date: "2026-12-01", description: "", amount: "10", walletId: null }] });
  const styles = await (await JSZip.loadAsync((await inv.file(out.invoices[0].id))!.docx)).file("word/styles.xml")!.async("string");
  assert.ok(styles.includes(layoutSpec("m37")!.font));
});

test("wallet → Our Company is remembered per mode; the next upload issues from the same company and its layout", async () => {
  const inv = new InvoiceService(new MemoryStore());
  const setup = await inv.setup();
  const main = setup.parties.sender[0];
  const second = await inv.saveParty({ kind: "sender", name: "Second Co Ltd", address: "2 Road", contact: "", layout: "m10" });
  const vendor = (await inv.saveParty({ kind: "vendor", name: "Vendor A", address: "", contact: "" })).id;

  // VENDOR: first upload has no memory; W1 is switched to Second Co on its row, W2 stays on the page's company.
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,10,W1\n01-12-2026,20,W2\n";
  const first = await inv.parseUpload("p.csv", b64(sheet), "PV-0001", "", vendor);
  assert.deepEqual(first.days.map(d => [d.wallets[0], d.companyId, d.companyLinked]), [["W1", null, null], ["W2", null, null]]);
  const days = first.days.map(d => (d.wallets[0] === "W1" ? { ...d, companyId: second.id } : d));
  const out = await inv.generateTo({ companyId: main.id, vendorId: vendor, title: "Payment Voucher", currency: "USDT", days });
  assert.deepEqual(out.invoices.map(i => i.issuer), ["Second Co Ltd", main.name]);
  const doc = await JSZip.loadAsync((await inv.file(out.invoices[0].id))!.docx);
  assert.ok((await doc.file("word/styles.xml")!.async("string")).includes(layoutSpec("m10")!.font), "Second Co's model");

  // Next upload (page still on the main company): each wallet comes back with its remembered company.
  const again = await inv.parseUpload("p.csv", b64("Date,Amount,Wallet Address\n05-12-2026,1,W1\n05-12-2026,2,W2\n05-12-2026,3,W3\n"), "PV-0010", "", vendor);
  assert.deepEqual(again.days.map(d => [d.wallets[0], d.companyId]), [["W1", second.id], ["W2", main.id], ["W3", null]]);
  assert.equal(again.rememberedIssuer, 2);
  const out2 = await inv.generateTo({ companyId: main.id, vendorId: vendor, title: "Payment Voucher", currency: "USDT", days: again.days });
  assert.deepEqual(out2.invoices.map(i => i.issuer), ["Second Co Ltd", main.name, main.name]);

  // SALES keeps its own memory: W1 is new there.
  const s1 = await inv.parseSales("s.csv", b64("Date,Amount,Wallet Address\n01-12-2026,10,W1\n"), fill);
  assert.deepEqual(s1.rows.map(r => r.senderId), [null]);
  await inv.generateFrom({ senderId: main.id, clientId: setup.parties.client[0].id, rows: s1.rows.map(r => ({ ...r, senderId: second.id })) });
  const s2 = await inv.parseSales("s.csv", b64("Date,Amount,Wallet Address\n02-12-2026,10,W1\n"), fill);
  assert.deepEqual(s2.rows.map(r => [r.senderId, r.senderLinked]), [[second.id, second.id]]);
  const gen = await inv.generateFrom({ senderId: main.id, clientId: setup.parties.client[0].id, rows: s2.rows });
  assert.equal(gen.invoices[0].issuer, "Second Co Ltd");

  // A deleted company is refused instead of silently swapped.
  await inv.deleteParty(second.id);
  await assert.rejects(inv.generateFrom({ senderId: main.id, clientId: setup.parties.client[0].id, rows: s2.rows }), /Our Company no longer exists/u);
  assert.deepEqual((await inv.parseSales("s.csv", b64("Date,Amount,Wallet Address\n03-12-2026,10,W1\n"), fill)).rows.map(r => r.senderId), [null]);
});

test("Our Company list: optional Document Model(s) column sets each company's model", async () => {
  for (const [text, id] of [["Classic", "classic"], ["classic", "classic"], ["Model 1", "m01"], ["model1", "m01"], ["MODEL 05", "m05"], ["model-23", "m23"],
    ["5", "m05"], ["05", "m05"], [" Model  50 ", "m50"], ["model 0", null], ["Model 51", null], ["Modern", null], ["m5", null]] as const) {
    assert.equal(parseDocLayout(text), id, text);
  }
  const inv = new InvoiceService(new MemoryStore());
  const before = (await inv.setup()).parties.sender[0];
  const sheet = `Company Name,Address,Document Models\n${before.name},,model2\nVinay Co,1 Road,Model 1\nPrakash Co,2 Road,\nOdd Co,3 Road,Model 99\n`;
  const r = await inv.importParties("sender", "c.csv", b64(sheet));
  assert.deepEqual([r.added, r.updated, r.unchanged], [3, 1, 0]);
  assert.ok(r.warnings.some(w => /Row 5: Document Model "Model 99"/u.test(w)));
  const layoutOf = async (name: string) => (await inv.setup()).parties.sender.find(p => p.name === name)?.layout;
  assert.equal(await layoutOf(before.name), "m02");
  assert.equal(await layoutOf("Vinay Co"), "m01");
  assert.equal(await layoutOf("Prakash Co"), "classic");
  assert.equal(await layoutOf("Odd Co"), "classic");
  // "Document Model" header too; a blank cell keeps the saved model.
  const again = await inv.importParties("sender", "c.csv", b64("Company Name,Document Model\nVinay Co,\nPrakash Co,MODEL 7\n"));
  assert.deepEqual([again.updated, again.unchanged], [1, 1]);
  assert.equal(await layoutOf("Vinay Co"), "m01");
  assert.equal(await layoutOf("Prakash Co"), "m07");
  // Vendor and client lists ignore the column (their documents use the issuing company's model).
  const vendors = await inv.importParties("vendor", "v.csv", b64("Company Name,Document Model\nVendor X,Model 3\n"));
  assert.ok(vendors.warnings.some(w => /only for Our Company/u.test(w)));
  assert.equal((await inv.setup()).parties.vendor.find(v => v.name === "Vendor X")?.layout ?? "classic", "classic");
});

test("STRING FINTECH HK LTD. is added to Bill To once, and stays removed if deleted", async () => {
  const store = new MemoryStore();
  const inv = new InvoiceService(store);
  const setup = await inv.setup();
  const own = setup.parties.client.filter(c => c.name === "STRING FINTECH HK LTD.");
  assert.equal(own.length, 1);
  assert.equal(own[0].address, setup.parties.sender[0].address);
  assert.ok(setup.parties.client.some(c => c.name === "7searchppc"), "the other default client is kept");
  await inv.deleteParty(own[0].id);
  const again = await new InvoiceService(store).setup();
  assert.ok(!again.parties.client.some(c => c.name === "STRING FINTECH HK LTD."));
});

test("uploaded company lists are kept for the × after a reload; removing them clears it; STRING FINTECH reset to Classic once", async () => {
  const store = new MemoryStore();
  const inv = new InvoiceService(store);
  const own = (await inv.setup()).parties.sender[0];
  await inv.saveParty({ id: own.id, kind: "sender", name: own.name, address: own.address, contact: own.contact, layout: "m09" });
  // Next start (deploy): reset once to Classic, then a manual choice stays.
  const next = new InvoiceService(store);
  assert.equal((await next.setup()).parties.sender[0].layout, "m09", "the reset ran at the first start, before the change");
  await store.setSetting("invoice.ownCompanyClassic", null);
  const reset = new InvoiceService(store);
  assert.equal((await reset.setup()).parties.sender[0].layout, "classic");
  await reset.saveParty({ id: own.id, kind: "sender", name: own.name, address: own.address, contact: own.contact, layout: "m04" });
  assert.equal((await new InvoiceService(store).setup()).parties.sender[0].layout, "m04");

  const r = await inv.importParties("sender", "ours.xlsx.csv", b64("Company Name,Address\nA Co,1 St\nB Co,2 St\n"));
  const c = await inv.importParties("client", "pasted.tsv", b64("Company Name\tAddress\nZ Client\t9 St\n"));
  let lists = (await inv.setup()).lists;
  assert.deepEqual(lists.sender, { name: "ours.xlsx.csv", ids: r.ids, added: 2, updated: 0, unchanged: 0 });
  assert.equal(lists.client?.name, "Pasted rows");
  assert.deepEqual(lists.client?.ids, c.ids);
  // One profile deleted by hand: the list shows what is left.
  await inv.deleteParty(r.ids[0]);
  assert.deepEqual((await inv.setup()).lists.sender?.ids, [r.ids[1]]);
  // × removes the rest and the saved list.
  await inv.removeParties("sender", [r.ids[1]]);
  lists = (await inv.setup()).lists;
  assert.equal(lists.sender, undefined);
  assert.ok(lists.client);
});


const docParts = async (docx: Buffer, part = "word/document.xml") => {
  const xml = await (await JSZip.loadAsync(docx)).file(part)!.async("string");
  return { xml, text: xml.replace(/<[^>]+>/gu, "") };
};

test("Classic = the original String Fintech invoice, filled in (company, Bill To, number, date, lines, total, wallet)", async () => {
  assert.deepEqual(dayParts("2024-08-14"), { day: "14", ord: "th", month: "August", year: "2024" });
  assert.deepEqual([1, 2, 3, 11, 12, 13, 21, 22, 23, 31].map(d => dayParts(`2026-01-${String(d).padStart(2, "0")}`).ord),
    ["st", "nd", "rd", "th", "th", "th", "st", "nd", "rd", "st"]);

  const sender = { id: 1, kind: "sender" as const, name: "STRING FINTECH HK LTD.", address: "3/F, Chinachem Tower 34-37 Connaught Road Central, Central Hong Kong.", contact: "852-65385852", prefix: "", logo: null, layout: "classic" as const, createdAt: 0 };
  const client = { ...sender, id: 2, kind: "client" as const, name: "Acme & Co <Ltd>", address: "91 Example Road, London\nSW1 1AA", contact: "" };
  const docx = await fromInvoiceDocx({
    sender, client, number: "SFHK-157", date: "2024-08-14", amount: "175.5",
    lines: [{ description: "Large Rectangle Ad (336x280) CPM", amount: "125.5" }, { description: "Marketing Services", amount: "50" }],
    wallet: { label: "TRX", address: "TWalletAddress123" },
  });
  const { xml, text } = await docParts(docx);
  assert.ok(!/\{\{/u.test(xml), "no token left");
  for (const s of ["STRING FINTECH HK LTD.", "Address: 3/F, Chinachem Tower", "Ph: 852-65385852", "Invoice", "Bill To", "Acme &amp; Co &lt;Ltd&gt;", "91 Example Road, London", "SW1 1AA",
    "Invoice Number:", "SFHK-157", "Date:", "DESCRIPTION", "AMOUNT", "Large Rectangle Ad (336x280) CPM", "125.5", "Marketing Services", "50", "Total", "$", "175.5", "Wallet Details:", "TRX", "TWalletAddress123"]) {
    assert.ok(xml.includes(s) || text.includes(s), s);
  }
  // Date written as in the original: 14 + superscript "th" + August 2024.
  assert.ok(/14<\/w:t>.*?<w:vertAlign w:val="superscript"\/>.*?th<\/w:t>.*?August<\/w:t>.*?2024</su.test(xml));
  // One row per line, in order; the original's other rows are gone.
  assert.ok(text.indexOf("Large Rectangle") < text.indexOf("Marketing Services") && text.indexOf("Marketing Services") < text.indexOf("Total"));
  assert.equal((xml.match(/Large Rectangle/gu) ?? []).length, 1);
  for (const old of ["ARISEPEAK", "Battersea", "SFHK-156", "291240", "TPoE"]) assert.ok(!xml.includes(old), old);
  // The original look: yellow header row, double orange rules, red wallet address, Arial; logo kept in the header.
  const zip = await JSZip.loadAsync(docx);
  assert.ok(zip.file("word/media/image2.png"), "String Fintech logo kept");
  assert.ok((await zip.file("word/header1.xml")!.async("string")).includes("<w:drawing>"));
  const footer = (await docParts(docx, "word/footer1.xml")).text;
  assert.ok(footer.includes("STRING FINTECH HK LTD.") && footer.includes("3/F, Chinachem Tower") && footer.includes("Ph: 852-65385852"));
  assert.ok(!zip.file("word/embeddings/oleObject1.bin"));
});

test("Classic for another company: its own name, address, e-mail and logo (or no logo); no wallet = no Wallet Details", async () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAEElEQVR4nGP4z8DAwMDAAAAOBAEBf1JqzQAAAABJRU5ErkJggg==";
  const base = { id: 3, kind: "sender" as const, name: "Other Co", address: "1 Main St", contact: "billing@other.example", prefix: "", logo: png, layout: "classic" as const, createdAt: 0 };
  const client = { ...base, id: 4, kind: "client" as const, name: "Client", address: "", contact: "", logo: null };
  const inv = { sender: base, client, number: "OC-1", date: "2026-12-01", amount: "10", lines: [{ description: "Service", amount: "10" }], wallet: null };
  const withLogo = await JSZip.loadAsync(await fromInvoiceDocx(inv));
  assert.ok(withLogo.file("word/media/logo.png") && !withLogo.file("word/media/image2.png"), "String Fintech logo replaced");
  assert.ok((await withLogo.file("word/_rels/header1.xml.rels")!.async("string")).includes("media/logo.png"));
  const hdr = await withLogo.file("word/header1.xml")!.async("string");
  const [, cx, cy] = /<wp:extent cx="(\d+)" cy="(\d+)"/u.exec(hdr)!;
  assert.equal(Number(cx), Number(cy) * 2, "width follows the 2:1 logo");
  const body = await withLogo.file("word/document.xml")!.async("string");
  assert.ok(body.includes("Other Co") && body.includes("billing@other.example") && !body.includes("Ph: billing"));
  assert.ok(!body.includes("Wallet Details"), "no wallet table");
  assert.ok(!body.includes("STRING FINTECH"));

  const noLogo = await JSZip.loadAsync(await fromInvoiceDocx({ ...inv, sender: { ...base, logo: null } }));
  assert.ok(!(await noLogo.file("word/header1.xml")!.async("string")).includes("<w:drawing>"), "no logo drawn");
});

const PNG_2x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAEElEQVR4nGP4z8DAwMDAAAAOBAEBf1JqzQAAAABJRU5ErkJggg==", "base64");

/** A letterhead like a company would make: logo (+ optional company text) in the header, details in the footer. */
async function sampleLetterhead(headerText: boolean, footer = true): Promise<Buffer> {
  const logo = new ImageRun({ type: "png", data: PNG_2x1, transformation: { width: 120, height: 60 } });
  const headerKids = [new Paragraph({ children: [logo] }), ...(headerText ? [new Paragraph({ children: [new TextRun({ text: "NEW NAME HOLDINGS LTD.", bold: true, color: "1D4ED8" })] }), new Paragraph("9 New Street, Hong Kong · Ph: 852-11112222")] : [])];
  return Buffer.from(await Packer.toBuffer(new Document({
    sections: [{
      properties: { page: { margin: { top: 2000, bottom: 1600, header: 300, footer: 300 } } },
      headers: { default: new Header({ children: headerKids }) },
      ...(footer ? { footers: { default: new Footer({ children: [new Paragraph("NEW NAME HOLDINGS LTD. — Registered in Hong Kong")] }) } } : {}),
      children: [new Paragraph("Letterhead body text that must not appear")],
    }],
  })));
}

test("Classic letterhead: header (logo + company details) and footer come from the .docx; the Classic body stays", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const sender = setup.parties.sender[0];
  const client = setup.parties.client[0];
  await assert.rejects(inv.saveLetterhead(sender.id, "x.pdf", "AAAA"), /Word \.docx/u);
  await assert.rejects(inv.saveLetterhead(sender.id, "x.docx", Buffer.from("not a zip").toString("base64")), /not a Word \.docx/u);
  const bare = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("no header")] }] }));
  await assert.rejects(inv.saveLetterhead(sender.id, "bare.docx", Buffer.from(bare).toString("base64")), /no page header or footer/u);

  const saved = await inv.saveLetterhead(sender.id, "C:\\fakepath\\New Letterhead.docx", (await sampleLetterhead(true)).toString("base64"));
  assert.equal(saved.fileName, "New Letterhead.docx");
  assert.deepEqual((await inv.setup()).letterheads, { [sender.id]: "New Letterhead.docx" });

  const out = await inv.generateFrom({ senderId: sender.id, clientId: client.id, rows: [{ number: "LH-1", date: "2026-12-01", description: "Advertising Services", amount: "10", walletId: setup.wallets[0]?.id ?? null }] });
  const zip = await JSZip.loadAsync((await inv.file(out.invoices[0].id))!.docx);
  const body = await zip.file("word/document.xml")!.async("string");
  const header = await zip.file("word/header1.xml")!.async("string");
  const footer = await zip.file("word/footer1.xml")!.async("string");
  // The Classic body: double orange rules, Invoice title, Bill To, yellow DESCRIPTION | AMOUNT (USD), Total, Wallet Details.
  for (const s of ['cmpd="dbl"', ">Invoice<", "Bill To", "DESCRIPTION", "AMOUNT", "Total", "LH-1", client.name]) assert.ok(body.includes(s) || body.replace(/<[^>]+>/gu, "").includes(s.replace(/[<>]/gu, "")), s);
  assert.ok(!body.includes("Letterhead body text"), "the letterhead's own body is not used");
  // The header carries the company details, so the body does not repeat them.
  assert.ok(!body.includes(sender.name), "company block left to the letterhead header");
  assert.ok(header.includes("NEW NAME HOLDINGS LTD.") && footer.includes("Registered in Hong Kong"));
  assert.ok(!footer.includes(sender.name));
  // The letterhead's logo replaces the template's.
  const hrels = await zip.file("word/_rels/header1.xml.rels")!.async("string");
  const media = /Target="(media\/header-[^"]+)"/u.exec(hrels)?.[1];
  assert.ok(media && zip.file(`word/${media}`), hrels);
  assert.ok(!zip.file("word/media/image2.png"), "template logo removed");
  assert.match(await zip.file("[Content_Types].xml")!.async("string"), /Extension="png"/u);
  // Taller letterhead margins are kept; header/footer distances come from the letterhead.
  const pgMar = /<w:pgMar [^>]*>/u.exec(body)![0];
  assert.match(pgMar, /w:top="2000"/u);
  assert.match(pgMar, /w:bottom="1600"/u);
  assert.match(pgMar, /w:header="300"/u);

  // Logo-only header: the body keeps the company details from the profile; no footer in the letterhead keeps the default footer.
  await inv.saveLetterhead(sender.id, "logo.docx", (await sampleLetterhead(false, false)).toString("base64"));
  const out2 = await inv.generateFrom({ senderId: sender.id, clientId: client.id, rows: [{ number: "LH-2", date: "2026-12-01", description: "", amount: "5", walletId: null }] });
  const z2 = await JSZip.loadAsync((await inv.file(out2.invoices[0].id))!.docx);
  assert.ok((await z2.file("word/document.xml")!.async("string")).includes(sender.name));
  assert.ok((await z2.file("word/footer1.xml")!.async("string")).includes(sender.name), "default footer filled from the profile");

  // Other models ignore it; removing it brings back the default Classic header (template logo).
  await inv.removeLetterhead(sender.id);
  assert.deepEqual((await inv.setup()).letterheads, {});
  const out3 = await inv.generateFrom({ senderId: sender.id, clientId: client.id, rows: [{ number: "LH-3", date: "2026-12-01", description: "", amount: "5", walletId: null }] });
  const z3 = await JSZip.loadAsync((await inv.file(out3.invoices[0].id))!.docx);
  assert.ok(!(await z3.file("word/_rels/header1.xml.rels")!.async("string")).includes("media/header-"));
});

test("Descriptions file: kept for the × after a reload; × (or Clear all) removes it", async () => {
  const store = oneClientStore();
  const inv = new InvoiceService(store);
  assert.equal((await inv.setup()).descriptionsFile, null);
  const r = await inv.importDescriptions("C:\\fakepath\\Descriptions.csv", b64("Description\nHosting Services\nSEO Services\nHosting Services\n"));
  // A new service on the same store = a page reload.
  const file = (await new InvoiceService(store).setup()).descriptionsFile;
  assert.deepEqual(file && { ...file, ids: file.ids.length }, { name: "Descriptions.csv", ids: 2, added: 2, existing: 0 });
  // Deleting one description keeps the file with the rest; the × removes them all and the file goes.
  await inv.removeDescriptions([r.ids[0]]);
  assert.equal((await inv.setup()).descriptionsFile?.ids.length, 1);
  await inv.removeDescriptions((await inv.setup()).descriptionsFile!.ids);
  assert.equal((await inv.setup()).descriptionsFile, null);
  // Clear all forgets the file too.
  await inv.importDescriptions("d.csv", b64("Description\nMarketing Services\n"));
  assert.ok((await inv.setup()).descriptionsFile);
  await inv.removeDescriptions(null);
  assert.equal((await inv.setup()).descriptionsFile, null);
});

test("Our Company list: Wallet Address column links each wallet to its company; payments then pre-fill that company and its model", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const main = setup.parties.sender[0];
  const client = setup.parties.client[0].id;
  // An earlier link (from Generate) that the file moves to another company.
  const s0 = await inv.parseSales("s.csv", b64("Date,Amount,Wallet Address\n01-12-2026,10,WMOVE\n"), fill);
  await inv.generateFrom({ senderId: main.id, clientId: client, rows: s0.rows });

  const sheet = [
    "Company Name,Address,Shortcut,Document Model,Wallet Address",
    `Alpha Ltd,1 Road,ALPH,Model 7,"WA1, WA2;WMOVE"`,
    "Beta Ltd,2 Road,BETA,,WB1",
    "Gamma Ltd,3 Road,GAMA,Classic,WB1",
    `${main.name},,,,WMAIN`,
  ].join("\n");
  const r = await inv.importParties("sender", "companies.csv", b64(sheet));
  assert.equal(r.walletLinks, 4, JSON.stringify(r));
  assert.ok(r.warnings.some(w => /Wallet WB1 is listed under Beta Ltd and Gamma Ltd — not linked/u.test(w)), r.warnings.join("|"));
  const senders = (await inv.setup()).parties.sender;
  const alpha = senders.find(p => p.name === "Alpha Ltd")!;

  // Payments: each wallet comes back with its Our Company (marked linked); the conflicting and unknown ones do not.
  const s = await inv.parseSales("s.csv", b64("Date,Amount,Wallet Address\n02-12-2026,1,WA1\n02-12-2026,2,WA2\n02-12-2026,3,WMOVE\n02-12-2026,4,WB1\n02-12-2026,5,WMAIN\n02-12-2026,6,WNEW\n"), { ...fill, combine: false });
  // Rows in file order: WA1, WA2, WMOVE, WB1, WMAIN, WNEW.
  assert.deepEqual(s.rows.map(x => [x.amount, x.senderId, x.senderLinked]),
    [["1", alpha.id, alpha.id], ["2", alpha.id, alpha.id], ["3", alpha.id, alpha.id], ["4", null, null], ["5", main.id, main.id], ["6", null, null]]);
  // The model comes from the company: Alpha's invoices use Model 07.
  const gen = await inv.generateFrom({ senderId: main.id, clientId: client, rows: [s.rows[0]] });
  assert.equal(gen.invoices[0].issuer, "Alpha Ltd");
  const styles = await (await JSZip.loadAsync((await inv.file(gen.invoices[0].id))!.docx)).file("word/styles.xml")!.async("string");
  assert.ok(styles.includes(layoutSpec("m07")!.font));

  // Vendor lists ignore the column (Bill To lists read it: see the Bill To test).
  const c = await inv.importParties("vendor", "vendors.csv", b64("Company Name,Address,Wallet Address\nVendor X,1 Road,WV1\n"));
  assert.equal(c.walletLinks, 0);
  assert.ok(c.warnings.some(w => /read only for Our Company and Bill To lists/u.test(w)));
  // The Our Company sample has the new columns.
  const sample = await JSZip.loadAsync(await inv.sample("companies"));
  const sheetXml = await sample.file("xl/worksheets/sheet1.xml")!.async("string");
  assert.ok(sheetXml.includes("Document Model") && sheetXml.includes("Wallet Address"));
});

test("company lists: columns found by header name in any order, with flexible names and model typos", () => {
  // The user's own header row: wallet first, "company", "Company address", "shortcut", "service" (ignored), "model".
  const mine = rowsToParties(readCsv([
    "wallet address,company,Company address,shortcut,service,model",
    "TWalletOne,Alpha Ltd,1 Road HK,ALPH,Advertising,mpdel1",
    "0xWalletTwo,Beta Ltd,2 Road SG,BETA,SEO,Model 7",
  ].join("\n")));
  assert.deepEqual(mine.rows.map(r => [r.name, r.address, r.prefix, r.layout, r.wallets]),
    [["Alpha Ltd", "1 Road HK", "ALPH", "m01", ["TWalletOne"]], ["Beta Ltd", "2 Road SG", "BETA", "m07", ["0xWalletTwo"]]]);
  assert.deepEqual(mine.warnings, ['Row 2: Document Model "mpdel1" read as Model 01']);

  // "Address" next to "Company Address" (or "Location") is the wallet; next to "Wallet Address" it is the company address.
  const a = rowsToParties(readCsv("Address,Client Name,Location,Code,Layout\nWX,Gamma,3 Road,GAMA,classic\n")).rows[0];
  assert.deepEqual([a.name, a.address, a.prefix, a.layout, a.wallets], ["Gamma", "3 Road", "GAMA", "classic", ["WX"]]);
  const b = rowsToParties(readCsv("Vendor Name,Wallet,Address,Prefix\nDelta,WY,4 Road,DELT\n")).rows[0];
  assert.deepEqual([b.name, b.address, b.prefix, b.wallets], ["Delta", "4 Road", "DELT", ["WY"]]);
  // "Company Name" wins over "Name" when both are there.
  assert.equal(rowsToParties(readCsv("Name,Company Name\nPerson,Real Co\n")).rows[0].name, "Real Co");

  // Model typos.
  const read = (t: string) => readDocLayout(t);
  assert.deepEqual(read("Model 5"), { layout: "m05", guessed: false });
  for (const [t, id] of [["mpdel1", "m01"], ["modle 12", "m12"], ["mdl 3", "m03"], ["m5", "m05"], ["Clasic", "classic"], ["layout 50", "m50"]] as const) {
    assert.deepEqual(read(t), { layout: id, guessed: true }, t);
  }
  for (const t of ["banana 3", "model 51", "pdf", "xx"]) assert.equal(read(t).layout, null, t);
});

test("exchange export: Time column, YY-MM-DD HH:mm:ss dates, Amount before Total, summary row skipped", async () => {
  // Like testamount2.xlsx: Time, Coin, Network, Amount, Fee, Avg Price, T Fee, Total, Address, TXID, Status + a Total row.
  const sheet = [
    ["Time", "Coin", "Network", "Amount", "Fee", "Avg Price", "T Fee", "Total", "Address", "TXID", "Status"],
    ["26-04-30 18:29:48", "USDT", "TRX", "1500.5", "1", "1", "1", "1499.5", "TWalletA", "tx1", "Completed"],
    ["26-04-30 21:02:11", "USDT", "TRX", "500", "1", "1", "1", "499", "TWalletA", "tx2", "Completed"],
    ["2026-06-25 11:36:39", "USDT", "TRX", "250", "1", "1", "1", "249", "TWalletB", "tx3", "Completed"],
    ["", "", "", "", "", "", "", "", "", "", ""],
    ["Total ", "", "", "13518568.09", "", "", "", "13518000", "", "", ""],
  ];
  const xlsx = await writeXlsx("Withdrawals", sheet, sheet[0].map(() => 14), [3, 4, 5, 6, 7]);
  const { rows, warnings } = rowsToPayments(await readTable("testamount2.xlsx", xlsx));
  assert.deepEqual(rows.map(r => [r.date, r.amount, r.wallet]), [
    ["2026-04-30", "1500.5", "TWalletA"], ["2026-04-30", "500", "TWalletA"], ["2026-06-25", "250", "TWalletB"],
  ]);
  assert.ok(warnings.some(w => /read as YY-MM-DD/u.test(w)), warnings.join("|"));
  assert.ok(warnings.some(w => /Skipped 1 total \/ summary row/u.test(w)), warnings.join("|"));
  assert.ok(!warnings.some(w => /not recognised/u.test(w)), warnings.join("|"));

  // Through the SALES upload too.
  const inv = new InvoiceService(oneClientStore());
  const sales = await inv.parseSales("testamount2.xlsx", xlsx.toString("base64"), { ...fill, combine: true });
  assert.deepEqual(sales.rows.map(r => [r.date, r.amount]), [["2026-04-30", "2000.5"], ["2026-06-25", "250"]]);

  // "Total" is used only when there is no "Amount" column; "Timestamp" works like Date.
  assert.deepEqual(rowsToPayments(readCsv("Timestamp,Total,Address\n2026-12-01 10:00:00,75,W\n")).rows.map(r => [r.date, r.amount]), [["2026-12-01", "75"]]);
});

test("two-digit-year dates: order decided from the whole column", () => {
  const today = new Date("2026-12-11T00:00:00Z");
  // With a time of day and both readings possible: year first (exchange exports).
  assert.equal(shortDateOrder(["26-04-30 18:29:48"], today).order, "ymd");
  // Without a time: day first, as before (01-12-26 = 1 Dec 2026).
  assert.equal(shortDateOrder(["01-12-26"], today).order, "dmy");
  assert.equal(parseDate("01-12-26"), "2026-12-01");
  // Only one reading is a real, non-future date.
  assert.equal(shortDateOrder(["15-11-26", "30-11-26"], today).order, "dmy"); // no time of day: day first
  assert.equal(shortDateOrder(["26-11-30 10:00", "26-12-01 10:00"], today).order, "ymd");
  assert.equal(shortDateOrder(["31-01-26 10:00"], today).order, "dmy"); // 2031 would be in the future
  // 4-digit years are not affected.
  assert.equal(parseDate("2026-06-25 11:36:39", "ymd"), "2026-06-25");
  assert.equal(parseDate("25-06-2026 11:36", "ymd"), "2026-06-25");
});

test("Bill To list: Wallet Address column links each wallet to its client; payments pre-fill that Bill To and its numbering", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const main = setup.parties.sender.find(p => /STRING FINTECH/u.test(p.name))!;
  const defaultClient = setup.parties.client[0];
  // Flexible headers, any order: "address" is the wallet because "Company address" is there.
  const sheet = [
    "address,company,Company address,shortcut",
    `"WC1, WC2",Client One Ltd,1 Road London,CONE`,
    "WC3,Client Two Ltd,2 Road Paris,CTWO",
    "WDUP,Client Three Ltd,3 Road,CTHR",
    "WDUP,Client Four Ltd,4 Road,CFOU",
  ].join("\n");
  const r = await inv.importParties("client", "bill-to.csv", b64(sheet));
  assert.equal(r.walletLinks, 3, JSON.stringify(r));
  assert.ok(r.warnings.some(w => /Wallet WDUP is listed under Client Three Ltd and Client Four Ltd — not linked; keep it under one client/u.test(w)), r.warnings.join("|"));
  const clients = (await inv.setup()).parties.client;
  const one = clients.find(p => p.name === "Client One Ltd")!;
  const two = clients.find(p => p.name === "Client Two Ltd")!;
  assert.equal(one.address, "1 Road London");

  // Payments (Our Company = STRING FINTECH): each row gets its client, marked linked, and that client's numbers.
  const s = await inv.parseSales("p.csv", b64("Date,Amount,Wallet Address\n01-12-2026,10,WC1\n02-12-2026,20,WC2\n03-12-2026,30,WC3\n04-12-2026,40,WDUP\n05-12-2026,50,WNEW\n"),
    { ...fill, firstNumber: "", combine: false, clientId: defaultClient.id });
  assert.deepEqual(s.rows.map(x => [x.amount, x.clientId, x.linkedTo]), [
    ["10", one.id, one.id], ["20", one.id, one.id], ["30", two.id, two.id], ["40", null, null], ["50", null, null],
  ]);
  // Numbers carry Our Company's shortcut (STRING FINTECH HK LTD. = SFHK), not the clients'.
  const c1 = spreadNumber("SFHK", null), c2 = spreadNumber("SFHK", c1);
  assert.deepEqual(s.rows.slice(0, 3).map(x => x.number), [`SFHK-${c1}`, `SFHK-${c2}`, `SFHK-${spreadNumber("SFHK", c2)}`]);

  // Generate: invoices go to the linked clients (rows without one use the Bill To chosen on the page).
  const gen = await inv.generateFrom({ senderId: main.id, clientId: defaultClient.id, rows: s.rows });
  assert.deepEqual(gen.invoices.map(i => i.billTo), ["Client One Ltd", "Client One Ltd", "Client Two Ltd", defaultClient.name, defaultClient.name]);
  // A manual change on Generate is remembered: WC3 moved to Client One.
  const s2 = await inv.parseSales("p.csv", b64("Date,Amount,Wallet Address\n06-12-2026,5,WC3\n"), { ...fill, combine: false, clientId: defaultClient.id });
  await inv.generateFrom({ senderId: main.id, clientId: defaultClient.id, rows: s2.rows.map(x => ({ ...x, clientId: one.id })) });
  const s3 = await inv.parseSales("p.csv", b64("Date,Amount,Wallet Address\n07-12-2026,5,WC3\n"), { ...fill, combine: false, clientId: defaultClient.id });
  assert.equal(s3.rows[0].clientId, one.id);

  // The Bill To sample has the Wallet Address column and reads back without notes.
  const sample = rowsToParties(await readTable("c.xlsx", await sampleClientsXlsx()));
  assert.deepEqual(sample.warnings, []);
  assert.deepEqual(sample.rows.map(x => x.wallets.length), [1, 2]);
});

test("sales invoice numbers: shortcut prefix + non-sequential numbers that never repeat", async () => {
  // The rule itself: start 100–499, then jumps of 8–60, always forward.
  for (const p of ["WBGP", "FNPR", "SFHK", "7SP"]) {
    let last: number | null = null;
    for (let i = 0; i < 300; i++) {
      const n = spreadNumber(p, last);
      if (last === null) assert.ok(n >= 100 && n <= 499, `${p} start ${n}`);
      else assert.ok(n - last >= 8 && n - last <= 60, `${p} jump ${last}→${n}`);
      last = n;
    }
  }
  // Not one fixed gap: the jumps vary.
  const gaps = new Set<number>();
  let last = spreadNumber("WBGP", null);
  for (let i = 0; i < 20; i++) { const n = spreadNumber("WBGP", last); gaps.add(n - last); last = n; }
  assert.ok(gaps.size >= 8, [...gaps].join(","));
  // Purchase (TO) numbering still goes up by one.
  assert.deepEqual(numberRows([1, 1], () => "VEND", { VEND: 5 }, ""), ["VEND-005", "VEND-006"]);

  // Through the service: each upload continues after the highest number ever used — also after deleting history.
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  await inv.importParties("client", "c.csv", b64("Company Name,Address,Shortcut\nWeb Group,1 Lane,WBGP\n"));
  const wbgp = (await inv.setup()).parties.client.find(p => p.prefix === "WBGP")!;
  const sender = setup.parties.sender[0].id;
  const all: number[] = [];
  for (let round = 0; round < 3; round++) {
    const s = await inv.parseSales("s.csv", b64("Date,Amount\n01-12-2026,10\n02-12-2026,20\n03-12-2026,30\n"), { ...fill, combine: false, clientId: wbgp.id });
    const nums = s.rows.map(r => Number(/^SFHK-(\d+)$/u.exec(r.number)![1]));
    assert.ok(nums.every((n, i) => i === 0 || n > nums[i - 1] + 7), nums.join(","));
    if (all.length) assert.ok(nums[0] > all[all.length - 1], `${nums[0]} after ${all[all.length - 1]}`);
    all.push(...nums);
    const gen = await inv.generateFrom({ senderId: sender, clientId: wbgp.id, rows: pickRows(s.rows) });
    if (round === 1) for (const i of gen.invoices) await inv.deleteInvoice(i.id);
  }
  assert.equal(new Set(all).size, all.length);

  // A number typed by hand that was already used is refused, naming the next free one.
  const again = await inv.parseSales("s.csv", b64("Date,Amount\n04-12-2026,5\n"), { ...fill, combine: false, clientId: wbgp.id });
  const used = `SFHK-${all[0]}`;
  await assert.rejects(inv.generateFrom({ senderId: sender, clientId: wbgp.id, rows: pickRows(again.rows).map(r => ({ ...r, number: used })) }),
    new RegExp(`${used} was already issued — the next free number for STRING FINTECH HK LTD\\. is ${again.rows[0].number}`, "u"));
  // A deleted (round 2) number is refused too.
  await assert.rejects(inv.generateFrom({ senderId: sender, clientId: wbgp.id, rows: pickRows(again.rows).map(r => ({ ...r, number: `SFHK-${all[4]}` })) }), /already issued/u);
  // An unused number typed by hand is accepted.
  const free = `SFHK-${all[all.length - 1] + 1000}`;
  const ok = await inv.generateFrom({ senderId: sender, clientId: wbgp.id, rows: pickRows(again.rows).map(r => ({ ...r, number: free })) });
  assert.equal(ok.invoices[0].number, free);
});

test("Bill To wallets: user's flow — overwrite old links, same company on two rows, headers in other words, case/space in wallets", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const sf = setup.parties.sender.find(p => /STRING FINTECH/u.test(p.name))!;
  const defaultClient = setup.parties.client[0];
  const W1 = "TQ5NfrGxyuY1fJ4bKs3tLWxhn5ow4ZWYm1", W2 = "0x52908400098527886E0F7030069857D2E4169EE7", W3 = "TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7";

  // Before: invoices generated with the default Bill To remember W1 → that default client.
  const before = await inv.parseSales("p.csv", b64(`Date,Amount,Address\n01-11-2026,5,${W1}\n`), { ...fill, combine: false, clientId: defaultClient.id });
  await inv.generateFrom({ senderId: sf.id, clientId: defaultClient.id, rows: pickRows(before.rows) });

  // Bill To Excel: wallet column called "USDT Wallet (TRC20)", FINPR Agency on two rows (London, Hong Kong).
  const xlsx = await writeXlsx("Clients", [
    ["company", "Location", "shortcut", "USDT Wallet (TRC20)"],
    ["FINPR Agency", "London", "FNPR", W1],
    ["FINPR Agency", "Hong Kong", "", ` ${W2.toLowerCase()} `],
    ["WebGrow Partners", "Dubai", "WBGP", W3],
  ], [20, 20, 10, 50]);
  const r = await inv.importParties("client", "bill-to.xlsx", xlsx.toString("base64"));
  assert.equal(r.walletLinks, 3, r.warnings.join("|"));
  assert.ok(r.warnings.some(w => /FINPR Agency is on 2 rows — saved once \(address from its first row\); the wallets of all 2 rows are linked to it/u.test(w)), r.warnings.join("|"));
  const clients = (await inv.setup()).parties.client;
  const finpr = clients.filter(p => p.name === "FINPR Agency");
  assert.equal(finpr.length, 1);
  assert.equal(finpr[0].address, "London");
  const web = clients.find(p => p.name === "WebGrow Partners")!;

  // Payments with FROM = STRING FINTECH: W1 now goes to FINPR (old link overwritten), W2 matches whatever its letter case.
  const pay = await inv.parseSales("p.xlsx", (await writeXlsx("P", [
    ["Time", "Coin", "Amount", "Total", "Address", "Status"],
    ["26-12-01 10:00:00", "USDT", "100", "99", W1, "Completed"],
    ["26-12-02 10:00:00", "USDT", "200", "199", W2, "Completed"],
    ["26-12-03 10:00:00", "USDT", "300", "299", W3, "Completed"],
    ["26-12-04 10:00:00", "USDT", "400", "399", "TUnknownWallet000000000000000000000", "Completed"],
  ], [20, 8, 8, 8, 50, 10], [2, 3])).toString("base64"), { ...fill, firstNumber: "", combine: false, clientId: defaultClient.id });
  assert.deepEqual(pay.rows.map(x => x.clientId), [finpr[0].id, finpr[0].id, web.id, null]);
  assert.ok(pay.rows.every(x => /^SFHK-\d{3,}$/u.test(x.number)), pay.rows.map(x => x.number).join(","));

  // Generated invoices: Our Company STRING FINTECH, Bill To the linked clients.
  const gen = await inv.generateFrom({ senderId: sf.id, clientId: defaultClient.id, rows: pickRows(pay.rows) });
  assert.deepEqual(gen.invoices.map(i => i.billTo), ["FINPR Agency", "FINPR Agency", "WebGrow Partners", defaultClient.name]);

  // A Bill To file without any wallet column says so; a lone "Address" column holding wallets is read as wallets.
  const none = await inv.importParties("client", "c.csv", b64("Company Name,Shortcut\nNo Wallet Co,NWC\n"));
  assert.ok(none.warnings.some(w => /No Wallet Address column found — no wallets linked/u.test(w)), none.warnings.join("|"));
  const lone = await inv.importParties("client", "c.csv", b64(`company,address,shortcut\nLone Co,${W3.replace("U7", "U8")},LONE\n`));
  assert.equal(lone.walletLinks, 1, lone.warnings.join("|"));
  assert.ok(lone.warnings.some(w => /"address" column holds wallets — read as Wallet Address/u.test(w)));
  // …while a lone "Address" column of street addresses stays the company address.
  const street = await inv.importParties("client", "c.csv", b64("company,address\nStreet Co,12 Main Street London\n"));
  assert.equal((await inv.setup()).parties.client.find(p => p.name === "Street Co")!.address, "12 Main Street London");
  assert.equal(street.walletLinks, 0);
});

test("same list uploaded under Our Company and Bill To: Bill To fills in, a company never invoices itself", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const sf = setup.parties.sender.find(p => /STRING FINTECH/u.test(p.name))!;
  const W1 = "AMPyYGq5rcEFKBLti1SxkKQXT31h9j4xCDkrjs3ZWiGg", W2 = "7bWqf1Xg4e94fgiD9iq175BnrFyY1EXpWJBwM8DCoUMu", W3 = "H75e2se8Ce92ctTfvLCuxvob71FH1pV8H6bfk5koDJXj";
  // The user's header row: wallet address | company | Company address | shortcut | service | model.
  const list = await writeXlsx("Companies", [
    ["wallet address", "company", "Company address", "shortcut", "service", "model"],
    [W1, "Webby Group", "Puchong, Selangor 47100, Malaysia", "WBGP", "Crypto advertising", "mpdel1"],
    [W2, "Chainwire", "London, UK", "CHNW", "Press release", "mpdel2"],
    [W3, "FINPR Agency", "27 Old Gloucester St, London", "FNPR", "PR", "mpdel3"],
  ], [50, 20, 40, 10, 20, 10]);
  const asSender = await inv.importParties("sender", "26-27 idlemine company addresses.xlsx", list.toString("base64"));
  assert.equal(asSender.walletLinks, 3);
  const asClient = await inv.importParties("client", "26-27 idlemine company addresses.xlsx", list.toString("base64"));
  assert.equal(asClient.walletLinks, 3);
  assert.ok(asClient.warnings.some(w => /Document Model is read only for Our Company lists/u.test(w)));
  const clients = (await inv.setup()).parties.client;
  const id = (n: string) => clients.find(c => c.name === n)!.id;
  assert.equal(clients.find(c => c.name === "Webby Group")!.address, "Puchong, Selangor 47100, Malaysia");

  const pay = await writeXlsx("P", [
    ["Time", "Coin", "Network", "Amount", "Fee", "Avg Price ", "T Fee", "Total ", "Address", "TXID", "Status"],
    ["26-04-23 10:00:00", "USDT", "SOL", "53000", "1", "1", "1", "52999", W1, "t1", "Completed"],
    ["26-04-23 11:00:00", "USDT", "SOL", "52000", "1", "1", "1", "51999", W2, "t2", "Completed"],
    ["26-04-24 11:00:00", "USDT", "SOL", "1000", "1", "1", "1", "999", W3, "t3", "Completed"],
    ["Total ", "", "", "106000", "", "", "", "105997", "", "", ""],
  ], [20, 8, 8, 10, 6, 10, 6, 10, 50, 6, 10], [3, 4, 5, 6, 7]);
  const s = await inv.parseSales("testamount2.xlsx", pay.toString("base64"), { ...fill, firstNumber: "", combine: true, clientId: setup.parties.client[0].id });
  assert.deepEqual(s.rows.map(r => r.clientId), [id("Webby Group"), id("Chainwire"), id("FINPR Agency")]);
  assert.deepEqual(s.rows.map(r => r.senderId), [null, null, null]);
  assert.ok(s.warnings.some(w => /3 rows: the wallet is linked to the same company under Our Company and Bill To/u.test(w)), s.warnings.join("|"));
  assert.match(s.rows[0].number, /^SFHK-\d{3}$/u);

  const gen = await inv.generateFrom({ senderId: sf.id, clientId: setup.parties.client[0].id, rows: pickRows(s.rows) });
  assert.deepEqual(gen.invoices.map(i => [i.billTo]), [["Webby Group"], ["Chainwire"], ["FINPR Agency"]]);
});

test("blank lines 2+ take the saved Descriptions list in turn; filled ones are kept", async () => {
  // Helpers used by the page (also when a Descriptions file is uploaded after the payments).
  const next = descriptionRotor(["Banner Ads", " ", "PR Article", "Social Posts"]);
  const lines = [{ description: "Line one" }, { description: "" }, { description: "Mine", from: "wallet" as const }, { description: " " }, {}, {}];
  assert.deepEqual(fillBlankLines(lines, next).map(l => [l.description, l.from]), [
    ["Line one", undefined], ["Banner Ads", "list"], ["Mine", "wallet"], ["PR Article", "list"], ["Social Posts", "list"], ["Banner Ads", "list"],
  ]);
  assert.deepEqual(fillBlankLines([{ description: "a" }, { description: "" }], descriptionRotor([])), [{ description: "a" }, { description: "" }]);

  // Server: without a saved list the lines stay blank (as before); with one, every blank line gets one of its texts.
  const inv = new InvoiceService(oneClientStore());
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,10,WA\n01-12-2026,20,WA\n01-12-2026,30,WA\n02-12-2026,5,WB\n02-12-2026,6,WB\n";
  const before = await inv.parseSales("p.csv", b64(sheet), { ...fill, combine: true });
  assert.deepEqual(before.rows.flatMap(r => (r.lines ?? []).slice(1).map(l => l.description)), ["", "", ""]);
  await inv.importDescriptions("d.csv", b64("Description\nBanner Ads\nPR Article\n"));
  const after = await inv.parseSales("p.csv", b64(sheet), { ...fill, combine: true });
  assert.deepEqual(after.rows.flatMap(r => (r.lines ?? []).slice(1).map(l => [l.description, l.from])),
    [["PR Article", "list"], ["Banner Ads", "list"], ["Banner Ads", "list"]]);
  // Line 1 takes the list too (one turn shared with lines 2+, in table order); nothing invented.
  assert.deepEqual(after.rows.map(r => [r.description, r.descFrom]), [["Banner Ads", "list"], ["PR Article", "list"]]);
  const listed = new Set(["Banner Ads", "PR Article"]);
  assert.ok(after.rows.every(r => (r.lines ?? []).slice(1).every(l => listed.has(l.description))));
  // A remembered wallet description still wins over the list.
  const s = await inv.parseSales("p.csv", b64("Date,Amount,Wallet Address,Description\n03-12-2026,1,WC,\n03-12-2026,2,WC,Video Ads\n"), { ...fill, combine: true });
  assert.deepEqual(s.rows[0].lines!.slice(1).map(l => [l.description, l.from]), [["Video Ads", "file"]]);
});

test("line 1 of single-line invoices: the saved list in turn, Advertising Services only when the list is empty; hand picks remembered", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const req = { senderId: setup.parties.sender[0].id, clientId: setup.parties.client[0].id };
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,10,WA\n02-12-2026,20,WA\n03-12-2026,30,WB\n04-12-2026,40,WA\n05-12-2026,50,WC\n";
  const opts = { ...fill, firstNumber: "", description: "Advertising Services", combine: true };
  // Empty list: Advertising Services, marked default.
  const empty = await inv.parseSales("p.csv", b64(sheet), opts);
  assert.deepEqual(empty.rows.map(r => [r.description, r.descFrom]), Array(5).fill(["Advertising Services", "default"]));
  // With a list: each invoice takes the next one, starting over after the last.
  await inv.importDescriptions("d.csv", b64("Description\nBanner Ads\nPR Article\nSocial Media Posts\n"));
  const s = await inv.parseSales("p.csv", b64(sheet), opts);
  assert.deepEqual(s.rows.map(r => r.description), ["Banner Ads", "PR Article", "Social Media Posts", "Banner Ads", "PR Article"]);
  assert.ok(s.rows.every(r => r.descFrom === "list"));
  // A file Description still wins.
  const f = await inv.parseSales("p.csv", b64("Date,Amount,Wallet Address,Description\n01-12-2026,10,WA,Video Ads\n02-12-2026,20,WA,\n"), opts);
  assert.deepEqual(f.rows.map(r => [r.description, r.descFrom]), [["Video Ads", "file"], ["Banner Ads", "list"]]);

  // Generate: list texts are not remembered per wallet (its invoices keep varying) …
  await inv.generateFrom({ ...req, rows: pickRows(s.rows) });
  const again = await inv.parseSales("p.csv", b64(sheet.replace(/-12-2026/gu, "-01-2027")), opts);
  assert.ok(again.rows.every(r => r.descFrom === "list"));
  // … but a line 1 changed by hand is: WB's next invoice gets it.
  const edited = again.rows.map(r => (r.description === again.rows[2].description ? r : r));
  edited[2] = { ...edited[2], description: "Influencer Campaign", descEdited: true };
  await inv.generateFrom({ ...req, rows: pickRows(edited) });
  const later = await inv.parseSales("p.csv", b64("Date,Amount,Wallet Address\n01-02-2027,5,WB\n02-02-2027,6,WA\n"), opts);
  assert.deepEqual(later.rows.map(r => [r.description, r.descFrom]), [["Influencer Campaign", "wallet"], ["Banner Ads", "list"]]);
});

test("line 1 rotation ignores the page's own first-row text sent with the upload", async () => {
  const inv = new InvoiceService(oneClientStore());
  await inv.importDescriptions("d.csv", b64("Description\nBanner Ads\nPR Article\n"));
  // The page sends its first row's current description (here a list text) as fill.description.
  const s = await inv.parseSales("p.csv", b64("Date,Amount,Wallet Address\n01-12-2026,1,WA\n02-12-2026,2,WA\n03-12-2026,3,WA\n"),
    { ...fill, firstNumber: "", description: "Banner Ads", combine: true });
  assert.deepEqual(s.rows.map(r => r.description), ["Banner Ads", "PR Article", "Banner Ads"]);
});

test("SALES invoice numbers use the Our Company (FROM) shortcut; STRING FINTECH HK LTD. gets SFHK", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const sf = setup.parties.sender.find(p => /STRING FINTECH/u.test(p.name))!;
  assert.equal(sf.prefix, "SFHK");
  // The Bill To copy of STRING FINTECH is not touched.
  assert.ok(setup.parties.client.filter(p => /STRING FINTECH/u.test(p.name)).every(p => p.prefix !== "SFHK"));
  await inv.importParties("sender", "s.csv", b64("Company Name,Address,Shortcut\nWebby Group,1 Lane,WBGP\n"));
  await inv.importParties("client", "c.csv", b64("Company Name,Address,Shortcut,Wallet Address\nChainwire,London,CHNW,WCH\nLuna PR,KL,LNPR,WLU\n"));
  const webby = (await inv.setup()).parties.sender.find(p => p.prefix === "WBGP")!;
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,1,WCH\n02-12-2026,2,WLU\n03-12-2026,3,WNEW\n";
  // FROM = STRING FINTECH: every number SFHK-…, whatever the Bill To.
  const a = await inv.parseSales("p.csv", b64(sheet), { ...fill, firstNumber: "", combine: true, senderId: sf.id });
  const s1 = spreadNumber("SFHK", null), s2 = spreadNumber("SFHK", s1), s3 = spreadNumber("SFHK", s2);
  assert.deepEqual(a.rows.map(r => r.number), [`SFHK-${s1}`, `SFHK-${s2}`, `SFHK-${s3}`]);
  // FROM = Webby Group: WBGP-….
  const b = await inv.parseSales("p.csv", b64(sheet), { ...fill, firstNumber: "", combine: true, senderId: webby.id });
  assert.ok(b.rows.every(r => /^WBGP-\d{3}$/u.test(r.number)), b.rows.map(r => r.number).join(","));
  // Generated with STRING FINTECH: the SFHK sequence continues next time; the check names the Our Company.
  await inv.generateFrom({ senderId: sf.id, clientId: setup.parties.client[0].id, rows: pickRows(a.rows) });
  const c = await inv.parseSales("p.csv", b64(sheet), { ...fill, firstNumber: "", combine: true, senderId: sf.id });
  assert.equal(c.rows[0].number, `SFHK-${spreadNumber("SFHK", s3)}`);
  await assert.rejects(inv.generateFrom({ senderId: sf.id, clientId: setup.parties.client[0].id, rows: pickRows(c.rows).map((r, k) => (k ? r : { ...r, number: `SFHK-${s1}` })) }),
    new RegExp(`SFHK-${s1} was already issued — the next free number for STRING FINTECH HK LTD\\. is ${c.rows[0].number}`, "u"));
});

test("SFHK is given to STRING FINTECH HK LTD. once, unless another Our Company already has it", async () => {
  // An existing install: STRING FINTECH without a shortcut.
  const store = new MemoryStore();
  const own = await store.saveInvoiceParty({ kind: "sender", name: "STRING FINTECH HK LTD.", address: "HK", contact: "", logo: null });
  assert.equal((await new InvoiceService(store).setup()).parties.sender.find(p => p.id === own.id)!.prefix, "SFHK");
  // A shortcut changed later stays.
  await store.saveInvoiceParty({ ...own, prefix: "STR" });
  assert.equal((await new InvoiceService(store).setup()).parties.sender.find(p => p.id === own.id)!.prefix, "STR");
  // SFHK already used by another Our Company: not taken.
  const other = new MemoryStore();
  await other.saveInvoiceParty({ kind: "sender", name: "Some Co", address: "", contact: "", logo: null, prefix: "SFHK" });
  const own2 = await other.saveInvoiceParty({ kind: "sender", name: "STRING FINTECH HK LTD.", address: "HK", contact: "", logo: null });
  assert.equal((await new InvoiceService(other).setup()).parties.sender.find(p => p.id === own2.id)!.prefix, "");
});

test("× / Clear under Our Company or Bill To deletes the removed companies' wallet links", async () => {
  const store = new MemoryStore();
  const inv = new InvoiceService(store);
  const sf = (await inv.setup()).parties.sender.find(p => /STRING FINTECH/u.test(p.name))!;
  const list = "Company Name,Address,Wallet Address\nWebby Group,1 Lane,WA\nChainwire,London,WB\nSTRING FINTECH HK LTD.,HK,WS\n";
  const sheet = "Date,Amount,Wallet Address\n01-12-2026,1,WA\n02-12-2026,2,WB\n";
  const issuers = async () => {
    const st = await inv.setup();
    const r = await inv.parseSales("p.csv", b64(sheet), { ...fill, firstNumber: "", combine: true, senderId: sf.id });
    const name = (id: number | null | undefined, ps: { id: number; name: string }[]) => (id == null ? "-" : ps.find(p => p.id === id)?.name ?? "deleted");
    return r.rows.map(x => `${name(x.senderId, st.parties.sender)} → ${name(x.clientId, st.parties.client)}`);
  };
  // 1. The list under Our Company: its wallets fill FROM.
  const ours = await inv.importParties("sender", "companies.csv", b64(list));
  assert.deepEqual(await issuers(), ["Webby Group → -", "Chainwire → -"]);
  // 2. × on it: the companies and their 2 wallet links go; STRING FINTECH HK LTD. (also on the list) stays, with its wallet.
  const r = await inv.removeParties("sender", ours.ids);
  assert.deepEqual(r, { removed: 2, kept: 1, unlinked: 2 });
  assert.deepEqual((await inv.setup()).parties.sender.map(p => p.name), ["STRING FINTECH HK LTD."]);
  assert.deepEqual((await store.listWalletLinks("co-sales")).map(l => `${l.wallet}:${l.partyName}`), ["WS:STRING FINTECH HK LTD."]);
  // 3. The same list under Bill To: FROM stays the page's STRING FINTECH, TO comes from the wallets.
  const theirs = await inv.importParties("client", "companies.csv", b64(list));
  assert.deepEqual(await issuers(), ["- → Webby Group", "- → Chainwire"]);
  // Uploading it again under Our Company with the old links gone: only the new upload links them.
  await store.saveWalletLink({ kind: "co-sales", wallet: "WA", partyId: 999, partyName: "Webby Group" });
  // 4. Clear clients…: every client but STRING FINTECH HK LTD. goes, with the client links.
  const clients = (await inv.setup()).parties.client;
  const c = await inv.removeParties("client", clients.filter(p => !/STRING FINTECH/u.test(p.name)).map(p => p.id));
  assert.deepEqual(c, { removed: 3, kept: 0, unlinked: 2 }); // Webby Group, Chainwire and the default 7searchppc
  assert.deepEqual((await store.listWalletLinks("client")).map(l => l.wallet), ["WS"]);
  // An old link to a deleted Webby Group is still ignored (no live Webby Group under Our Company).
  assert.deepEqual(await issuers(), ["- → -", "- → -"]);
  assert.ok(theirs.ids.length === 3);
});

test("deleting one Our Company profile deletes its wallet links; a kept profile of the same name keeps them", async () => {
  const store = new MemoryStore();
  const inv = new InvoiceService(store);
  await inv.importParties("sender", "a.csv", b64("Company Name,Wallet Address\nA Co,W1\nB Co,W2\n"));
  const a = (await inv.setup()).parties.sender.find(p => p.name === "A Co")!;
  await inv.deleteParty(a.id);
  assert.deepEqual((await store.listWalletLinks("co-sales")).map(l => l.partyName), ["B Co"]);
});

const OWN_SOL = "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d";
const OWN_TRX = "TPoEUuQ1hJ6f8Zr9k2YxW3vN5mA7bC4dEs";
const CLIENT_TRX = "TXcLientWa11etAddr3ssForTesting9ZQ";
const CLIENT_SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const CLIENT_EVM = "0x52908400098527886E0F7030069857D2E4169EE7";

test("receivingWallet: an Our Company's own wallet on the payment's network, else the payment's wallet", () => {
  assert.deepEqual([OWN_SOL, OWN_TRX, CLIENT_TRX, CLIENT_SOL, CLIENT_EVM, "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "WA"].map(addressNetwork),
    ["SOL", "TRX", "TRX", "SOL", "EVM", "BTC", null]);
  const w = (id: number, label: string, address: string, partyId: number | null) => ({ id, label, address, partyId });
  const sol = w(1, "SOL", OWN_SOL, 7), trx = w(2, "USDT TRC20", OWN_TRX, 7), other = w(3, "SOL", "Other111111111111111111111111111111", 8);
  const cTrx = w(10, "Wallet", CLIENT_TRX, null), cEvm = w(11, "Wallet", CLIENT_EVM, null), cNamed = w(12, "TRON", "client-wallet", null);
  const all = [sol, trx, other, cTrx, cEvm, cNamed];
  assert.equal(receivingWallet(all, 7, cTrx), trx);       // same network by address format
  assert.equal(receivingWallet(all, 7, cNamed), trx);     // same network by label
  assert.equal(receivingWallet(all, 7, cEvm), sol);       // no EVM wallet: the company's first
  assert.equal(receivingWallet(all, 7, sol), sol);        // the company's own wallet picked on the row
  assert.equal(receivingWallet(all, 7, other), sol);      // another company's wallet is not printed
  assert.equal(receivingWallet(all, 9, cTrx), cTrx);      // a company with no saved wallet: the payment's wallet
  assert.equal(receivingWallet(all, 7, null), sol);       // no row wallet: still the company's wallet
  assert.equal(receivingWallet(all, 9, null), null);      // no wallet anywhere: none
  assert.equal(receivingWallet(all, 7, cTrx, sol.id), sol);  // the wallet chosen in Payment wallets wins
  assert.equal(receivingWallet(all, 7, trx, sol.id), sol);
  assert.equal(receivingWallet(all, 7, cTrx, other.id), trx); // a choice for another company is ignored
  assert.equal(receivingWallet(all, 9, cTrx, other.id), cTrx);
  assert.equal(walletOptionLabel(trx, [{ id: 7, name: "STRING FINTECH HK LTD." }]), "STRING FINTECH HK LTD. — USDT TRC20 — TPoEUu…4dEs");
  assert.equal(walletOptionLabel(cNamed, []), "TRON — client-wallet");
});

test("service: STRING FINTECH invoices print its own receiving wallet; the file's wallet still picks Bill To", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const sf = setup.parties.sender[0];
  const client = setup.parties.client[0];
  // The default SOL wallet belongs to STRING FINTECH HK LTD.
  assert.equal(setup.wallets[0].address, OWN_SOL);
  assert.equal(setup.wallets[0].partyId, sf.id);
  const trx = await inv.saveWallet({ label: "USDT TRC20", address: OWN_TRX, partyId: sf.id });
  assert.equal(trx.partyId, sf.id);
  await assert.rejects(inv.saveWallet({ label: "X", address: "Y", partyId: 99999 }), InvoiceError);
  const outside = await inv.saveParty({ kind: "sender", name: "Outside Media LLC", address: "", contact: "" });

  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const csv = `Date,Amount,Wallet Address\n2026-12-01,100,${CLIENT_TRX}\n2026-12-02,50,${CLIENT_SOL}\n2026-12-03,25,${CLIENT_EVM}\n`;
  const sales = await inv.parseSales("s.csv", b64(csv), { ...fill, senderId: sf.id });
  assert.equal(sales.rows.length, 3);
  const saved = (await inv.setup()).wallets;
  // Wallets saved from the payments file belong to no company.
  assert.ok(sales.rows.every(r => saved.find(w => w.id === r.walletId)?.partyId === null));

  const gen = await inv.generateFrom({ senderId: sf.id, clientId: client.id, rows: pickRows(sales.rows) });
  const texts = await Promise.all(gen.invoices.map(async i => docText((await inv.file(i.id)).docx)));
  // The TRX wallet was just added in Payment wallets: it prints on every STRING FINTECH invoice.
  assert.deepEqual((await inv.setup()).primaryWallets, { [sf.id]: trx.id });
  assert.ok(texts[0].includes(OWN_TRX) && !texts[0].includes(CLIENT_TRX));
  assert.ok(texts[1].includes(OWN_TRX) && !texts[1].includes(CLIENT_SOL) && !texts[1].includes(OWN_SOL));
  assert.ok(texts[2].includes(OWN_TRX) && !texts[2].includes(CLIENT_EVM));

  // The client's own wallets were remembered for Bill To: the next file is matched to it.
  const again = await inv.parseSales("s.csv", b64(csv), { ...fill, firstNumber: "INV-0200", senderId: sf.id });
  assert.ok(again.rows.every(r => r.clientId === client.id));

  // An outside company (no saved wallet) invoicing STRING FINTECH keeps printing the payment's wallet.
  const ext = await inv.generateFrom({
    senderId: outside.id, clientId: client.id,
    rows: [{ number: "EXT-1", date: "2026-12-04", description: "Ads", amount: "10", walletId: sales.rows[0].walletId }],
  });
  const extText = await docText((await inv.file(ext.invoices[0].id)).docx);
  assert.ok(extText.includes(CLIENT_TRX) && !extText.includes(OWN_TRX));

  // Editing a wallet keeps its company unless one is given; null clears it.
  assert.equal((await inv.saveWallet({ id: trx.id, label: "TRC20", address: OWN_TRX })).partyId, sf.id);
  assert.equal((await inv.saveWallet({ id: trx.id, label: "TRC20", address: OWN_TRX, partyId: null })).partyId, null);
});

test("service: every Our Company's Excel wallet is its Payment wallet and prints on its invoices; removal keeps STRING FINTECH's", async () => {
  assert.deepEqual([OWN_SOL, OWN_TRX, CLIENT_EVM, "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "abc"].map(networkLabel), ["SOL", "TRX", "BSC/ETH", "BTC", "Wallet"]);
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const sf = setup.parties.sender[0];
  const client = setup.parties.client[0];
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const A_TRX = "TAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", A_EVM = "0x1111111111111111111111111111111111111111", B_SOL = "Bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const list = `Company Name,Company Address,Wallet Address\n` +
    `STRING FINTECH HK LTD.,"Flat/RM 606, HK",${OWN_TRX}\n` +
    `Alpha Media Ltd,1 Alpha Road,"${A_TRX}, ${A_EVM}"\n` +
    `Beta Ads Ltd,2 Beta Street,${B_SOL}\n`;
  const imp = await inv.importParties("sender", "companies.csv", b64(list));
  assert.equal(imp.ownedWallets, 4);
  const after = await inv.setup();
  const alpha = after.parties.sender.find(p => p.name === "Alpha Media Ltd")!;
  const beta = after.parties.sender.find(p => p.name === "Beta Ads Ltd")!;
  const owned = (id: number) => after.wallets.filter(w => w.partyId === id).map(w => [w.label, w.address]);
  assert.deepEqual(owned(alpha.id), [["TRX", A_TRX], ["BSC/ETH", A_EVM]]);
  assert.deepEqual(owned(beta.id), [["SOL", B_SOL]]);
  assert.deepEqual(owned(sf.id), [["SOL", OWN_SOL], ["TRX", OWN_TRX]]);

  // Payments (client wallets): TRX, EVM and SOL. Each company prints its own wallet on the same network, else its first.
  const csv = `Date,Amount,Wallet Address\n2026-12-01,100,${CLIENT_TRX}\n2026-12-02,50,${CLIENT_EVM}\n2026-12-03,25,${CLIENT_SOL}\n`;
  const sales = await inv.parseSales("s.csv", b64(csv), { ...fill, senderId: sf.id });
  const printed = async (sender: InvoiceParty, prefix: string, rows = sales.rows) => {
    const gen = await inv.generateFrom({ senderId: sender.id, clientId: client.id, rows: rows.map((r, i) => ({ ...r, number: `${prefix}-${i + 1}`, senderId: sender.id })) });
    return Promise.all(gen.invoices.map(async i => docText((await inv.file(i.id)).docx)));
  };
  const has = (texts: string[], wallets: string[]) => wallets.forEach((w, i) => assert.ok(texts[i].includes(w), `invoice ${i + 1} prints ${w}`));
  has(await printed(alpha, "A"), [A_TRX, A_EVM, A_TRX]);
  has(await printed(beta, "B"), [B_SOL, B_SOL, B_SOL]);
  has(await printed(sf, "S"), [OWN_TRX, OWN_SOL, OWN_SOL]);
  for (const t of await printed(beta, "B2")) assert.ok(![CLIENT_TRX, CLIENT_EVM, CLIENT_SOL].some(c => t.includes(c)));
  // A row with no wallet still prints the company's wallet.
  has(await printed(alpha, "A0", [{ ...sales.rows[0], walletId: null }]), [A_TRX]);
  // The payments file still fills Bill To.
  assert.ok((await inv.parseSales("s.csv", b64(csv), { ...fill, firstNumber: "INV-0300", senderId: sf.id })).rows.every(r => r.clientId === client.id));

  // × on the uploaded list: Alpha's and Beta's wallets go; STRING FINTECH HK LTD. and its wallets stay.
  const removed = await inv.removeParties("sender", imp.ids);
  assert.equal(removed.removed, 2);
  const left = await inv.setup();
  assert.ok(left.parties.sender.some(p => p.id === sf.id));
  assert.deepEqual(left.wallets.filter(w => w.partyId !== null).map(w => w.address), [OWN_SOL, OWN_TRX]);
  assert.ok(!left.wallets.some(w => [A_TRX, A_EVM, B_SOL].includes(w.address)));
});

test("service: a wallet added, edited or selected in Payment wallets prints on all the company's invoices, over the Excel wallets", async () => {
  const inv = new InvoiceService(oneClientStore());
  const setup = await inv.setup();
  const sf = setup.parties.sender[0];
  const client = setup.parties.client[0];
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const A_TRX = "TAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", A_SOL = "Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const list = `Company Name,Wallet Address\nSTRING FINTECH HK LTD.,${OWN_TRX}\nAlpha Media Ltd,"${A_TRX}\n${A_SOL}"\n`;
  await inv.importParties("sender", "companies.csv", b64(list));
  // An Excel upload chooses nothing: the payment's network decides.
  assert.deepEqual((await inv.setup()).primaryWallets, {});
  const alpha = (await inv.setup()).parties.sender.find(p => p.name === "Alpha Media Ltd")!;
  const sales = await inv.parseSales("s.csv", b64(`Date,Amount,Wallet Address\n2026-12-01,100,${CLIENT_TRX}\n2026-12-02,50,${CLIENT_SOL}\n`), { ...fill, senderId: sf.id });
  let n = 0;
  const printed = async (sender: InvoiceParty) => {
    const gen = await inv.generateFrom({ senderId: sender.id, clientId: client.id, rows: sales.rows.map(r => ({ ...r, number: `P-${++n}`, senderId: sender.id })) });
    return Promise.all(gen.invoices.map(async i => docText((await inv.file(i.id)).docx)));
  };
  const all = async (sender: InvoiceParty, wallet: string) => (await printed(sender)).forEach(t => assert.ok(t.includes(wallet), `prints ${wallet}`));
  const [t1, t2] = await printed(sf);
  assert.ok(t1.includes(OWN_TRX) && t2.includes(OWN_SOL));

  // Selected in Payment wallets: SOL prints on every STRING FINTECH invoice, the TRX payment too.
  const solId = (await inv.setup()).wallets.find(w => w.address === OWN_SOL)!.id;
  await inv.choosePrimaryWallet(solId);
  await all(sf, OWN_SOL);
  // Added by hand: the new wallet wins at once.
  const NEW_EVM = "0x2222222222222222222222222222222222222222";
  const added = await inv.saveWallet({ label: "BSC", address: NEW_EVM, partyId: sf.id });
  await all(sf, NEW_EVM);
  // Uploading the Excel again does not override the hand choice.
  await inv.importParties("sender", "companies.csv", b64(list));
  assert.equal((await inv.setup()).primaryWallets[sf.id], added.id);
  await all(sf, NEW_EVM);
  // Editing Alpha's SOL wallet makes it Alpha's; STRING FINTECH's choice stays.
  const aSol = (await inv.setup()).wallets.find(w => w.address === A_SOL)!;
  await inv.saveWallet({ id: aSol.id, label: "SOL (main)", address: A_SOL });
  await all(alpha, A_SOL);
  assert.deepEqual((await inv.setup()).primaryWallets, { [sf.id]: added.id, [alpha.id]: aSol.id });
  // A client's wallet cannot be chosen.
  await assert.rejects(inv.choosePrimaryWallet(sales.rows[0].walletId!), /Assign this wallet to an Our Company/u);
  // The chosen wallet removed: back to the network rule.
  await inv.deleteWallet(added.id);
  const [r1, r2] = await printed(sf);
  assert.ok(r1.includes(OWN_TRX) && r2.includes(OWN_SOL));
});
