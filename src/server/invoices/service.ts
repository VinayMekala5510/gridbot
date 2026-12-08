// Invoices: saved profiles and wallets, generating FROM invoices and TO daily records, history and downloads.
import { randomBytes } from "node:crypto";
import Decimal from "decimal.js";
import JSZip from "jszip";
import { isIsoDate } from "../../shared/invoices";
import type { DayRecord, FromRow, InvoiceHistoryRow, InvoiceParty, InvoicePartyKind, InvoiceSetup } from "../../shared/invoices";
import type { Store } from "../store/types";
import { dayRecordDocx, fromInvoiceDocx, readLogo } from "./docx";
import {
  dayTotal, dayWallets, groupByDate, readTable, readUpload, rowsToParties, rowsToSales, samplePartiesXlsx, sampleSalesXlsx, sampleXlsx,
  SheetError,
} from "./sheet";
import type { SalesFill } from "./sheet";

export class InvoiceError extends Error {}

/** Profiles created the first time the Invoices page is used (all editable). */
const DEFAULT_PARTIES: { kind: InvoicePartyKind; name: string; address: string; contact: string }[] = [
  { kind: "sender", name: "STRING FINTECH HK LTD.", address: "Flat/RM 606 6/F Hollywood Centre, 77-91 Queen's Road West, Sheung Wan, HK", contact: "info@stringfintech.com" },
  { kind: "client", name: "7searchppc", address: "29079 Whitegate Highland, CA 92346", contact: "" },
];
const DEFAULT_WALLET = { label: "SOL", address: "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d" };

const MAX_ROWS = 500;
const MAX_LOGO_BYTES = 1_000_000;

/** File-name-safe text. */
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 60) || "invoice";

const positive = (label: string, v: string) => {
  const s = String(v ?? "").replace(/,/gu, "").trim();
  if (!/^\d+(\.\d+)?$/u.test(s) || new Decimal(s).lte(0)) throw new InvoiceError(`${label} must be a positive number`);
  return new Decimal(s).toFixed();
};

export class InvoiceService {
  private seeded = false;

  constructor(private readonly store: Store) {}

  /** Creates the default profiles and wallet once (when none exist yet). */
  async init(): Promise<void> {
    if (this.seeded) return;
    for (const kind of ["sender", "client"] as const) {
      if ((await this.store.listInvoiceParties(kind)).length) continue;
      for (const p of DEFAULT_PARTIES.filter(d => d.kind === kind)) await this.store.saveInvoiceParty({ ...p, logo: null });
    }
    if (!(await this.store.listInvoiceWallets()).length) await this.store.saveInvoiceWallet(DEFAULT_WALLET);
    this.seeded = true;
  }

  async setup(): Promise<InvoiceSetup> {
    await this.init();
    return {
      parties: {
        sender: await this.store.listInvoiceParties("sender"),
        client: await this.store.listInvoiceParties("client"),
        vendor: await this.store.listInvoiceParties("vendor"),
        company: await this.store.listInvoiceParties("company"),
      },
      wallets: await this.store.listInvoiceWallets(),
    };
  }

  async saveParty(p: { id?: number; kind: InvoicePartyKind; name: string; address: string; contact: string; logo?: string | null }): Promise<InvoiceParty> {
    const name = p.name.trim();
    if (!name) throw new InvoiceError("Company name is required");
    if (p.logo) {
      if (!readLogo(p.logo)) throw new InvoiceError("The logo must be a PNG or JPEG image");
      if (p.logo.length > MAX_LOGO_BYTES * 1.4) throw new InvoiceError("The logo is too large (1 MB at most)");
    }
    if (p.id) {
      const old = await this.store.getInvoiceParty(p.id);
      if (!old || old.kind !== p.kind) throw new InvoiceError("Profile not found");
    }
    return this.store.saveInvoiceParty({ ...p, name, address: p.address.trim(), contact: p.contact.trim() });
  }

  async deleteParty(id: number): Promise<void> {
    const p = await this.store.getInvoiceParty(id);
    if (!p) throw new InvoiceError("Profile not found");
    if (p.kind !== "vendor" && (await this.store.listInvoiceParties(p.kind)).length <= 1) throw new InvoiceError("Keep at least one profile here — edit it instead");
    await this.store.deleteInvoiceParty(id);
  }

  async saveWallet(w: { id?: number; label: string; address: string }) {
    const label = w.label.trim(), address = w.address.trim();
    if (!label || !address) throw new InvoiceError("Wallet label and address are required");
    if (w.id && !(await this.store.listInvoiceWallets()).some(x => x.id === w.id)) throw new InvoiceError("Wallet not found");
    return this.store.saveInvoiceWallet({ id: w.id, label, address });
  }

  async deleteWallet(id: number): Promise<void> {
    await this.store.deleteInvoiceWallet(id);
  }

  /**
   * VENDOR upload → one voucher per vendor per date (amounts summed), numbered from `firstNumber`.
   * Vendor names are matched to saved vendors (ignoring case); a name not saved yet is added as a new
   * vendor (name only). A blank vendor cell leaves `vendorId` null = the default vendor on the page.
   */
  async parseUpload(fileName: string, base64: string, firstNumber: string, description: string) {
    const data = Buffer.from(base64, "base64");
    if (!data.length) throw new InvoiceError("The file is empty");
    const { rows, warnings } = await this.sheet(() => readUpload(fileName, data));
    const groups = groupByDate(rows, firstNumber.trim(), description.trim() || "Advertising Services");
    const vendors = await this.store.listInvoiceParties("vendor");
    const added: string[] = [];
    const days: (DayRecord & { vendorName: string; total: string; wallets: string[] })[] = [];
    for (const g of groups) {
      let vendorId: number | null = null;
      if (g.vendor) {
        let v = vendors.find(x => x.name.trim().toLowerCase() === g.vendor.toLowerCase());
        if (!v) {
          v = await this.store.saveInvoiceParty({ kind: "vendor", name: g.vendor, address: "", contact: "", logo: null });
          vendors.push(v);
          added.push(v.name);
        }
        vendorId = v.id;
      }
      days.push({
        number: g.number, date: g.date, description: g.description, vendorId, payments: g.payments,
        vendorName: vendors.find(v => v.id === vendorId)?.name ?? "", total: dayTotal(g), wallets: dayWallets(g),
      });
    }
    if (added.length) {
      warnings.unshift(`Added ${added.length} new vendor${added.length === 1 ? "" : "s"} without an address: ${added.slice(0, 5).join(", ")}${added.length > 5 ? ", …" : ""} — add their details with Edit or Bulk import.`);
    }
    return { days, rows: rows.length, warnings };
  }

  sample(kind: "vendor" | "sales" | "parties" = "vendor"): Promise<Buffer> {
    return kind === "sales" ? sampleSalesXlsx() : kind === "parties" ? samplePartiesXlsx() : sampleXlsx();
  }

  /**
   * SALES upload → rows for the invoice table. Bill To names are matched to saved clients (ignoring case);
   * a name not saved yet is added as a new client (name only — fill in the address later or bulk import).
   * Wallets are matched by address, or by label when exactly one wallet has it; a new address is saved too.
   */
  async parseSales(fileName: string, base64: string, fill: SalesFill) {
    const data = Buffer.from(base64, "base64");
    if (!data.length) throw new InvoiceError("The file is empty");
    const { rows, warnings } = await this.sheet(async () => rowsToSales(await readTable(fileName, data), fill, fill.combine ?? false));
    const clients = await this.store.listInvoiceParties("client");
    const wallets = await this.store.listInvoiceWallets();
    const addedClients: string[] = [];
    let addedWallets = 0;
    const out: FromRow[] = [];
    for (const r of rows) {
      let clientId: number | null = null;
      if (r.client) {
        let c = clients.find(x => x.name.trim().toLowerCase() === r.client.toLowerCase());
        if (!c) {
          c = await this.store.saveInvoiceParty({ kind: "client", name: r.client.slice(0, 200), address: "", contact: "", logo: null });
          clients.push(c);
          addedClients.push(c.name);
        }
        clientId = c.id;
      }
      let walletId: number | null = null;
      if (r.wallet) {
        const byLabel = wallets.filter(w => w.label.toLowerCase() === r.wallet.toLowerCase());
        let w = wallets.find(x => x.address === r.wallet) ?? (byLabel.length === 1 ? byLabel[0] : undefined);
        if (!w) {
          w = await this.store.saveInvoiceWallet({ label: "Wallet", address: r.wallet.slice(0, 200) });
          wallets.push(w);
          addedWallets++;
        }
        walletId = w.id;
      }
      out.push({ number: r.number, date: r.date, description: r.description, amount: r.amount, walletId, clientId });
    }
    if (addedClients.length) {
      warnings.unshift(`Added ${addedClients.length} new Bill To client${addedClients.length === 1 ? "" : "s"} without an address: ${addedClients.slice(0, 5).join(", ")}${addedClients.length > 5 ? ", …" : ""} — add their details with Edit or Bulk import.`);
    }
    if (addedWallets) warnings.unshift(`Saved ${addedWallets} new payment wallet${addedWallets === 1 ? "" : "s"} from the sheet.`);
    return { rows: out, warnings };
  }

  /**
   * Bulk import of companies / clients from a sheet or pasted table. A name already saved (ignoring case)
   * gets its address and contact updated (blank cells keep the saved value); other names are added.
   */
  async importParties(kind: InvoicePartyKind, fileName: string, base64: string) {
    const data = Buffer.from(base64, "base64");
    if (!data.length) throw new InvoiceError("Nothing to import");
    const { rows, warnings } = await this.sheet(async () => rowsToParties(await readTable(fileName, data)));
    const saved = await this.store.listInvoiceParties(kind);
    let added = 0, updated = 0, unchanged = 0;
    for (const r of rows) {
      const old = saved.find(p => p.name.trim().toLowerCase() === r.name.toLowerCase());
      if (old) {
        const address = r.address || old.address, contact = r.contact || old.contact;
        if (address === old.address && contact === old.contact) { unchanged++; continue; }
        const p = await this.store.saveInvoiceParty({ id: old.id, kind, name: old.name, address, contact });
        saved[saved.indexOf(old)] = p;
        updated++;
      } else {
        saved.push(await this.store.saveInvoiceParty({ kind, name: r.name, address: r.address, contact: r.contact, logo: null }));
        added++;
      }
    }
    return { added, updated, unchanged, warnings };
  }

  /** Runs a sheet reader, turning its errors into user-facing ones. */
  private async sheet<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof SheetError) throw new InvoiceError(err.message);
      throw err;
    }
  }

  /** FROM mode: one invoice per row. */
  async generateFrom(input: { senderId: number; clientId: number; rows: FromRow[] }): Promise<{ batchId: string; invoices: InvoiceHistoryRow[] }> {
    const sender = await this.party(input.senderId, "sender", "Our Company");
    const fallback = await this.party(input.clientId, "client", "Bill To");
    const clients = new Map((await this.store.listInvoiceParties("client")).map(c => [c.id, c]));
    const wallets = await this.store.listInvoiceWallets();
    const rows = this.checkRows(input.rows);
    const prepared = rows.map((r, i) => {
      const n = `Row ${i + 1}`;
      if (!r.description.trim()) throw new InvoiceError(`${n}: description is required`);
      const wallet = r.walletId ? wallets.find(w => w.id === r.walletId) : null;
      if (r.walletId && !wallet) throw new InvoiceError(`${n}: the selected payment wallet no longer exists`);
      const client = r.clientId ? clients.get(r.clientId) : fallback;
      if (!client) throw new InvoiceError(`${n}: the selected Bill To client no longer exists`);
      return { ...r, client, description: r.description.trim(), amount: positive(`${n}: amount`, r.amount), wallet: wallet ?? null };
    });
    const batchId = this.batchId();
    const out: InvoiceHistoryRow[] = [];
    for (const r of prepared) {
      const docx = await fromInvoiceDocx({ sender, client: r.client, number: r.number, date: r.date, description: r.description, amount: r.amount, wallet: r.wallet });
      out.push(await this.store.insertInvoice({
        mode: "from", batchId, number: r.number, date: r.date, issuer: sender.name, billTo: r.client.name,
        description: r.description, total: r.amount, fileName: `Invoice_${safe(r.number)}_${r.date}.docx`, docx,
      }));
    }
    return { batchId, invoices: out };
  }

  /** VENDOR: one payment voucher per record, issued by Our Company and Paid To the record's vendor. */
  async generateTo(input: { companyId: number; vendorId: number | null; title: string; currency: string; days: DayRecord[] }): Promise<{ batchId: string; invoices: InvoiceHistoryRow[] }> {
    const company = await this.party(input.companyId, "sender", "Our Company");
    const vendors = new Map((await this.store.listInvoiceParties("vendor")).map(v => [v.id, v]));
    const days = this.checkRows(input.days);
    const prepared = days.map((d, i) => {
      const n = `Voucher ${i + 1} (${d.date})`;
      const vendorId = d.vendorId ?? input.vendorId;
      const vendor = vendorId ? vendors.get(vendorId) : undefined;
      if (!vendor) throw new InvoiceError(`${n}: choose a vendor (Paid To)`);
      const payments = (d.payments ?? []).map((p, j) => ({ wallet: String(p.wallet ?? "").trim(), amount: positive(`${n}, payment ${j + 1}: amount`, p.amount) }));
      if (!payments.length) throw new InvoiceError(`${n}: has no payments`);
      return { ...d, vendor, description: d.description.trim(), payments };
    });
    const batchId = this.batchId();
    const out: InvoiceHistoryRow[] = [];
    const title = input.title.trim() || "Payment Voucher";
    for (const d of prepared) {
      const total = dayTotal(d);
      const docx = await dayRecordDocx({
        company, vendor: d.vendor, title, currency: input.currency.trim(),
        number: d.number, date: d.date, description: d.description, payments: d.payments, total, wallets: dayWallets(d),
      });
      out.push(await this.store.insertInvoice({
        mode: "to", batchId, number: d.number, date: d.date, issuer: company.name, billTo: d.vendor.name,
        description: d.description || title, total, fileName: `${safe(title)}_${safe(d.number)}_${safe(d.vendor.name)}_${d.date}.docx`, docx,
      }));
    }
    return { batchId, invoices: out };
  }

  history(limit = 300) {
    return this.store.listInvoices(limit);
  }

  async file(id: number) {
    const f = await this.store.getInvoiceFile(id);
    if (!f) throw new InvoiceError("Invoice not found");
    return f;
  }

  /** All documents of one generation run in a .zip (duplicate file names get a suffix). */
  async zip(batchId: string): Promise<{ fileName: string; data: Buffer }> {
    const files = await this.store.listInvoiceFiles(batchId);
    if (!files.length) throw new InvoiceError("Nothing to download for this batch");
    const zip = new JSZip();
    const used = new Set<string>();
    for (const f of files) {
      let name = f.fileName;
      for (let k = 2; used.has(name); k++) name = f.fileName.replace(/\.docx$/u, `_${k}.docx`);
      used.add(name);
      zip.file(name, f.docx);
    }
    return { fileName: `invoices_${batchId}.zip`, data: await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }) };
  }

  private async party(id: number, kind: InvoicePartyKind, label: string): Promise<InvoiceParty> {
    const p = await this.store.getInvoiceParty(id);
    if (!p || p.kind !== kind) throw new InvoiceError(`Choose a ${label} profile`);
    return p;
  }

  /** Shared checks: 1–500 rows, every row numbered and dated, no number used twice in one run. */
  private checkRows<T extends { number: string; date: string }>(rows: T[]): T[] {
    if (!rows.length) throw new InvoiceError("Add at least one row");
    if (rows.length > MAX_ROWS) throw new InvoiceError(`At most ${MAX_ROWS} rows at a time`);
    const seen = new Set<string>();
    return rows.map((r, i) => {
      const number = String(r.number ?? "").trim();
      if (!number) throw new InvoiceError(`Row ${i + 1}: enter a number`);
      if (!isIsoDate(r.date)) throw new InvoiceError(`Row ${i + 1}: date is not valid`);
      if (seen.has(number.toLowerCase())) throw new InvoiceError(`Number "${number}" is used twice — each row needs its own number`);
      seen.add(number.toLowerCase());
      return { ...r, number };
    });
  }

  private batchId(): string {
    return `${new Date().toISOString().slice(0, 10).replace(/-/gu, "")}-${randomBytes(4).toString("hex")}`;
  }
}
