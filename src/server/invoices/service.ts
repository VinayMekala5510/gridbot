// Invoices: saved profiles and wallets, generating FROM invoices and TO daily records, history and downloads.
import { randomBytes } from "node:crypto";
import Decimal from "decimal.js";
import JSZip from "jszip";
import { cleanPrefix, DEFAULT_DESCRIPTION, descriptionRotor, isDocLayout, isIsoDate, lineDescriptions, nextCounters, networkLabel, numberRows, prefixNumber, receivingWallet, spreadNumber, walletKey } from "../../shared/invoices";
import type { DayPayment, DocLayout, DayRecord, FromRow, LineSource, WalletDescription, InvoiceHistoryRow, InvoiceMode, InvoiceParty, InvoicePartyKind, InvoiceSetup, UploadedDescriptions, UploadedList, WalletLink } from "../../shared/invoices";
import type { Store } from "../store/types";
import { dayRecordDocx, fromInvoiceDocx, readLogo } from "./docx";
import type { FromInvoice } from "./docx";
import { classicInvoiceDocx } from "./classic";
import { checkLetterhead, LetterheadError, readLetterhead } from "./letterhead";
import {
  dayTotal, dayWallets, groupByDate, readTable, readUpload, rowsToDescriptions, rowsToParties, rowsToSales, sampleClientsXlsx, sampleCompaniesXlsx, samplePartiesXlsx, sampleSalesXlsx, sampleXlsx,
  SheetError,
} from "./sheet";
import type { SalesFill } from "./sheet";

export class InvoiceError extends Error {}

/** app_settings key holding the shortcut counters kept when history is deleted. */
const COUNTERS_SETTING = "invoice_counters";
/** app_settings key holding the description filled into lines 2+ on upload. */
const LINE_DEFAULT_SETTING = "invoice_line_default";

/** Highest next counter per shortcut from two lists. */
const mergeCounters = (a: Record<string, number>, b: Record<string, number>) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (typeof v === "number" && v > (out[k] ?? 0)) out[k] = v;
  return out;
};

/** Shortcut of a party id (null = the page's default party). */
const partyPrefix = (parties: InvoiceParty[], fallbackId: number | null) => (id: number | null) =>
  parties.find(p => p.id === (id ?? fallbackId))?.prefix ?? "";

/** Profiles created the first time the Invoices page is used (all editable). */
const DEFAULT_PARTIES: { kind: InvoicePartyKind; name: string; address: string; contact: string; prefix?: string }[] = [
  { kind: "sender", name: "STRING FINTECH HK LTD.", address: "Flat/RM 606 6/F Hollywood Centre, 77-91 Queen's Road West, Sheung Wan, HK", contact: "info@stringfintech.com", prefix: "SFHK" },
  { kind: "client", name: "7searchppc", address: "29079 Whitegate Highland, CA 92346", contact: "" },
];
/** STRING FINTECH HK LTD. is also added to Bill To once (the page selects it by default on both sides). */
const OWN_COMPANY = DEFAULT_PARTIES[0];
const OWN_CLIENT_SETTING = "invoice.ownCompanyBillTo";
/** STRING FINTECH HK LTD. is reset to the Classic design once (its original orange invoice with logo). */
const OWN_CLASSIC_SETTING = "invoice.ownCompanyClassic";
/** STRING FINTECH HK LTD. (Our Company) gets the SFHK shortcut once: its invoice numbers are SFHK-…. */
const OWN_PREFIX = "SFHK";
const OWN_PREFIX_SETTING = "invoice.ownCompanyPrefix";
/** Setting holding the last uploaded list of a kind. */
const listSetting = (kind: InvoicePartyKind) => `invoice.list.${kind}`;
const DESCRIPTIONS_FILE_SETTING = "invoice.list.descriptions";
const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/gu, "");
const DEFAULT_WALLET = { label: "SOL", address: "2wPsp7inpsyccpBu1i2tfvb5wUuMFYUC6VPtk22xQ97d" };
/** The default SOL wallet is STRING FINTECH HK LTD.'s receiving wallet: assigned to it once (a later change stays). */
const DEFAULT_WALLET_OWNER_SETTING = "invoice.defaultWalletOwner";
/** Our Company id → the wallet chosen for it in Payment wallets (added, edited or selected last): it prints first. */
const PRIMARY_WALLETS_SETTING = "invoice.primaryWallets";

const MAX_ROWS = 500;
const MAX_LOGO_BYTES = 1_000_000;

/** File-name-safe text. */
const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 60) || "invoice";

const positive = (label: string, v: string) => {
  const s = String(v ?? "").replace(/,/gu, "").trim();
  if (!/^\d+(\.\d+)?$/u.test(s) || new Decimal(s).lte(0)) throw new InvoiceError(`${label} must be a positive number`);
  return new Decimal(s).toFixed();
};

/** The Our Company remembered for the first of these wallets that has one (null = none). */
function issuer(links: Map<string, InvoiceParty>, wallets: (string | undefined)[]): number | null {
  for (const w of wallets) {
    const p = w?.trim() ? links.get(walletKey(w)) : undefined;
    if (p) return p.id;
  }
  return null;
}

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
    if (!(await this.store.getSetting(DEFAULT_WALLET_OWNER_SETTING))) {
      const own = (await this.store.listInvoiceParties("sender")).find(p => nameKey(p.name) === nameKey(OWN_COMPANY.name));
      const w = (await this.store.listInvoiceWallets()).find(x => x.address === DEFAULT_WALLET.address && x.partyId == null);
      if (own && w) await this.store.saveInvoiceWallet({ id: w.id, label: w.label, address: w.address, partyId: own.id });
      await this.store.setSetting(DEFAULT_WALLET_OWNER_SETTING, "1");
    }
    // Only once: if it is removed from Bill To later, it stays removed.
    if (!(await this.store.getSetting(OWN_CLIENT_SETTING))) {
      const clients = await this.store.listInvoiceParties("client");
      if (!clients.some(c => nameKey(c.name) === nameKey(OWN_COMPANY.name))) {
        const own = (await this.store.listInvoiceParties("sender")).find(p => nameKey(p.name) === nameKey(OWN_COMPANY.name));
        await this.store.saveInvoiceParty({ kind: "client", name: OWN_COMPANY.name, address: own?.address ?? OWN_COMPANY.address, contact: own?.contact ?? OWN_COMPANY.contact, logo: null });
      }
      await this.store.setSetting(OWN_CLIENT_SETTING, "1");
    }
    // Only once: STRING FINTECH HK LTD. goes back to Classic (logo kept); a model picked after that stays.
    if (!(await this.store.getSetting(OWN_CLASSIC_SETTING))) {
      for (const p of await this.store.listInvoiceParties("sender")) {
        if (nameKey(p.name) === nameKey(OWN_COMPANY.name) && p.layout !== "classic") {
          await this.store.saveInvoiceParty({ id: p.id, kind: "sender", name: p.name, address: p.address, contact: p.contact, prefix: p.prefix, layout: "classic" });
        }
      }
      await this.store.setSetting(OWN_CLASSIC_SETTING, "1");
    }
    // Only once: STRING FINTECH HK LTD. (Our Company) gets SFHK unless another Our Company already has it; a later edit stays.
    if (!(await this.store.getSetting(OWN_PREFIX_SETTING))) {
      const senders = await this.store.listInvoiceParties("sender");
      const own = senders.find(p => nameKey(p.name) === nameKey(OWN_COMPANY.name));
      if (own && own.prefix !== OWN_PREFIX && !senders.some(p => p.id !== own.id && p.prefix === OWN_PREFIX)) {
        await this.store.saveInvoiceParty({ id: own.id, kind: "sender", name: own.name, address: own.address, contact: own.contact, prefix: OWN_PREFIX });
      }
      await this.store.setSetting(OWN_PREFIX_SETTING, "1");
    }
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
      primaryWallets: await this.primaryWallets(),
      counters: { from: await this.counters("from"), to: await this.counters("to") },
      descriptions: await this.store.listInvoiceDescriptions(),
      lineDefault: await this.lineDefault(),
      lists: await this.lists(),
      letterheads: Object.fromEntries((await this.store.listLetterheads()).map(l => [l.partyId, l.fileName])),
      descriptionsFile: await this.descriptionsFile(),
    };
  }

  /** The last uploaded Descriptions file, limited to descriptions that still exist (none left = no file). */
  private async descriptionsFile(): Promise<UploadedDescriptions | null> {
    const raw = await this.store.getSetting(DESCRIPTIONS_FILE_SETTING);
    if (!raw) return null;
    try {
      const file = JSON.parse(raw) as UploadedDescriptions;
      const live = new Set((await this.store.listInvoiceDescriptions()).map(d => d.id));
      const ids = file.ids.filter(id => live.has(id));
      return ids.length ? { ...file, ids } : null;
    } catch {
      return null;
    }
  }

  /** The last uploaded list per kind, limited to profiles that still exist (none left = no list). */
  private async lists(): Promise<Partial<Record<InvoicePartyKind, UploadedList>>> {
    const out: Partial<Record<InvoicePartyKind, UploadedList>> = {};
    for (const kind of ["sender", "client", "vendor"] as const) {
      const raw = await this.store.getSetting(listSetting(kind));
      if (!raw) continue;
      try {
        const list = JSON.parse(raw) as UploadedList;
        const live = new Set((await this.store.listInvoiceParties(kind)).map(p => p.id));
        const ids = list.ids.filter(id => live.has(id));
        if (ids.length) out[kind] = { ...list, ids };
      } catch { /* unreadable: no list */ }
    }
    return out;
  }

  /** The chosen default for lines 2+ ("" when none, or when it is no longer in the list). */
  async lineDefault(): Promise<string> {
    const text = (await this.store.getSetting(LINE_DEFAULT_SETTING)) ?? "";
    if (!text) return "";
    return (await this.store.listInvoiceDescriptions()).some(d => d.text === text) ? text : "";
  }

  /** Sets the default for lines 2+; it must be one of the saved descriptions ("" clears it). */
  async setLineDefault(text: string): Promise<string> {
    const t = text.trim();
    if (t && !(await this.store.listInvoiceDescriptions()).some(d => d.text === t)) throw new InvoiceError(`"${t}" is not in the Descriptions list`);
    await this.store.setSetting(LINE_DEFAULT_SETTING, t || null);
    return t;
  }

  /** Descriptions list upload: new texts are saved (ignoring case); returns the ids of every text in the file. */
  async importDescriptions(fileName: string, base64: string) {
    const data = Buffer.from(base64, "base64");
    if (!data.length) throw new InvoiceError("The file is empty");
    const { texts, warnings } = await this.sheet(async () => rowsToDescriptions(await readTable(fileName, data)));
    const saved = await this.store.listInvoiceDescriptions();
    const byText = new Map(saved.map(d => [d.text.toLowerCase(), d]));
    if (saved.length + texts.filter(t => !byText.has(t.toLowerCase())).length > 2000) throw new InvoiceError("At most 2,000 descriptions can be saved — clear some first");
    let added = 0;
    const ids: number[] = [];
    for (const text of texts) {
      let d = byText.get(text.toLowerCase());
      if (!d) {
        d = await this.store.addInvoiceDescription(text);
        byText.set(text.toLowerCase(), d);
        added++;
      }
      ids.push(d.id);
    }
    if (ids.length) {
      const file: UploadedDescriptions = { name: fileName.replace(/^.*[\\/]/u, "").slice(0, 200), ids: [...new Set(ids)], added, existing: texts.length - added };
      await this.store.setSetting(DESCRIPTIONS_FILE_SETTING, JSON.stringify(file));
    }
    return { added, existing: texts.length - added, warnings, ids };
  }

  /** Deletes saved descriptions (all when ids is null). Generated documents are not changed. */
  async removeDescriptions(ids: number[] | null) {
    const removed = await this.store.deleteInvoiceDescriptions(ids);
    if (ids === null) await this.store.setSetting(DESCRIPTIONS_FILE_SETTING, null);
    if (!(await this.lineDefault())) await this.store.setSetting(LINE_DEFAULT_SETTING, null);
    return removed;
  }

  /** Next number per shortcut, continuing from every document already generated in that mode. */
  async counters(mode: InvoiceMode): Promise<Record<string, number>> {
    return mergeCounters(nextCounters(await this.store.listInvoiceNumbers(mode)), (await this.savedCounters())[mode]);
  }

  /** Counters kept when history is deleted, so a shortcut sequence never starts again at -001. */
  private async savedCounters(): Promise<Record<InvoiceMode, Record<string, number>>> {
    try {
      const raw = JSON.parse((await this.store.getSetting(COUNTERS_SETTING)) ?? "{}");
      return { from: raw.from ?? {}, to: raw.to ?? {} };
    } catch {
      return { from: {}, to: {} };
    }
  }

  /** Stores the current counters of both modes before documents are deleted. */
  private async keepCounters(): Promise<void> {
    await this.store.setSetting(COUNTERS_SETTING, JSON.stringify({ from: await this.counters("from"), to: await this.counters("to") }));
  }

  /** Deletes one generated document. Profiles, wallets, wallet links and number sequences are kept. */
  async deleteInvoice(id: number): Promise<void> {
    await this.keepCounters();
    if (!(await this.store.deleteInvoice(id))) throw new InvoiceError("Invoice not found");
  }

  /** Deletes every generated document. Profiles, wallets, wallet links and number sequences are kept. */
  async clearHistory(): Promise<number> {
    await this.keepCounters();
    return this.store.deleteAllInvoices();
  }

  /**
   * Saved Wallet Address → party links of one kind, resolved to the live profile: by id, or — when that
   * profile was deleted — by the same name uploaded again.
   */
  private async links(kind: WalletLink["kind"], parties: InvoiceParty[]): Promise<Map<string, InvoiceParty>> {
    const byId = new Map(parties.map(p => [p.id, p]));
    const byName = new Map(parties.map(p => [p.name.trim().toLowerCase(), p]));
    const out = new Map<string, InvoiceParty>();
    for (const l of await this.store.listWalletLinks(kind)) {
      const p = byId.get(l.partyId) ?? byName.get(l.partyName.trim().toLowerCase());
      if (p) out.set(walletKey(l.wallet), p);
    }
    return out;
  }

  /** Remembers wallet → party for future uploads (a changed party replaces the old link). */
  private async remember(kind: WalletLink["kind"], pairs: { wallet: string; party: InvoiceParty }[]) {
    const done = new Set<string>();
    for (const { wallet, party } of pairs) {
      const w = wallet.trim();
      if (!w || done.has(w)) continue;
      done.add(w);
      await this.store.saveWalletLink({ kind, wallet: w.slice(0, 200), partyId: party.id, partyName: party.name });
    }
  }

  /**
   * Description of an uploaded line 2+: the file's Description cell, else the wallet's remembered description,
   * else the lines 2+ default, else the saved Descriptions list in turn, else "" (the user picks it).
   */
  private async lineFiller(kind: "client" | "vendor") {
    const memory = new Map((await this.store.listWalletDescriptions(kind)).map(d => [d.wallet, d.text]));
    const firstMemory = kind === "client" ? new Map((await this.store.listWalletDescriptions("client-1")).map(d => [d.wallet, d.text])) : new Map<string, string>();
    const fallback = await this.lineDefault();
    const next = descriptionRotor((await this.store.listInvoiceDescriptions()).map(d => d.text));
    /**
     * Line 1 of an uploaded invoice: the file's Description, else the one picked by hand for this wallet before,
     * else the saved Descriptions list in turn (one turn shared with lines 2+), else "Advertising Services".
     */
    const first = (wallets: string[], fileText: string | undefined): { description: string; from: LineSource } => {
      if (fileText?.trim()) return { description: fileText.trim(), from: "file" };
      for (const w of wallets) { const kept = firstMemory.get(w.trim()); if (kept) return { description: kept, from: "wallet" }; }
      const listed = next();
      return listed ? { description: listed, from: "list" } : { description: DEFAULT_DESCRIPTION, from: "default" };
    };
    return Object.assign((wallet: string, fileText: string | undefined): { description: string; from?: LineSource } => {
      if (fileText?.trim()) return { description: fileText.trim(), from: "file" };
      const kept = memory.get(wallet.trim());
      if (kept) return { description: kept, from: "wallet" };
      if (fallback) return { description: fallback, from: "default" };
      const listed = next();
      return listed ? { description: listed, from: "list" } : { description: "" };
    }, { first });
  }

  /** Saves the description of each wallet on lines 2+ (the last one wins when a wallet appears twice). */
  private async rememberDescriptions(kind: WalletDescription["kind"], pairs: { wallet?: string; text: string }[]) {
    const last = new Map<string, string>();
    for (const { wallet, text } of pairs) if (wallet?.trim() && text.trim()) last.set(wallet.trim().slice(0, 200), text.trim().slice(0, 500));
    for (const [wallet, text] of last) await this.store.saveWalletDescription({ kind, wallet, text });
  }

  /** Refuses a shortcut number that was already issued (the sequence must never repeat). */
  private async checkIssued(mode: InvoiceMode, rows: { number: string; party: InvoiceParty }[]) {
    const prefixed = rows.filter(r => r.party.prefix);
    if (!prefixed.length) return;
    const issued = new Set((await this.store.listInvoiceNumbers(mode)).map(n => n.trim().toUpperCase()));
    const next = await this.counters(mode);
    const kept = (await this.savedCounters())[mode];
    for (const r of prefixed) {
      const m = /^([A-Za-z0-9]+)-(\d+)$/u.exec(r.number.trim());
      const usedBefore = !!m && m[1].toUpperCase() === r.party.prefix && Number(m[2]) < (kept[r.party.prefix] ?? 1);
      if (issued.has(r.number.toUpperCase()) || usedBefore) {
        const free = mode === "from" ? spreadNumber(r.party.prefix, next[r.party.prefix] ? next[r.party.prefix] - 1 : null) : next[r.party.prefix] ?? 1;
        throw new InvoiceError(`${r.number} was already issued — the next free number for ${r.party.name} is ${prefixNumber(r.party.prefix, free)}`);
      }
    }
  }

  /** A shortcut may belong to one profile of a kind only (it names that profile's number sequence). */
  private async prefixOwner(kind: InvoicePartyKind, prefix: string, exceptId?: number): Promise<InvoiceParty | undefined> {
    return (await this.store.listInvoiceParties(kind)).find(p => p.prefix === prefix && p.id !== exceptId);
  }

  async saveParty(p: { id?: number; kind: InvoicePartyKind; name: string; address: string; contact: string; logo?: string | null; prefix?: string; layout?: string }): Promise<InvoiceParty> {
    if (p.layout !== undefined && !isDocLayout(p.layout)) throw new InvoiceError("Unknown document layout");
    const name = p.name.trim();
    if (!name) throw new InvoiceError("Company name is required");
    const prefix = p.prefix === undefined ? undefined : cleanPrefix(p.prefix);
    const owner = prefix ? await this.prefixOwner(p.kind, prefix, p.id) : undefined;
    if (owner) throw new InvoiceError(`Shortcut ${prefix} is already used by ${owner.name}`);
    if (p.logo) {
      if (!readLogo(p.logo)) throw new InvoiceError("The logo must be a PNG or JPEG image");
      if (p.logo.length > MAX_LOGO_BYTES * 1.4) throw new InvoiceError("The logo is too large (1 MB at most)");
    }
    if (p.id) {
      const old = await this.store.getInvoiceParty(p.id);
      if (!old || old.kind !== p.kind) throw new InvoiceError("Profile not found");
    }
    return this.store.saveInvoiceParty({ ...p, name, prefix, layout: p.layout as DocLayout | undefined, address: p.address.trim(), contact: p.contact.trim() });
  }

  async deleteParty(id: number): Promise<void> {
    const p = await this.store.getInvoiceParty(id);
    if (!p) throw new InvoiceError("Profile not found");
    const all = await this.store.listInvoiceParties(p.kind);
    if (p.kind !== "vendor" && all.length <= 1) throw new InvoiceError("Keep at least one profile here — edit it instead");
    await this.store.deleteInvoiceParty(id);
    await this.unlinkWallets(p.kind, [p], all.filter(x => x.id !== id));
  }

  /**
   * Deletes the Wallet Address links of removed profiles, so a later payments file no longer fills them in:
   * Our Company → its issuer links, Bill To → its client links. Links are also found by name (they follow a
   * profile deleted and uploaded again), unless a kept profile has that name. Vendor links are kept: a vendor
   * list uploaded again picks up its wallets and number sequences.
   */
  private async unlinkWallets(kind: InvoicePartyKind, removed: InvoiceParty[], kept: InvoiceParty[]): Promise<number> {
    if (!removed.length || (kind !== "sender" && kind !== "client")) return 0;
    const kinds: WalletLink["kind"][] = kind === "sender" ? ["co-sales", "co-vendor"] : ["client"];
    const keptNames = new Set(kept.map(p => p.name.trim().toLowerCase()));
    const names = removed.map(p => p.name).filter(n => !keptNames.has(n.trim().toLowerCase()));
    if (kind === "sender") {
      const gone = new Set(removed.filter(p => nameKey(p.name) !== nameKey(OWN_COMPANY.name)).map(p => p.id));
      for (const w of await this.store.listInvoiceWallets()) if (w.partyId != null && gone.has(w.partyId)) await this.store.deleteInvoiceWallet(w.id);
    }
    return this.store.deleteWalletLinks(kinds, removed.map(p => p.id), names);
  }

  /**
   * Saves Our Company wallets (from its Excel list) as that company's Payment wallets: a new address gets the
   * network read from its format (SOL, TRX, BSC/ETH, BTC); a saved one is assigned to the company (a plain
   * "Wallet" label also gets the network). Returns how many were added or changed.
   */
  private async ownWallets(pairs: { wallet: string; party: InvoiceParty }[], companies: InvoiceParty[], warnings: string[]): Promise<number> {
    const wallets = await this.store.listInvoiceWallets();
    let changed = 0;
    for (const { wallet, party } of pairs) {
      const address = wallet.trim().slice(0, 200);
      if (!address) continue;
      const old = wallets.find(w => w.address === address);
      const label = old && old.label !== "Wallet" ? old.label : networkLabel(address);
      if (old && old.partyId === party.id && old.label === label) continue;
      const before = old?.partyId != null && old.partyId !== party.id ? companies.find(c => c.id === old.partyId) : undefined;
      if (before) warnings.push(`Wallet ${address} moved from ${before.name} to ${party.name} (it is listed under ${party.name} in this file)`);
      const saved = await this.store.saveInvoiceWallet({ id: old?.id, label, address, partyId: party.id });
      if (old) wallets[wallets.indexOf(old)] = saved; else wallets.push(saved);
      changed++;
    }
    return changed;
  }

  /** Removes every saved vendor (before uploading a new list). Vouchers already generated are kept. */
  async clearVendors(): Promise<number> {
    const vendors = await this.store.listInvoiceParties("vendor");
    for (const v of vendors) await this.store.deleteInvoiceParty(v.id);
    return vendors.length;
  }

  /** partyId: the Our Company that receives payments on the wallet (null = none; left out = unchanged). */
  async saveWallet(w: { id?: number; label: string; address: string; partyId?: number | null }) {
    const label = w.label.trim(), address = w.address.trim();
    if (!label || !address) throw new InvoiceError("Wallet label and address are required");
    if (w.id && !(await this.store.listInvoiceWallets()).some(x => x.id === w.id)) throw new InvoiceError("Wallet not found");
    if (w.partyId != null) await this.party(w.partyId, "sender", "Our Company");
    const saved = await this.store.saveInvoiceWallet({ id: w.id, label, address, partyId: w.partyId });
    // Added or edited in Payment wallets: it becomes the wallet printed on that company's invoices.
    if (saved.partyId != null) await this.setPrimary(saved.partyId, saved.id);
    return saved;
  }

  /** Selected in Payment wallets: from now on printed on all invoices of the company that owns it. */
  async choosePrimaryWallet(id: number) {
    const w = (await this.store.listInvoiceWallets()).find(x => x.id === id);
    if (!w) throw new InvoiceError("Wallet not found");
    if (w.partyId == null) throw new InvoiceError("Assign this wallet to an Our Company first (Edit → Company)");
    await this.setPrimary(w.partyId, w.id);
    return w;
  }

  private async primaryWallets(): Promise<Record<number, number>> {
    try {
      const raw = JSON.parse((await this.store.getSetting(PRIMARY_WALLETS_SETTING)) ?? "{}") as Record<string, number>;
      return Object.fromEntries(Object.entries(raw).filter(([k, v]) => Number(k) > 0 && Number(v) > 0).map(([k, v]) => [Number(k), Number(v)]));
    } catch {
      return {};
    }
  }

  private async setPrimary(partyId: number, walletId: number) {
    await this.store.setSetting(PRIMARY_WALLETS_SETTING, JSON.stringify({ ...(await this.primaryWallets()), [partyId]: walletId }));
  }

  async deleteWallet(id: number): Promise<void> {
    await this.store.deleteInvoiceWallet(id);
  }

  /**
   * VENDOR upload → one voucher per wallet per date (one line per payment), numbered from `firstNumber`. Only the Date,
   * Amount and Wallet Address columns are read; every voucher is Paid To the vendor selected on the page.
   */
  async parseUpload(fileName: string, base64: string, firstNumber: string, description: string, vendorId: number | null = null) {
    const data = Buffer.from(base64, "base64");
    if (!data.length) throw new InvoiceError("The file is empty");
    const { rows, warnings } = await this.sheet(() => readUpload(fileName, data));
    const vendors = await this.store.listInvoiceParties("vendor");
    const linked = await this.links("vendor", vendors);
    const issuers = await this.links("co-vendor", await this.store.listInvoiceParties("sender"));
    // A remembered wallet goes to its vendor; new wallets go to "Paid to" (vendorId null = follow the page choice).
    const fill = await this.lineFiller("vendor");
    const groups = groupByDate(rows, "", description.trim() || "Advertising Services", w => String(linked.get(walletKey(w))?.id ?? ""));
    const ids = groups.map(g => (g.key ? Number(g.key) : null));
    const numbers = numberRows(ids, partyPrefix(vendors, vendorId), await this.counters("to"), firstNumber);
    const days = groups.map(({ key: _k, ...g }, i) => ({
      ...g, number: numbers[i], vendorId: ids[i], linkedTo: ids[i], total: dayTotal(g), wallets: dayWallets(g),
      // The Our Company that issued this wallet's vouchers before (null = the page's choice).
      companyId: issuer(issuers, g.payments.map(p => p.wallet)), companyLinked: issuer(issuers, g.payments.map(p => p.wallet)),
      // Line 1: the file's description when it has one, else Advertising Services.
      description: g.payments[0]?.description?.trim() || g.description,
      payments: g.payments.map((p, j): DayPayment => (j === 0
        ? { wallet: p.wallet, amount: p.amount, ...(p.description?.trim() ? { from: "file" as const } : {}) }
        : { wallet: p.wallet, amount: p.amount, ...fill(p.wallet, p.description) })),
    }));
    return { days, rows: rows.length, remembered: days.filter(d => d.linkedTo).length, rememberedIssuer: days.filter(d => d.companyLinked).length, warnings };
  }

  sample(kind: "vendor" | "sales" | "parties" | "companies" | "clients" = "vendor"): Promise<Buffer> {
    if (kind === "companies") return sampleCompaniesXlsx();
    if (kind === "clients") return sampleClientsXlsx();
    return kind === "sales" ? sampleSalesXlsx() : kind === "parties" ? samplePartiesXlsx() : sampleXlsx();
  }

  /**
   * SALES upload → rows for the invoice table. Only Date, Amount and Wallet Address are read; every invoice
   * is billed to the Bill To selected on the page. Wallets are matched by address (or by label when exactly
   * one wallet has it); a new address is saved as a wallet.
   */
  async parseSales(fileName: string, base64: string, fill: SalesFill & { clientId?: number | null; senderId?: number | null }) {
    const data = Buffer.from(base64, "base64");
    if (!data.length) throw new InvoiceError("The file is empty");
    const clients = await this.store.listInvoiceParties("client");
    const linked = await this.links("client", clients);
    const senders = await this.store.listInvoiceParties("sender");
    const issuers = await this.links("co-sales", senders);
    const keyOf = (w: string) => String(linked.get(walletKey(w))?.id ?? "");
    const sameName = (a: InvoiceParty | undefined, b: InvoiceParty | undefined) => !!a && !!b && a.name.trim().toLowerCase() === b.name.trim().toLowerCase();
    let selfIssued = 0;
    const lineFill = await this.lineFiller("client");
    const { rows, warnings } = await this.sheet(async () => rowsToSales(await readTable(fileName, data), fill, fill.combine ?? false, keyOf));
    const ids = rows.map(r => (r.key ? Number(r.key) : null));
    const wallets = await this.store.listInvoiceWallets();
    let addedWallets = 0;
    const out: FromRow[] = [];
    for (const r of rows) {
      let walletId: number | null = null;
      let walletAddress: string | undefined;
      if (r.wallet) {
        let byLabel = wallets.filter(w => w.label.toLowerCase() === r.wallet.toLowerCase());
        if (byLabel.length > 1 && fill.senderId != null) byLabel = byLabel.filter(w => w.partyId === fill.senderId);
        let w = wallets.find(x => x.address === r.wallet) ?? (byLabel.length === 1 ? byLabel[0] : undefined);
        if (!w) {
          w = await this.store.saveInvoiceWallet({ label: "Wallet", address: r.wallet.slice(0, 200) });
          wallets.push(w);
          addedWallets++;
        }
        walletId = w.id;
        walletAddress = w.address;
      }
      const i = out.length;
      let senderId = issuer(issuers, [walletAddress ?? r.wallet, ...(r.lines ?? []).map(l => l.wallet)]);
      // A company never invoices itself: when the wallet's remembered Our Company is the Bill To client
      // (the same list uploaded under both), the Our Company chosen on the page issues it.
      if (senderId !== null && ids[i] !== null) {
        const from = [...issuers.values()].find(p => p.id === senderId);
        if (sameName(from, clients.find(c => c.id === ids[i]))) { senderId = null; selfIssued++; }
      }
      // Line 1: the file's Description, a hand pick remembered for the wallet, the saved list in turn, else the default.
      // (The page sends its first row's text along; that is not a choice for every row.)
      const one = lineFill.first([walletAddress ?? r.wallet, r.wallet], r.fromFile ? r.description : undefined);
      const descFrom: LineSource = one.from;
      out.push({
        number: "", date: r.date, description: one.description, descFrom, amount: r.amount, walletId, clientId: ids[i], linkedTo: ids[i],
        senderId, senderLinked: senderId,
        ...(r.lines ? { lines: r.lines.map((l, j) => (j === 0
          ? { description: one.description, amount: l.amount, wallet: l.wallet, from: descFrom }
          : { amount: l.amount, wallet: l.wallet, ...lineFill(l.wallet, l.description) })) } : {}),
      });
    }
    // Invoice numbers carry the shortcut of the Our Company issuing them (the row's, else the one chosen on the page).
    const pageSender = fill.senderId ?? senders.find(p => nameKey(p.name) === nameKey(OWN_COMPANY.name))?.id ?? senders[0]?.id ?? null;
    const numbers = numberRows(out.map(o => o.senderId ?? null), partyPrefix(senders, pageSender), await this.counters("from"), fill.firstNumber.trim() || "INV-0001", true);
    out.forEach((o, k) => { o.number = numbers[k]; });
    if (selfIssued) warnings.push(`${selfIssued} row${selfIssued === 1 ? "" : "s"}: the wallet is linked to the same company under Our Company and Bill To — Our Company is the one chosen on the page (a company does not invoice itself)`);
    if (addedWallets) warnings.unshift(`Saved ${addedWallets} new payment wallet${addedWallets === 1 ? "" : "s"} from the sheet.`);
    return { rows: out, remembered: out.filter(r => r.linkedTo).length, rememberedIssuer: out.filter(r => r.senderLinked).length, warnings };
  }

  /**
   * Bulk import of companies / clients from a sheet or pasted table. A name already saved (ignoring case)
   * gets its address and contact updated (blank cells keep the saved value); other names are added.
   */
  async importParties(kind: InvoicePartyKind, fileName: string, base64: string) {
    const data = Buffer.from(base64, "base64");
    if (!data.length) throw new InvoiceError("Nothing to import");
    const { rows, warnings, walletColumn } = await this.sheet(async () => rowsToParties(await readTable(fileName, data)));
    if ((kind === "client" || kind === "sender") && !walletColumn) {
      warnings.push(`No Wallet Address column found — no wallets linked (name it "Wallet Address", "Wallet" or "Address")`);
    }
    // The Document Model column belongs to Our Company profiles (the issuer's design); other lists ignore it.
    if (kind !== "sender" && rows.some(r => r.layout)) {
      warnings.push("Document Model is read only for Our Company lists — ignored here");
      for (const r of rows) delete r.layout;
    }
    if (kind !== "sender" && kind !== "client" && rows.some(r => r.wallets.length)) {
      warnings.push("Wallet Address is read only for Our Company and Bill To lists — ignored here");
      for (const r of rows) r.wallets = [];
    }
    const saved = await this.store.listInvoiceParties(kind);
    let added = 0, updated = 0, unchanged = 0;
    const ids = new Set<number>();
    const walletOwners = new Map<string, { wallet: string; owners: InvoiceParty[] }>();
    const own = (r: (typeof rows)[number], p: InvoiceParty) => {
      inFile.set(r.name.trim().toLowerCase(), p);
      for (const w of r.wallets) {
        const entry = walletOwners.get(walletKey(w)) ?? { wallet: w, owners: [] };
        if (!entry.owners.some(x => x.id === p.id)) entry.owners.push(p);
        walletOwners.set(walletKey(w), entry);
      }
    };
    // A company on several rows (e.g. one row per office): one profile from its first row; every row's wallets are linked to it.
    const inFile = new Map<string, InvoiceParty>();
    const repeated = new Map<string, number>();
    for (const r of rows) {
      const first = inFile.get(r.name.trim().toLowerCase());
      if (first) {
        repeated.set(first.name, (repeated.get(first.name) ?? 1) + 1);
        own(r, first);
        continue;
      }
      const old = saved.find(p => p.name.trim().toLowerCase() === r.name.toLowerCase());
      let prefix = r.prefix || old?.prefix || "";
      const owner = prefix ? saved.find(p => p.prefix === prefix && p !== old) : undefined;
      if (owner) {
        warnings.push(`${r.name}: shortcut ${prefix} is already used by ${owner.name} — not set`);
        prefix = old?.prefix ?? "";
      }
      if (old) {
        const address = r.address || old.address;
        ids.add(old.id);
        const layout = r.layout ?? old.layout;
        if (address === old.address && prefix === old.prefix && layout === old.layout) { unchanged++; own(r, old); continue; }
        const p = await this.store.saveInvoiceParty({ id: old.id, kind, name: old.name, address, contact: old.contact, prefix, layout: r.layout });
        saved[saved.indexOf(old)] = p;
        own(r, p);
        updated++;
      } else {
        const p = await this.store.saveInvoiceParty({ kind, name: r.name, address: r.address, contact: "", logo: null, prefix, layout: r.layout });
        saved.push(p);
        ids.add(p.id);
        own(r, p);
        added++;
      }
    }
    // Wallet Address column: wallet → Our Company (pre-fills the issuer) or wallet → Bill To client (pre-fills the
    // client and its numbering) when a payments file has that wallet. A wallet listed under two companies is not
    // linked to either (the file has to say which one).
    for (const [name, n] of repeated) warnings.push(`${name} is on ${n} rows — saved once (address from its first row); the wallets of all ${n} rows are linked to it`);
    const pairs: { wallet: string; party: InvoiceParty }[] = [];
    const noun = kind === "client" ? "client" : "company";
    for (const { wallet, owners } of walletOwners.values()) {
      if (owners.length > 1) warnings.push(`Wallet ${wallet} is listed under ${owners.map(p => p.name).join(" and ")} — not linked; keep it under one ${noun}`);
      else pairs.push({ wallet, party: owners[0] });
    }
    if (pairs.length) await this.remember(kind === "client" ? "client" : "co-sales", pairs);
    // Our Company lists: each company's Wallet Address is also its own receiving Payment wallet (printed on its invoices).
    const ownedWallets = kind === "sender" ? await this.ownWallets(pairs, saved, warnings) : 0;
    if (ids.size) {
      const list: UploadedList = { name: fileName === "pasted.tsv" ? "Pasted rows" : fileName.slice(0, 200), ids: [...ids], added, updated, unchanged };
      await this.store.setSetting(listSetting(kind), JSON.stringify(list));
    }
    return { added, updated, unchanged, warnings, ids: [...ids], walletLinks: pairs.length, ownedWallets };
  }

  /**
   * Removes the profiles of one uploaded list (the ids its import returned). Vendors may all go; at least one
   * Our Company / Bill To profile is always kept. Generated documents are kept.
   */
  async removeParties(kind: InvoicePartyKind, ids: number[]): Promise<{ removed: number; kept: number; unlinked: number }> {
    const all = await this.store.listInvoiceParties(kind);
    // STRING FINTECH HK LTD. stays: the page falls back to it once a list is removed.
    const own = (p: InvoiceParty) => kind !== "vendor" && nameKey(p.name) === nameKey(OWN_COMPANY.name);
    const targets = all.filter(p => ids.includes(p.id) && !own(p));
    // The saved upload goes with it (a new list can then be uploaded).
    if (targets.length) await this.store.setSetting(listSetting(kind), null);
    const gone: InvoiceParty[] = [];
    for (const p of targets) {
      if (kind !== "vendor" && all.length - gone.length <= 1) break;
      await this.store.deleteInvoiceParty(p.id);
      gone.push(p);
    }
    const unlinked = await this.unlinkWallets(kind, gone, all.filter(p => !gone.includes(p)));
    return { removed: gone.length, kept: ids.length - gone.length, unlinked };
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
    const defaultSender = await this.party(input.senderId, "sender", "Our Company");
    const senders = new Map((await this.store.listInvoiceParties("sender")).map(s => [s.id, s]));
    const fallback = await this.party(input.clientId, "client", "Bill To");
    const clients = new Map((await this.store.listInvoiceParties("client")).map(c => [c.id, c]));
    const wallets = await this.store.listInvoiceWallets();
    const primary = await this.primaryWallets();
    const rows = this.checkRows(input.rows);
    const prepared = rows.map((r, i) => {
      const n = `Row ${i + 1}`;
      const multi = (r.lines?.length ?? 0) > 1;
      const texts = lineDescriptions(r.description, multi ? r.lines!.slice(1).map(l => l.description) : []);
      const missing = texts.findIndex(t => !t);
      if (missing >= 0) throw new InvoiceError(`${r.number || n}: choose a description for line ${missing + 1}`);
      const lines = multi
        ? r.lines!.map((l, j) => ({ description: texts[j], amount: positive(`${n}, line ${j + 1}: amount`, l.amount) }))
        : [{ description: texts[0], amount: positive(`${n}: amount`, r.amount) }];
      const amount = lines.reduce((s, l) => s.plus(l.amount), new Decimal(0)).toFixed();
      const wallet = r.walletId ? wallets.find(w => w.id === r.walletId) : null;
      if (r.walletId && !wallet) throw new InvoiceError(`${n}: the selected payment wallet no longer exists`);
      const client = r.clientId ? clients.get(r.clientId) : fallback;
      if (!client) throw new InvoiceError(`${n}: the selected Bill To client no longer exists`);
      const sender = r.senderId ? senders.get(r.senderId) : defaultSender;
      if (!sender) throw new InvoiceError(`${n}: the selected Our Company no longer exists`);
      // Wallet Details: the Our Company's own receiving wallet when it has one (the client pays it); the row's
      // (payments file) wallet still decides the Bill To client and is the one remembered below.
      const printed = receivingWallet(wallets, sender.id, wallet ?? null, primary[sender.id]);
      const remembered = multi ? r.lines!.slice(1).map((l, j) => ({ wallet: l.wallet, text: texts[j + 1] })) : [];
      // Line 1 changed by hand: kept for this wallet (list / default texts are not, so a wallet's invoices keep varying).
      const firstWallet = (multi ? r.lines![0].wallet : undefined) ?? wallet?.address;
      const rememberedFirst = r.descEdited && firstWallet ? [{ wallet: firstWallet, text: texts[0] }] : [];
      return { ...r, client, sender, description: texts[0], amount, lines, remembered, rememberedFirst, wallet: wallet ?? null, printed };
    });
    await this.checkIssued("from", prepared.map(r => ({ number: r.number, party: r.sender })));
    const batchId = this.batchId();
    const out: InvoiceHistoryRow[] = [];
    for (const r of prepared) {
      const docx = await this.invoiceDocx({ sender: r.sender, client: r.client, number: r.number, date: r.date, lines: r.lines, amount: r.amount, wallet: r.printed });
      out.push(await this.store.insertInvoice({
        mode: "from", batchId, number: r.number, date: r.date, issuer: r.sender.name, billTo: r.client.name,
        description: r.description, total: r.amount, fileName: `Invoice_${safe(r.number)}_${safe(r.client.name)}_${r.date}.docx`, docx,
      }));
    }
    await this.remember("client", prepared.filter(r => r.wallet).map(r => ({ wallet: r.wallet!.address, party: r.client })));
    await this.rememberDescriptions("client", prepared.flatMap(r => r.remembered));
    await this.rememberDescriptions("client-1", prepared.flatMap(r => r.rememberedFirst));
    await this.remember("co-sales", prepared.flatMap((r, i) => [r.wallet?.address, ...(rows[i].lines ?? []).map(l => l.wallet)]
      .filter((w): w is string => !!w?.trim()).map(wallet => ({ wallet, party: r.sender }))));
    return { batchId, invoices: out };
  }

  /** VENDOR: one payment voucher per record, issued by Our Company and Paid To the record's vendor. */
  async generateTo(input: { companyId: number; vendorId: number | null; title: string; currency: string; days: DayRecord[] }): Promise<{ batchId: string; invoices: InvoiceHistoryRow[] }> {
    const defaultCompany = await this.party(input.companyId, "sender", "Our Company");
    const companies = new Map((await this.store.listInvoiceParties("sender")).map(s => [s.id, s]));
    const vendors = new Map((await this.store.listInvoiceParties("vendor")).map(v => [v.id, v]));
    const days = this.checkRows(input.days);
    const prepared = days.map((d, i) => {
      const n = `Voucher ${i + 1} (${d.date})`;
      const vendorId = d.vendorId ?? input.vendorId;
      const vendor = vendorId ? vendors.get(vendorId) : undefined;
      if (!vendor) throw new InvoiceError(`${n}: choose a vendor (Paid To)`);
      if (!(d.payments ?? []).length) throw new InvoiceError(`${n}: has no payments`);
      const company = d.companyId ? companies.get(d.companyId) : defaultCompany;
      if (!company) throw new InvoiceError(`${n}: the selected Our Company no longer exists`);
      const texts = lineDescriptions(d.description, d.payments.slice(1).map(p => p.description));
      const missing = texts.findIndex(t => !t);
      if (missing >= 0) throw new InvoiceError(`${d.number || n}: choose a description for line ${missing + 1}`);
      const payments = d.payments.map((p, j) => ({
        wallet: String(p.wallet ?? "").trim(), amount: positive(`${n}, payment ${j + 1}: amount`, p.amount), description: texts[j],
      }));
      return { ...d, vendor, company, description: texts[0], payments };
    });
    await this.checkIssued("to", prepared.map(d => ({ number: d.number, party: d.vendor })));
    const batchId = this.batchId();
    const out: InvoiceHistoryRow[] = [];
    const title = input.title.trim() || "Payment Voucher";
    for (const d of prepared) {
      const total = dayTotal(d);
      const docx = await dayRecordDocx({
        company: d.company, vendor: d.vendor, title, currency: input.currency.trim(),
        number: d.number, date: d.date, description: d.description, payments: d.payments, total, wallets: dayWallets(d),
      });
      out.push(await this.store.insertInvoice({
        mode: "to", batchId, number: d.number, date: d.date, issuer: d.company.name, billTo: d.vendor.name,
        description: d.description, total, fileName: `${safe(title)}_${safe(d.number)}_${safe(d.vendor.name)}_${d.date}.docx`, docx,
      }));
    }
    await this.remember("vendor", prepared.flatMap(d => d.payments.map(p => ({ wallet: p.wallet, party: d.vendor }))));
    await this.remember("co-vendor", prepared.flatMap(d => d.payments.map(p => ({ wallet: p.wallet, party: d.company }))));
    await this.rememberDescriptions("vendor", prepared.flatMap(d => d.payments.slice(1).map(p => ({ wallet: p.wallet, text: p.description }))));
    return { batchId, invoices: out };
  }

  /** Saves an Our Company's letterhead (.docx); its header, logo and footer go on its Classic invoices. */
  async saveLetterhead(partyId: number, fileName: string, base64: string): Promise<{ fileName: string }> {
    await this.party(partyId, "sender", "Our Company");
    const docx = Buffer.from(base64, "base64");
    if (!/\.docx$/iu.test(fileName)) throw new InvoiceError("The letterhead must be a Word .docx file");
    try {
      await checkLetterhead(docx);
    } catch (err) {
      if (err instanceof LetterheadError) throw new InvoiceError(err.message);
      throw err;
    }
    const name = fileName.replace(/^.*[\\/]/u, "").slice(0, 200);
    await this.store.saveLetterhead(partyId, { fileName: name, docx });
    return { fileName: name };
  }

  async removeLetterhead(partyId: number): Promise<void> {
    await this.store.saveLetterhead(partyId, null);
  }

  /** SALES invoice: Classic takes the header, logo and footer of the issuer's letterhead when one is uploaded. */
  private async invoiceDocx(inv: FromInvoice): Promise<Buffer> {
    if ((inv.sender.layout ?? "classic") === "classic" && inv.sender.id) {
      const letterhead = await this.store.getLetterhead(inv.sender.id);
      if (letterhead) return classicInvoiceDocx(inv, await readLetterhead(letterhead.docx));
    }
    return fromInvoiceDocx(inv);
  }

  /** A sample document in a layout, issued by an Our Company profile (nothing is saved). */
  async layoutPreview(mode: InvoiceMode, layout: DocLayout, senderId?: number): Promise<{ fileName: string; docx: Buffer }> {
    await this.init();
    const senders = await this.store.listInvoiceParties("sender");
    const issuer = { ...(senders.find(s => s.id === senderId) ?? senders[0]), layout };
    const to: InvoiceParty = { id: 0, kind: mode === "from" ? "client" : "vendor", name: "Sample Recipient Ltd", address: "1 Example Street, Sample City", contact: "", prefix: "", logo: null, layout: "classic", createdAt: 0 };
    const date = new Date().toISOString().slice(0, 10);
    const docx = mode === "from"
      ? await this.invoiceDocx({
        sender: issuer, client: to, number: "SAMPLE-001", date, amount: "175",
        lines: [{ description: "Advertising Services", amount: "125" }, { description: "Sample line 2", amount: "50" }],
        wallet: { label: "USDT (TRC20)", address: "TSampleWalletAddress000000000000000" },
      })
      : await dayRecordDocx({
        company: issuer, vendor: to, title: "Payment Voucher", currency: "USDT", number: "SAMPLE-001", date, description: "Advertising Services",
        payments: [{ wallet: "0xSampleWallet0000", amount: "125" }, { wallet: "0xSampleWallet0000", amount: "50", description: "Sample line 2" }],
        total: "175", wallets: ["0xSampleWallet0000"],
      });
    return { fileName: `Sample_${mode === "from" ? "Invoice" : "Voucher"}_${layout}.docx`, docx };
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
