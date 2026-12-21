"use client";
import { LayoutThumb } from "./LayoutThumb";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  addDays, addMonths, cleanPrefix, DEFAULT_DESCRIPTION, descriptionRotor, fillBlankLines, DOC_LAYOUTS, displayDate, isIsoDate, modelPalette, money, numberRows, receivingWallet, walletOptionLabel,
} from "@/shared/invoices";
import type {
  DayPayment, DocLayout, FromRow, InvoiceDescription, InvoiceLine, LineSource, InvoiceHistoryRow, InvoiceMode, InvoiceParty, InvoicePartyKind, InvoiceSetup, InvoiceWallet, UploadedDescriptions, UploadedList,
} from "@/shared/invoices";
import { api, timeAgo } from "../lib/client";
import { Card, Field } from "./ui";
import { confirmAction } from "./Confirm";

type Notify = (kind: "ok" | "error", text: string) => void;
type Generated = { batchId: string; invoices: InvoiceHistoryRow[] };
/** A TO-mode day as shown in the preview table. */
type Day = {
  number: string; date: string; description: string; vendorId: number | null; payments: DayPayment[]; linkedTo?: number | null;
  companyId?: number | null; companyLinked?: number | null;
};

/** "Name (IDMG)" for dropdowns. */
const partyLabel = (p: InvoiceParty) => (p.prefix ? `${p.name} (${p.prefix})` : p.name);

/** Shortcut of a row's party (null = the page's default party). */
const prefixLookup = (parties: InvoiceParty[], fallbackId: number | null) => (id: number | null) =>
  parties.find(p => p.id === (id ?? fallbackId))?.prefix ?? "";

/** An uploaded file: its name, a short result, and the ids of the profiles a company list saved. */
type Uploaded = { name: string; detail: string; ids?: number[] };
type ImportResult = { added: number; updated: number; unchanged: number; warnings: string[]; ids: number[]; walletLinks?: number; ownedWallets?: number };

const importDetail = (r: Pick<ImportResult, "ids" | "added" | "updated"> & { warnings?: string[] }, plural: string) =>
  `${r.ids.length} ${plural} · ${r.added} added, ${r.updated} updated${r.warnings?.length ? ` · ${r.warnings.length} note${r.warnings.length === 1 ? "" : "s"}` : ""}`;

/** Uploaded file name with a × that removes it. */
function FileChip({ file, onRemove, disabled, removeLabel }: { file: Uploaded; onRemove: () => void; disabled?: boolean; removeLabel: string }) {
  return (
    <span className="file-chip">
      <span className="file-chip-icon" aria-hidden="true">📄</span>
      <span className="file-chip-name" title={file.name}>{file.name}</span>
      {file.detail && <span className="file-chip-detail">{file.detail}</span>}
      <button type="button" className="file-chip-x" title={removeLabel} aria-label={`${removeLabel}: ${file.name}`} disabled={disabled} onClick={onRemove}>×</button>
    </span>
  );
}

/** Where a row's party came from: its wallet was remembered, the user changed it, or the wallet is new. */
function LinkTag({ linkedTo, partyId }: { linkedTo?: number | null; partyId: number | null }) {
  if (!linkedTo) return <span className="link-tag new" title="New wallet — linked to this company when you click Generate">New</span>;
  if (partyId === linkedTo) return <span className="link-tag kept" title="This wallet was linked to this company before">↺ Remembered</span>;
  return <span className="link-tag changed" title="The wallet's saved link moves to this company when you click Generate">Changed</span>;
}

/** Our Company for one document: the page's choice (default) or another profile; remembered per wallet on Generate. */
function IssuerCell({ senders, pageId, value, linked, onChange }: {
  senders: InvoiceParty[]; pageId: number | null; value: number | null | undefined; linked?: number | null; onChange: (id: number | null) => void;
}) {
  const page = senders.find(s => s.id === pageId);
  const effective = value ?? pageId;
  // Read-only: the layout model of the company issuing this row (set in Our Company → Edit).
  const layout = DOC_LAYOUTS.find(l => l.id === (senders.find(s => s.id === effective)?.layout ?? "classic"));
  return (
    <div className="party-cell">
      <select value={value && value !== pageId ? value : ""} onChange={e => onChange(e.target.value ? Number(e.target.value) : null)} aria-label="Our Company">
        <option value="">{page ? `${page.name} (default)` : "— default —"}</option>
        {senders.filter(s => s.id !== pageId).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
      {layout && (
        <span className="layout-tag" title={`Layout of this company (change it in Our Company → Edit): ${layout.hint}`}>
          {layout.id === "classic" ? "Classic" : layout.name}
        </span>
      )}
      {linked !== undefined && (linked
        ? effective === linked
          ? <span className="link-tag kept" title="This wallet's documents were issued by this company before">↺ Remembered</span>
          : <span className="link-tag changed" title="This wallet will be remembered with this company when you click Generate">Changed</span>
        : <span className="link-tag new" title="New wallet — remembered with this company when you click Generate">New</span>)}
    </div>
  );
}

/** History labels: invoices built here, and payment vouchers made before the VENDOR tab was removed. */
const MODE_LABEL: Record<InvoiceMode, string> = { from: "Invoice", to: "Voucher" };
const today = () => new Date().toISOString().slice(0, 10);
/** Largest Excel/CSV upload: it travels base64-encoded (+33%), and the server and nginx accept 25 MB. */
const MAX_UPLOAD = 18 * 1024 * 1024;
const sum = (values: string[]) => values.reduce((s, v) => s + (Number(v) || 0), 0);

/** Starts a browser download of a GET endpoint (the server answers with content-disposition: attachment). */
function download(url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function downloadResult(r: Generated) {
  if (r.invoices.length === 1) download(`/api/invoices/${r.invoices[0].id}/file`);
  else if (r.invoices.length > 1) download(`/api/invoices/batch/${r.batchId}/zip`);
}

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function Invoices({ notify }: { notify: Notify }) {
  const [setup, setSetup] = useState<InvoiceSetup | null>(null);
  const [history, setHistory] = useState<InvoiceHistoryRow[]>([]);
  const reload = useCallback(async () => {
    try {
      const [s, h] = await Promise.all([
        api<InvoiceSetup>("/api/invoices/setup"),
        api<{ invoices: InvoiceHistoryRow[] }>("/api/invoices"),
      ]);
      setSetup(s);
      setHistory(h.invoices);
    } catch (err) {
      notify("error", (err as Error).message);
    }
  }, [notify]);

  useEffect(() => { void reload(); }, [reload]);

  return (
    <div className="page">
      {/* One builder: the VENDOR tab is gone, past vouchers stay in the history below. */}
      <h1 className="page-title invoice-title">INVOICE BUILDER</h1>
      {!setup ? <p className="muted">Loading…</p> : <FromMode setup={setup} reload={reload} notify={notify} />}
      <HistoryTable history={history} reload={reload} notify={notify} />
    </div>
  );
}

/* ───────────────────────── Saved profiles ───────────────────────── */

const PARTY_TEXT: Record<InvoicePartyKind, { title: string; name: string; plural: string }> = {
  sender: { title: "Our Company", name: "Company name", plural: "companies" },
  client: { title: "Bill To", name: "Client name", plural: "clients" },
  vendor: { title: "Paid To (default vendor)", name: "Vendor name", plural: "vendors" },
  company: { title: "Company", name: "Company Name", plural: "companies" },
};

/** UTF-8 text → base64 (btoa alone breaks on non-Latin characters). */
function textToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Excel/CSV file or a table pasted from Excel → many profiles saved at once (same name = updated). */
function BulkImport({ kind, reload, notify, onDone, onImported }: {
  kind: InvoicePartyKind; reload: () => Promise<void>; notify: Notify; onDone: () => void; onImported: (file: Uploaded) => void;
}) {
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);

  async function send(fileName: string, data: string) {
    setBusy(true);
    try {
      const r = await api<ImportResult>("/api/invoices/parties/import", "POST", { kind, fileName, data });
      await reload();
      setWarnings(r.warnings);
      onImported({ name: fileName === "pasted.tsv" ? "Pasted rows" : fileName, detail: importDetail(r, PARTY_TEXT[kind].plural), ids: r.ids });
      notify("ok", `Imported: ${r.added} added, ${r.updated} updated${r.unchanged ? `, ${r.unchanged} already up to date` : ""}${r.walletLinks ? `; ${r.walletLinks} wallet${r.walletLinks === 1 ? "" : "s"} linked to ${kind === "client" ? "their Bill To client" : "their Our Company"}` : ""}${r.ownedWallets ? `; ${r.ownedWallets} saved as Payment wallets` : ""}.`);
      if (!r.warnings.length) onDone();
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_UPLOAD) return notify("error", "The file must be 18 MB or smaller.");
    try {
      await send(file.name, (await readFile(file)).replace(/^data:[^,]*,/u, ""));
    } catch (err) {
      notify("error", (err as Error).message);
    }
  }

  return (
    <div className="party-edit">
      <p className="muted small">
        Columns are found by their header, in any order and any case; every other column (e.g. Service) is ignored:{" "}
        <b>Company Name</b> (or Company, Name, Vendor Name, Client Name), <b>Address</b> (or Company Address, Location) and{" "}
        <b>Shortcut</b> (or Prefix, Code — e.g. IDMG → IDMG-001, IDMG-002…){kind === "sender" && <>, and optionally <b>Document Model</b> (or{" "}
        Document Models, Model, Layout: Classic, Model 5, model5, 05 or 5 — small typos like mpdel1 are read too) and <b>Wallet Address</b> (or Wallet, Wallets,
        Payment Wallet; several wallets in one cell: separate them with commas). When a sheet has both Company Address and Address, Address is the wallet</>}
        {kind === "client" && <>, and optionally <b>Wallet Address</b> (or Wallet, Wallets, Payment Wallet; several wallets in one cell: separate them with
        commas). When a sheet has both Company Address and Address, Address is the wallet</>}. A name that is already saved gets its address{kind === "sender" ? ", model" : ""} and
        shortcut updated (blank cells keep the saved value); new names are added.
        {kind === "sender" && <> Each wallet is linked to its company: a payments file with that wallet then fills in that Our Company (and its Document Model) in the preview. A wallet listed under two companies is not linked.</>}
        {kind === "client" && <> Each wallet is linked to its client: a payments file with that wallet then fills in that Bill To (and continues its invoice numbers) in the preview. A wallet listed under two clients is not linked.</>}
      </p>
      <div className="inline wrap">
        <label className="btn secondary file-btn">
          {busy ? "Importing…" : "Upload Excel / CSV"}
          <input type="file" accept=".xlsx,.csv,.tsv,.txt" hidden disabled={busy}
            onChange={e => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
        </label>
        <button type="button" className="btn ghost" onClick={() => download(kind === "sender" ? "/api/invoices/sample-companies.xlsx" : kind === "client" ? "/api/invoices/sample-clients.xlsx" : "/api/invoices/sample-parties.xlsx")}>Download Sample Excel</button>
      </div>
      <Field label="…or paste rows copied from Excel, including the header row (Company Name, Address)">
        <textarea rows={4} value={paste} onChange={e => setPaste(e.target.value)} placeholder={"Company Name\tAddress\tShortcut\nAcme Ltd.\t1 Main St, City\tACME"} />
      </Field>
      <button type="button" className="btn primary fit" disabled={busy || !paste.trim()} onClick={() => void send("pasted.tsv", textToBase64(paste))}>
        Import pasted rows
      </button>
      {warnings.length > 0 && (
        <ul className="invoice-warnings">
          {warnings.slice(0, 8).map(w => <li key={w}>{w}</li>)}
          {warnings.length > 8 && <li>…and {warnings.length - 8} more.</li>}
        </ul>
      )}
    </div>
  );
}

/** Colours of the layout drawings, as on the documents: SALES uses the model's palette, VENDOR teal. */
function thumbColors(mode: InvoiceMode, layout: DocLayout): { accent: string; soft: string; colorName?: string } {
  if (mode === "to") return { accent: "#0F766E", soft: "#F0FDFA" };
  const p = modelPalette(layout);
  return { accent: `#${p.accent}`, soft: `#${p.soft}`, colorName: p.name };
}

/** Company selected by default in SALES (Our Company and Bill To) when it is in the list. */
const DEFAULT_COMPANY = "stringfintechhkltd";
const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/gu, "");
const preferredId = (parties: InvoiceParty[]): number | null =>
  (parties.find(p => nameKey(p.name) === DEFAULT_COMPANY) ?? parties[0])?.id ?? null;

/** Document model of an Our Company profile: dropdown, drawing of the selected model, sample downloads. */
function ModelPicker({ value, onPick, mode, senderId, disabled }: {
  value: DocLayout; onPick: (layout: DocLayout) => void; mode: InvoiceMode; senderId?: number; disabled?: boolean;
}) {
  return (
    <div className="model-picker">
      <div className="stack">
        <select value={value} disabled={disabled} onChange={e => onPick(e.target.value as DocLayout)} aria-label="Document Model">
          {DOC_LAYOUTS.map(l => <option key={l.id} value={l.id}>{l.id === "classic" ? "Classic" : l.name}</option>)}
        </select>
        <span className="inline layout-samples">
          <button type="button" className="link-btn"
            onClick={() => download(`/api/invoices/layout-preview?mode=from&layout=${value}${senderId ? `&senderId=${senderId}` : ""}`)}>
            Sample invoice
          </button>
        </span>
      </div>
      <LayoutThumb layout={value} {...thumbColors(mode, value)} />
    </div>
  );
}

function PartyPicker({ kind, parties, value, onChange, reload, notify, minimal = false, mode = "from", saved, letterheads = {}, onListChange }: {
  kind: InvoicePartyKind; parties: InvoiceParty[]; value: number | null;
  onChange: (id: number) => void; reload: () => Promise<void>; notify: Notify;
  /** After profiles are removed (×, Clear, Remove) or a list is uploaded: the page resets and re-reads its payments file. */
  onListChange?: (change: "removed" | "imported") => void;
  /** Dropdown + Edit only (no Add, no bulk import). */
  minimal?: boolean;
  /** Tab this picker is on (colours of the model drawing). */
  mode?: InvoiceMode;
  /** The last uploaded list of this kind (from the server, so its × survives a page reload). */
  saved?: UploadedList;
  /** Our Company id → uploaded letterhead file name. */
  letterheads?: Record<number, string>;
}) {
  const [edit, setEdit] = useState<Partial<InvoiceParty> | null>(null);
  const [bulk, setBulk] = useState(false);
  const [busy, setBusy] = useState(false);
  const text = PARTY_TEXT[kind];
  const listFile: Uploaded | null = saved ? { name: saved.name, detail: importDetail(saved, text.plural), ids: saved.ids } : null;
  const current = parties.find(p => p.id === value) ?? null;

  async function pickLogo(file: File | undefined) {
    if (!file) return;
    if (!/^image\/(png|jpeg)$/u.test(file.type)) return notify("error", "Logo must be a PNG or JPEG image.");
    if (file.size > 1024 * 1024) return notify("error", "Logo must be 1 MB or smaller.");
    try {
      const logo = await readFile(file);
      setEdit(e => ({ ...e, logo }));
    } catch (err) {
      notify("error", (err as Error).message);
    }
  }

  async function save() {
    if (!edit) return;
    setBusy(true);
    try {
      const saved = await api<InvoiceParty>("/api/invoices/parties", "POST", {
        id: edit.id, kind, name: edit.name ?? "", address: edit.address ?? "", contact: edit.contact ?? "", logo: edit.logo ?? null,
        ...(kind === "sender" ? { layout: edit.layout ?? "classic" } : { prefix: edit.prefix ?? "" }),
      });
      await reload();
      onChange(saved.id);
      setEdit(null);
      notify("ok", `${text.title} saved.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** Main-screen Document Model: saves the selected company's model straight away. */
  async function setModel(layout: DocLayout) {
    if (!current || layout === current.layout) return;
    setBusy(true);
    try {
      await api<InvoiceParty>("/api/invoices/parties", "POST", {
        id: current.id, kind, name: current.name, address: current.address, contact: current.contact, logo: current.logo ?? null, layout,
      });
      await reload();
      notify("ok", `${current.name} now uses ${layout === "classic" ? "Classic" : DOC_LAYOUTS.find(l => l.id === layout)?.name} for its documents.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!edit?.id || !await confirmAction(`Remove "${edit.name}" from the ${text.title} list? Past invoices are kept.`)) return;
    setBusy(true);
    try {
      await api(`/api/invoices/parties/${edit.id}`, "DELETE");
      await reload();
      setEdit(null);
      onListChange?.("removed");
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** Clear companies: removes every saved company except STRING FINTECH HK LTD. (else the selected one), with their wallet links. */
  async function clearAll() {
    const keep = kind === "vendor" ? null : (parties.find(p => nameKey(p.name) === DEFAULT_COMPANY) ?? current);
    const ids = parties.filter(p => p.id !== keep?.id).map(p => p.id);
    if (!ids.length) return;
    if (!await confirmAction(`Remove ${ids.length} ${text.plural} from the ${text.title} list, with their wallet links? ${keep ? `"${keep.name}" is kept. ` : ""}Past invoices are kept.`)) return;
    setBusy(true);
    try {
      const r = await api<{ removed: number; kept: number; unlinked: number }>("/api/invoices/parties/remove", "POST", { kind, ids });
      await reload();
      onListChange?.("removed");
      notify("ok", `Removed ${r.removed} ${text.plural}${r.unlinked ? ` and ${r.unlinked} wallet link${r.unlinked === 1 ? "" : "s"}` : ""}.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** Classic letterhead (.docx) of the selected company. */
  async function uploadLetterhead(file: File | undefined) {
    if (!file || !current) return;
    if (!/.docx$/iu.test(file.name)) return notify("error", "The letterhead must be a Word .docx file (not .doc or PDF).");
    if (file.size > 5 * 1024 * 1024) return notify("error", "The letterhead must be 5 MB or smaller.");
    setBusy(true);
    try {
      const data = (await readFile(file)).replace(/^data:[^,]*,/u, "");
      await api(`/api/invoices/parties/${current.id}/letterhead`, "POST", { fileName: file.name, data });
      await reload();
      notify("ok", `Letterhead saved: ${current.name}'s Classic invoices now use the header and footer of ${file.name}.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function removeLetterhead() {
    if (!current || !await confirmAction(`Remove the letterhead of ${current.name}? Its Classic invoices go back to the default Classic header and footer. Past invoices are kept.`)) return;
    setBusy(true);
    try {
      await api(`/api/invoices/parties/${current.id}/letterhead`, "DELETE");
      await reload();
      notify("ok", "Letterhead removed.");
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** × on the uploaded list: removes the profiles that file saved, so a new list can replace it. */
  async function removeList() {
    if (!listFile?.ids?.length) return;
    if (!await confirmAction(`Remove the ${listFile.ids.length} ${text.plural} saved from ${listFile.name}, with their wallet links? Past invoices are kept.`)) return;
    setBusy(true);
    try {
      const r = await api<{ removed: number; kept: number; unlinked: number }>("/api/invoices/parties/remove", "POST", { kind, ids: listFile.ids });
      await reload();
      onListChange?.("removed");
      notify("ok", `Removed ${r.removed} ${text.plural}${r.unlinked ? ` and ${r.unlinked} wallet link${r.unlinked === 1 ? "" : "s"}` : ""}${r.kept ? ` (kept ${r.kept}: STRING FINTECH HK LTD. and at least one profile always stay)` : ""}.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <Field label={text.title}>
        <div className="inline">
          <select value={value ?? ""} onChange={e => onChange(Number(e.target.value))}>
            {parties.map(p => <option key={p.id} value={p.id}>{partyLabel(p)}</option>)}
          </select>
          <button type="button" className="btn secondary" disabled={!current} onClick={() => current && setEdit({ ...current })}>Edit</button>
          {!minimal && <button type="button" className="btn secondary" onClick={() => { setBulk(false); setEdit({ name: "", address: "", contact: "", logo: null }); }}>Add</button>}
        </div>
      </Field>
      {!minimal && (kind === "sender" || kind === "client") && (
        <div className="inline wrap">
          <button type="button" className="btn secondary" aria-expanded={bulk} onClick={() => { setEdit(null); setBulk(!bulk); }}>
            {bulk ? "Close upload" : kind === "sender" ? "⇪ Upload Companies Excel" : "⇪ Upload Bill To Excel"}
          </button>
          <button type="button" className="btn ghost" disabled={busy || parties.length <= 1} onClick={() => void clearAll()}>
            Clear {text.plural}…
          </button>
        </div>
      )}
      {!minimal && kind === "vendor" && (
        <button type="button" className="link-btn fit" aria-expanded={bulk} onClick={() => { setEdit(null); setBulk(!bulk); }}>
          {bulk ? "Close bulk import" : `⇪ Bulk import ${text.plural} (Excel / CSV / paste)`}
        </button>
      )}
      {listFile && <FileChip file={listFile} disabled={busy} removeLabel={`Remove this list's ${text.plural}`} onRemove={() => void removeList()} />}
      {bulk && <BulkImport kind={kind} reload={reload} notify={notify} onDone={() => setBulk(false)} onImported={() => onListChange?.("imported")} />}
      {current && !edit && !bulk && (
        <div className="party-preview">
          {current.logo && <img src={current.logo} alt="" />}
          <div>
            <strong>{current.name}</strong>
            {current.address && <div>{current.address}</div>}
            {current.contact && <div>{current.contact}</div>}
          </div>
        </div>
      )}
      {kind === "sender" && current && !edit && !bulk && (
        <Field label="Document Model (every invoice and voucher this company issues)">
          <ModelPicker value={current.layout ?? "classic"} onPick={l => void setModel(l)} mode={mode} senderId={current.id} disabled={busy} />
        </Field>
      )}
      {kind === "sender" && current && !edit && !bulk && !minimal && (
        <Field label="Classic letterhead (.docx): its header (logo, company details) and footer go on Classic invoices; the invoice body stays the Classic design">
          <div className="inline wrap">
            {letterheads[current.id]
              ? <FileChip file={{ name: letterheads[current.id], detail: (current.layout ?? "classic") === "classic" ? "used for Classic" : "used when the model is Classic" }}
                  disabled={busy} removeLabel="Remove this letterhead" onRemove={() => void removeLetterhead()} />
              : <span className="muted small">None — Classic uses the default String Fintech header, logo and footer.</span>}
            <label className="btn secondary file-btn">
              {busy ? "Saving…" : letterheads[current.id] ? "Replace letterhead" : "⇪ Upload Classic Letterhead (.docx)"}
              <input type="file" accept=".docx" hidden disabled={busy}
                onChange={e => { void uploadLetterhead(e.target.files?.[0]); e.target.value = ""; }} />
            </label>
          </div>
        </Field>
      )}
      {edit && (
        <div className="party-edit">
          <Field label={text.name}><input value={edit.name ?? ""} onChange={e => setEdit({ ...edit, name: e.target.value })} maxLength={200} /></Field>
          <Field label="Address"><textarea rows={2} value={edit.address ?? ""} onChange={e => setEdit({ ...edit, address: e.target.value })} maxLength={500} /></Field>
          <Field label="Contact (email / phone)"><input value={edit.contact ?? ""} onChange={e => setEdit({ ...edit, contact: e.target.value })} maxLength={200} /></Field>
          {kind !== "sender" && (
            <Field label="Shortcut for numbers (e.g. IDMG → IDMG-001; blank = default numbering)">
              <input value={edit.prefix ?? ""} onChange={e => setEdit({ ...edit, prefix: cleanPrefix(e.target.value) })} maxLength={12} placeholder="IDMG" />
            </Field>
          )}
          {kind === "sender" && (
            <Field label="Document Model (every invoice and voucher this company issues)">
              <ModelPicker value={edit.layout ?? "classic"} onPick={l => setEdit({ ...edit, layout: l })} mode={mode} senderId={edit.id} />
            </Field>
          )}
          <Field label="Logo (PNG or JPEG, up to 1 MB)">
            <div className="inline logo-pick">
              {edit.logo && <img src={edit.logo} alt="" />}
              <input type="file" accept="image/png,image/jpeg" onChange={e => void pickLogo(e.target.files?.[0])} />
              {edit.logo && <button type="button" className="btn ghost small" onClick={() => setEdit({ ...edit, logo: null })}>No logo</button>}
            </div>
          </Field>
          <div className="inline">
            <button type="button" className="btn primary" disabled={busy || !edit.name?.trim()} onClick={() => void save()}>Save</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
            {edit.id && <button type="button" className="btn danger push-right" disabled={busy} onClick={() => void remove()}>Remove</button>}
          </div>
        </div>
      )}
    </div>
  );
}

function WalletManager({ wallets, primary, companies, companyId, reload, notify }: {
  wallets: InvoiceWallet[]; primary: Record<number, number>; companies: InvoiceParty[]; companyId: number | null; reload: () => Promise<void>; notify: Notify;
}) {
  const [edit, setEdit] = useState<Partial<InvoiceWallet> | null>(null);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState<number | null>(null);
  // Only Our Company wallets are listed (client wallets from payments files stay out of the way), grouped by company.
  const order = new Map(companies.map((c, i) => [c.id, i]));
  const owned = wallets.filter(w => w.partyId != null && order.has(w.partyId))
    .sort((a, b) => order.get(a.partyId!)! - order.get(b.partyId!)! || a.id - b.id);
  const ofCompany = owned.filter(w => w.partyId === companyId);
  const current = owned.find(w => w.id === pick)
    ?? ofCompany.find(w => w.id === primary[companyId ?? 0]) ?? ofCompany[0] ?? owned[0] ?? null;
  const ownerName = (w: InvoiceWallet) => companies.find(c => c.id === w.partyId)?.name ?? "";
  const isPrimary = (w: InvoiceWallet) => w.partyId != null && primary[w.partyId] === w.id;
  // Another Our Company chosen above: show its wallet.
  useEffect(() => { setPick(null); }, [companyId]);

  async function choose(id: number) {
    setPick(id);
    setBusy(true);
    try {
      const w = await api<InvoiceWallet>(`/api/invoices/wallets/${id}/primary`, "POST");
      await reload();
      notify("ok", `${w.label} ${w.address.slice(0, 6)}… now prints on ${ownerName(w)}'s invoices.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!edit) return;
    setBusy(true);
    try {
      const saved = await api<InvoiceWallet>("/api/invoices/wallets", "POST", { id: edit.id, label: edit.label ?? "", address: edit.address ?? "", partyId: edit.partyId ?? null });
      await reload();
      if (saved?.id) setPick(saved.id);
      setEdit(null);
      notify("ok", `Wallet saved — it now prints on ${ownerName(saved)}'s invoices.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(w: InvoiceWallet) {
    if (!await confirmAction(`Remove the ${w.label} wallet ${w.address}? Past invoices are kept.`)) return;
    try {
      await api(`/api/invoices/wallets/${w.id}`, "DELETE");
      await reload();
      setPick(null);
    } catch (err) {
      notify("error", (err as Error).message);
    }
  }

  return (
    <div className="stack">
      <span className="field-label">Payment wallets ({owned.length})</span>
      <div className="wallet-pick">
        {owned.length > 0 ? (
          <select aria-label="Payment wallet" value={current?.id ?? ""} disabled={busy} onChange={e => void choose(Number(e.target.value))}>
            {owned.map(w => <option key={w.id} value={w.id}>{isPrimary(w) ? "★ " : ""}{walletOptionLabel(w, companies)}</option>)}
          </select>
        ) : <span className="muted small">No company wallets saved yet.</span>}
        {current && <button type="button" className="btn ghost small" disabled={busy || !!edit} onClick={() => setEdit({ ...current })}>Edit</button>}
        {current && <button type="button" className="btn ghost small danger-text" disabled={busy || !!edit} onClick={() => void remove(current)}>Remove</button>}
        {!edit && <button type="button" className="btn secondary small" onClick={() => setEdit({ label: "", address: "", partyId: companyId })}>＋ Add wallet</button>}
      </div>
      {current && (
        <code className="wallet-full">
          {ownerName(current)} · {current.label}: {current.address}
          {isPrimary(current) ? " · ★ prints on its invoices" : ""}
        </code>
      )}
      {edit && (
        <div className="party-edit">
          <Field label="Company (receives payments on this wallet)">
            <select aria-label="Wallet company" value={edit.partyId ?? ""} onChange={e => setEdit({ ...edit, partyId: e.target.value ? Number(e.target.value) : null })}>
              {edit.partyId == null && <option value="">— Choose the company —</option>}
              {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <div className="row2">
            <Field label="Network / coin"><input value={edit.label ?? ""} placeholder="SOL" onChange={e => setEdit({ ...edit, label: e.target.value })} maxLength={40} /></Field>
            <Field label="Address"><input value={edit.address ?? ""} onChange={e => setEdit({ ...edit, address: e.target.value })} maxLength={200} /></Field>
          </div>
          <div className="inline">
            <button type="button" className="btn primary" disabled={busy || edit.partyId == null || !edit.label?.trim() || !edit.address?.trim()} onClick={() => void save()}>Save wallet</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── FROM mode ───────────────────────── */

/** +1 Day / +1 Month choice; the selected one is filled with the accent colour. */
function StepToggle({ step, setStep }: { step: "day" | "month"; setStep: (s: "day" | "month") => void }) {
  return (
    <div className="seg strong" role="radiogroup" aria-label="Date step">
      <button type="button" role="radio" aria-checked={step === "day"} className={step === "day" ? "on" : ""} onClick={() => setStep("day")}>+1 Day</button>
      <button type="button" role="radio" aria-checked={step === "month"} className={step === "month" ? "on" : ""} onClick={() => setStep("month")}>+1 Month</button>
    </div>
  );
}

function FromMode({ setup, reload, notify }: { setup: InvoiceSetup; reload: () => Promise<void>; notify: Notify }) {
  const senders = setup.parties.sender;
  const clients = setup.parties.client;
  const [senderId, setSenderId] = useState<number | null>(() => preferredId(senders));
  const [clientId, setClientId] = useState<number | null>(() => preferredId(clients));
  const [step, setStep] = useState<"day" | "month">("day");
  /** Numbering for clients without a shortcut. */
  const [firstNumber, setFirstNumber] = useState("INV-0001");
  const [rows, setRows] = useState<FromRow[]>(() => [{
    number: numberRows([null], prefixLookup(senders, preferredId(senders)), setup.counters.from, "INV-0001", true)[0],
    date: today(), description: "Advertising Services", amount: "", walletId: setup.wallets[0]?.id ?? null,
  }]);
  const [busy, setBusy] = useState(false);

  /** Numbers follow each row's Our Company (the issuer): its shortcut sequence (continuing from history) or the default numbering. */
  const renumber = useCallback((rs: FromRow[], from: number | null = senderId, first: string = firstNumber) => {
    const nums = numberRows(rs.map(r => r.senderId ?? null), prefixLookup(senders, from), setup.counters.from, first, true);
    return rs.map((r, i) => (r.number === nums[i] ? r : { ...r, number: nums[i] }));
  }, [senders, senderId, firstNumber, setup.counters.from]);

  // Counters move on after every Generate (and profiles may get a new shortcut): keep the numbers current.
  useEffect(() => { setRows(rs => renumber(rs)); }, [setup]);

  // A removed profile or wallet falls back to the first one left.
  useEffect(() => {
    if (!senders.some(p => p.id === senderId)) setSenderId(preferredId(senders));
    if (!clients.some(p => p.id === clientId)) setClientId(preferredId(clients));
    const ids = new Set(setup.wallets.map(w => w.id));
    const clientIds = new Set(clients.map(c => c.id));
    const senderIds = new Set(senders.map(s => s.id));
    const stale = (r: FromRow) => (r.walletId != null && !ids.has(r.walletId)) || (r.clientId != null && !clientIds.has(r.clientId))
      || (r.senderId != null && !senderIds.has(r.senderId));
    setRows(rs => rs.some(stale) ? rs.map(r => (stale(r) ? {
      ...r,
      walletId: r.walletId != null && !ids.has(r.walletId) ? setup.wallets[0]?.id ?? null : r.walletId,
      clientId: r.clientId != null && !clientIds.has(r.clientId) ? null : r.clientId,
      senderId: r.senderId != null && !senderIds.has(r.senderId) ? null : r.senderId,
    } : r)) : rs);
  }, [senders, clients, senderId, clientId, setup.wallets]);

  const [warnings, setWarnings] = useState<string[]>([]);
  const [salesFile, setSalesFile] = useState<Uploaded | null>(null);
  const [combine, setCombine] = useState(true);

  /** SALES sheet → replaces the table. Blank numbers/dates continue from the first row's number/date and the +1 Day/Month choice. */
  /** The loaded payments file: read again when Our Company / Bill To lists change. */
  const salesUpload = useRef<File | null>(null);
  async function upload(file: File | undefined, page: { senderId: number | null; clientId: number | null } = { senderId, clientId }, refreshed = false) {
    if (!file) return;
    if (file.size > MAX_UPLOAD) return notify("error", "The file must be 18 MB or smaller.");
    salesUpload.current = file;
    setBusy(true);
    try {
      const data = (await readFile(file)).replace(/^data:[^,]*,/u, "");
      const first = rows[0];
      const r = await api<{ rows: FromRow[]; remembered: number; rememberedIssuer: number; warnings: string[] }>("/api/invoices/parse-sales", "POST", {
        fileName: file.name, data, firstNumber, startDate: first?.date ?? "", step, description: first?.description ?? "", combine,
        clientId: page.clientId, senderId: page.senderId,
      });
      const defaultWallet = setup.wallets[0]?.id ?? null;
      setRows(r.rows.map(x => ({ ...x, walletId: x.walletId ?? defaultWallet })));
      setWarnings(r.warnings);
      setSalesFile({ name: file.name, detail: `${r.rows.length} invoice${r.rows.length === 1 ? "" : "s"}${r.remembered ? ` · ${r.remembered} by remembered wallet` : ""}${r.rememberedIssuer ? ` · ${r.rememberedIssuer} with remembered Our Company` : ""}` });
      await reload(); // new wallets from the sheet
      notify("ok", refreshed
        ? `Preview refreshed: ${r.rows.length} invoice row${r.rows.length === 1 ? "" : "s"} from ${file.name} re-read with the current Our Company / Bill To lists.`
        : `${r.rows.length} invoice row${r.rows.length === 1 ? "" : "s"} loaded from ${file.name}.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** × on the payments file: back to one empty row, ready for a new file. */
  function removeSalesFile() {
    salesUpload.current = null;
    setSalesFile(null);
    setWarnings([]);
    setRows(renumber([{ number: "", date: today(), description: rows[0]?.description || "Advertising Services", amount: "", walletId: setup.wallets[0]?.id ?? null }]));
  }

  const next = (r: FromRow): FromRow => {
    const { linkedTo: _l, senderLinked: _s, lines: _x, ...rest } = r;
    return { ...rest, date: isIsoDate(r.date) ? (step === "day" ? addDays(r.date, 1) : addMonths(r.date, 1)) : r.date };
  };

  function addRows(count: number) {
    setRows(rs => {
      const out = [...rs];
      for (let i = 0; i < count && out.length < 500; i++) out.push(next(out[out.length - 1]));
      return renumber(out);
    });
  }

  const set = (i: number, patch: Partial<FromRow>) => setRows(rs => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  /** Line 1 is the invoice's description; lines 2+ keep their own. */
  const setLine = (i: number, line: number, text: string) => setRows(rs => rs.map((r, j) => (j !== i ? r : {
    ...r,
    description: line === 0 ? text : r.description,
    ...(line === 0 ? { descFrom: undefined, descEdited: true } : {}),
    lines: r.lines?.map((l, k) => (k === line ? { ...l, description: text, from: undefined } : l)),
  })));
  // Lines 2+ still without a description take the saved Descriptions list in turn — also right after a
  // Descriptions file is uploaded with this table already loaded. Lines that have one are left alone.
  const descriptionIds = setup.descriptions.map(d => d.id).join(",");
  useEffect(() => {
    if (!setup.descriptions.length) return;
    setRows(rs => {
      const next = descriptionRotor(setup.descriptions.map(d => d.text));
      let changed = false;
      const out = rs.map(r => {
        let row = r;
        // Line 1 still on "Advertising Services" (the list was empty on upload, or a new row) and not changed by hand.
        const firstIsDefault = !r.descEdited && (r.descFrom === "default" || (r.descFrom === undefined && (!r.description.trim() || r.description === DEFAULT_DESCRIPTION)));
        if (firstIsDefault) {
          const text = next();
          if (text) {
            row = { ...row, description: text, descFrom: "list", ...(row.lines ? { lines: row.lines.map((l, k) => (k === 0 ? { ...l, description: text, from: "list" as const } : l)) } : {}) };
            changed = true;
          }
        }
        if ((row.lines?.length ?? 0) > 1 && row.lines!.some((l, k) => k > 0 && !(l.description ?? "").trim())) {
          row = { ...row, lines: fillBlankLines(row.lines!, next) };
          changed = true;
        }
        return row;
      });
      return changed ? out : rs;
    });
  }, [descriptionIds]); // eslint-disable-line react-hooks/exhaustive-deps
  const salesLines = (r: FromRow): InvoiceLine[] => (r.lines ?? []).map((l, k) => (k === 0 ? { ...l, description: r.description } : l));
  const missing = missingLines(rows.filter(r => (r.lines?.length ?? 0) > 1).map(salesLines));
  const extraLines = rows.reduce((n, r) => n + Math.max(0, (r.lines?.length ?? 0) - 1), 0);
  const setAllLines = (text: string) => setRows(rs => rs.map(r => ((r.lines?.length ?? 0) > 1
    ? { ...r, lines: r.lines!.map((l, k) => (k ? { ...l, description: text, from: undefined } : l)) } : r)));
  const setClient = (i: number, id: number | null) => setRows(rs => renumber(rs.map((r, j) => (j === i ? { ...r, clientId: id } : r))));
  const changeBillTo = (id: number) => setClientId(id);
  // × / Clear / Remove under Our Company or Bill To: that side goes back to STRING FINTECH HK LTD. and a loaded
  // payments file is read again, so no removed company or wallet link stays in the preview. A new list re-reads it too.
  const [listChange, setListChange] = useState<{ side: "sender" | "client"; change: "removed" | "imported" } | null>(null);
  useEffect(() => {
    if (!listChange) return;
    setListChange(null);
    const from = listChange.change === "removed" && listChange.side === "sender" ? preferredId(senders) : senderId;
    const to = listChange.change === "removed" && listChange.side === "client" ? preferredId(clients) : clientId;
    if (from !== senderId) changeFrom(from);
    if (to !== clientId) setClientId(to);
    if (salesUpload.current) void upload(salesUpload.current, { senderId: from, clientId: to }, true);
  }, [listChange]); // eslint-disable-line react-hooks/exhaustive-deps -- runs once per list change, with the reloaded lists
  const changeFirst = (v: string) => { setFirstNumber(v); setRows(rs => renumber(rs, senderId, v)); };
  const changeFrom = (id: number | null) => { setSenderId(id); setRows(rs => renumber(rs, id)); };
  const setRowSender = (i: number, id: number | null) => setRows(rs => renumber(rs.map((r, j) => (j === i ? { ...r, senderId: id } : r))));

  async function generate() {
    if (!senderId || !clientId) return notify("error", "Pick Our Company and Bill To first.");
    setBusy(true);
    try {
      const r = await api<Generated>("/api/invoices/generate", "POST", { mode: "from", senderId, clientId, rows });
      downloadResult(r);
      await reload();
      notify("ok", r.invoices.length === 1 ? `Invoice ${r.invoices[0].number} created.` : `${r.invoices.length} invoices created (zip).`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const total = sum(rows.map(r => r.amount));
  const descriptions = setup.descriptions;
  const defaultClient = clients.find(c => c.id === clientId) ?? null;

  return (
    <div className="form-grid">
      <Card title="From / Bill To" icon="✉">
        <PartyPicker kind="sender" parties={senders} value={senderId} onChange={changeFrom} reload={reload} notify={notify} saved={setup.lists?.sender} letterheads={setup.letterheads ?? {}}
          onListChange={change => setListChange({ side: "sender", change })} />
        <PartyPicker kind="client" parties={clients} value={clientId} onChange={changeBillTo} reload={reload} notify={notify} saved={setup.lists?.client}
          onListChange={change => setListChange({ side: "client", change })} />
      </Card>
      <Card title="Payment wallet" icon="◈">
        <WalletManager wallets={setup.wallets} primary={setup.primaryWallets ?? {}} companies={senders} companyId={senderId} reload={reload} notify={notify} />
        <p className="muted small">
          Only Our Company wallets are listed. The ★ wallet — the one you last added, edited or selected here for a company — prints
          under Wallet Details on all of that company&apos;s invoices. Without one, the company&apos;s wallet on the payment&apos;s network prints. The
          payments file&apos;s wallet still picks the Bill To client; an Our Company with no wallet at all prints the payment&apos;s wallet.
        </p>
      </Card>
      <Card title="Upload invoices" icon="⇪">
        <p className="muted small">
          Excel (.xlsx) or CSV. Only these header columns are read — every other column is ignored:{" "}
          <b>Date</b> (or <b>Date(UTC)</b>), <b>Amount</b>, <b>Wallet Address</b> (or <b>Payment Wallet</b> / <b>Address</b>), and optionally <b>Description</b>. A wallet used before is billed to the
          same client again and continues that client&rsquo;s numbers (e.g. IDMG-003 after IDMG-002); a new wallet goes to the{" "}
          <b>Bill To</b> selected above ({defaultClient?.name ?? "—"}). Line 1 is &ldquo;{DEFAULT_DESCRIPTION}&rdquo;; with several
          payments on a date, each payment is its own line and lines 2+ get the default from <b>Descriptions</b>.
        </p>
        <label className="check-row">
          <input type="checkbox" checked={combine} onChange={e => setCombine(e.target.checked)} />
          <span>Same wallet, same date — <b>one invoice</b> (one line per payment); each wallet gets its own invoice</span>
        </label>
        <div className="inline wrap">
          <label className="btn secondary file-btn">
            {busy ? "Reading…" : "Upload Excel / CSV"}
            <input type="file" accept=".xlsx,.csv,.tsv,.txt" hidden disabled={busy}
              onChange={e => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
          </label>
          {salesFile && <FileChip file={salesFile} disabled={busy} removeLabel="Remove file and clear the table" onRemove={removeSalesFile} />}
          <button type="button" className="btn ghost" onClick={() => download("/api/invoices/sample-sales.xlsx")}>Download Sample Excel</button>
        </div>
        {warnings.length > 0 && (
          <ul className="invoice-warnings">
            {warnings.slice(0, 8).map(w => <li key={w}>{w}</li>)}
            {warnings.length > 8 && <li>…and {warnings.length - 8} more.</li>}
          </ul>
        )}
      </Card>
      <DescriptionsCard descriptions={descriptions} lineDefault={setup.lineDefault} reload={reload} notify={notify} saved={setup.descriptionsFile} />
      <Card title={`Invoices (${rows.length})`} icon="▤" className="wide">
        <DescriptionOptions descriptions={descriptions} />
        <SetAllLines descriptions={descriptions} initial={setup.lineDefault} count={extraLines} onApply={setAllLines} />
        <div className="inline invoice-tools">
          <span className="field-label">New rows add</span>
          <StepToggle step={step} setStep={setStep} />
          <span className="field-label push-right">Without a shortcut, numbers start at</span>
          <input className="number-start" value={firstNumber} maxLength={80} onChange={e => changeFirst(e.target.value)} />
        </div>
        <div className="invoice-table">
          <table>
            <thead>
              <tr><th>#</th><th>Our Company</th><th>Bill To</th><th>Invoice Number</th><th>Date</th><th>Description</th><th>Amount (USD)</th><th>Payment Wallet</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const multi = (r.lines?.length ?? 0) > 1;
                const need = multi ? missingLines([salesLines(r)]) : 0;
                return [
                <tr key={i} className={multi ? "has-lines" : undefined}>
                  <td className="muted">{i + 1}</td>
                  <td><IssuerCell senders={senders} pageId={senderId} value={r.senderId} linked={r.senderLinked} onChange={id => setRowSender(i, id)} /></td>
                  <td>
                    <div className="party-cell">
                      <select value={r.clientId && r.clientId !== clientId ? r.clientId : ""} onChange={e => setClient(i, e.target.value ? Number(e.target.value) : null)}>
                        <option value="">{defaultClient ? `${partyLabel(defaultClient)} (default)` : "— default —"}</option>
                        {clients.filter(c => c.id !== clientId).map(c => <option key={c.id} value={c.id}>{partyLabel(c)}</option>)}
                      </select>
                      {r.linkedTo !== undefined && <LinkTag linkedTo={r.linkedTo} partyId={r.clientId ?? clientId} />}
                    </div>
                  </td>
                  <td><input value={r.number} onChange={e => set(i, { number: e.target.value })} maxLength={80} /></td>
                  <td><input type="date" value={r.date} onChange={e => set(i, { date: e.target.value })} /></td>
                  <td>
                    {multi
                      ? <span className={need ? "lines-note need" : "lines-note"}>{r.lines!.length} lines{need ? ` · ${need} to choose` : ""} ↓</span>
                      : <input className="wide-input" list={DESCRIPTION_OPTIONS} value={r.description} onChange={e => set(i, { description: e.target.value, descFrom: undefined, descEdited: true })} maxLength={500} />}
                    {!multi && r.descFrom && r.descFrom !== "default" && <span className={`line-from ${r.descFrom}`}>{LINE_FROM[r.descFrom]}</span>}
                  </td>
                  <td>
                    {multi
                      ? <span className="mono">{money(r.amount)}</span>
                      : <input inputMode="decimal" value={r.amount} placeholder="0.00" onChange={e => set(i, { amount: e.target.value })} maxLength={40} />}
                  </td>
                  <td>
                    <select value={r.walletId ?? ""} onChange={e => set(i, { walletId: e.target.value ? Number(e.target.value) : null })}>
                      <option value="">— none —</option>
                      {setup.wallets.map(w => <option key={w.id} value={w.id}>{walletOptionLabel(w, senders)}</option>)}
                    </select>
                    {(() => {
                      const row = setup.wallets.find(w => w.id === r.walletId) ?? null;
                      const from = r.senderId ?? senderId;
                      const printed = receivingWallet(setup.wallets, from, row, from == null ? null : setup.primaryWallets?.[from]);
                      return printed && printed.id !== row?.id
                        ? <div className="muted small" title={printed.address}>Prints: {walletOptionLabel(printed, senders)}</div> : null;
                    })()}
                  </td>
                  <td>
                    <button type="button" className="btn ghost small" disabled={rows.length === 1} aria-label={`Remove row ${i + 1}`}
                      onClick={() => setRows(rs => renumber(rs.filter((_, j) => j !== i)))}>✕</button>
                  </td>
                </tr>,
                multi && (
                  <tr key={`${i}-lines`} className="lines-row">
                    <td />
                    <td colSpan={8}>
                      <LinesEditor lines={salesLines(r)} descriptions={descriptions} currency="USD" onDescription={(line, text) => setLine(i, line, text)} />
                    </td>
                  </tr>
                ),
                ];
              })}
            </tbody>
            <tfoot>
              <tr><td colSpan={6} className="right">TOTAL</td><td className="mono">USD {money(total)}</td><td colSpan={2} /></tr>
            </tfoot>
          </table>
        </div>
        <div className="inline">
          <button type="button" className="btn secondary" disabled={rows.length >= 500} onClick={() => addRows(1)}>＋ Add row</button>
          <button type="button" className="btn secondary" disabled={rows.length >= 500} onClick={() => addRows(5)}>＋ Add 5 rows</button>
          {missing > 0 && <span className="lines-note need push-right">Choose a description for {missing} line{missing === 1 ? "" : "s"} to generate</span>}
          <button type="button" className={`btn primary${missing ? "" : " push-right"}`} disabled={busy || missing > 0} onClick={() => void generate()}>
            {busy ? "Generating…" : rows.length === 1 ? "Generate invoice (.docx)" : `Generate ${rows.length} invoices (.zip)`}
          </button>
        </div>
      </Card>
    </div>
  );
}

/* ───────────────────────── Descriptions (lines 2+) ───────────────────────── */

const DESCRIPTION_OPTIONS = "invoice-description-options";

/** Suggestions for line 1 (typed or picked): Advertising Services + the uploaded list. */
function DescriptionOptions({ descriptions }: { descriptions: InvoiceDescription[] }) {
  return (
    <datalist id={DESCRIPTION_OPTIONS}>
      <option value={DEFAULT_DESCRIPTION} />
      {descriptions.filter(d => d.text !== DEFAULT_DESCRIPTION).map(d => <option key={d.id} value={d.text} />)}
    </datalist>
  );
}

/** Lines 2+ without a description (Generate waits until there are none). */
const missingLines = (lists: { description?: string }[][]) => lists.reduce((n, ls) => n + ls.slice(1).filter(l => !(l.description ?? "").trim()).length, 0);

/** Descriptions Excel: upload (only the "Description" column), View list, Clear all, file chip with ×. */
function DescriptionsCard({ descriptions, lineDefault, reload, notify, saved }: {
  descriptions: InvoiceDescription[]; lineDefault: string; reload: () => Promise<void>; notify: Notify;
  /** The last uploaded Descriptions file, from the server (so its × is there after a reload). */
  saved?: UploadedDescriptions | null;
}) {
  const file: Uploaded | null = saved
    ? { name: saved.name, detail: `${saved.ids.length} description${saved.ids.length === 1 ? "" : "s"} · ${saved.added} added${saved.existing ? `, ${saved.existing} already saved` : ""}`, ids: saved.ids }
    : null;
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);

  async function run(job: () => Promise<void>) {
    setBusy(true);
    try {
      await job();
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const upload = (f: File) => run(async () => {
    const r = await api<{ added: number; existing: number; warnings: string[]; ids: number[] }>("/api/invoices/descriptions/import", "POST", await fileBody(f));
    await reload();
    notify("ok", `Descriptions: ${r.added} added${r.existing ? `, ${r.existing} already saved` : ""}${r.warnings.length ? ` (${r.warnings.length} skipped)` : ""}.`);
  });

  const removeFile = async () => {
    if (!file) return;
    const ids = file.ids ?? [];
    if (ids.length && !await confirmAction(`Remove the ${ids.length} descriptions saved from ${file.name}? Generated documents are not changed.`)) return;
    void run(async () => {
      if (ids.length) await api("/api/invoices/descriptions/remove", "POST", { ids });
      await reload();
      notify("ok", `Removed the descriptions from ${file.name}.`);
    });
  };

  const removeOne = (d: InvoiceDescription) => run(async () => {
    await api("/api/invoices/descriptions/remove", "POST", { ids: [d.id] });
    await reload();
  });

  const changeDefault = (text: string) => run(async () => {
    await api("/api/invoices/descriptions/default", "POST", { text });
    await reload();
    notify("ok", text ? `New uploads fill lines 2+ with "${text}".` : "Lines 2+ are left for you to choose.");
  });

  const clearAll = async () => {
    if (!await confirmAction(`Delete all ${descriptions.length} saved descriptions? Generated documents are not changed.`)) return;
    void run(async () => {
      await api("/api/invoices/descriptions", "DELETE");
      await reload();
      notify("ok", "Descriptions list cleared.");
    });
  };

  return (
    <Card title="Descriptions" icon="✎" className="descriptions-card">
      <div className="inline wrap">
        <FilePick label="Upload File" busy={busy} onFile={f => void upload(f)} />
        {file && <FileChip file={file} disabled={busy} removeLabel="Remove this file's descriptions" onRemove={removeFile} />}
      </div>
      <span className="muted small">
        Excel (.xlsx) or CSV with a <b>Description</b> column. Line 1 of every invoice and voucher is &ldquo;{DEFAULT_DESCRIPTION}&rdquo;.
        When a date has several payments, lines 2, 3… are filled from the payments file&rsquo;s own <b>Description</b> column if it has one,
        else from the description last used for that wallet (saved when you Generate), else the default below. Every line stays editable.
      </span>
      {descriptions.length > 0 && (
        <Field label="Lines 2+ default (filled on upload)">
          <select value={lineDefault} disabled={busy} onChange={e => void changeDefault(e.target.value)}>
            <option value="">— none (choose each line) —</option>
            {descriptions.map(d => <option key={d.id} value={d.text}>{d.text}</option>)}
          </select>
        </Field>
      )}
      <div className="inline wrap vendor-count">
        <span><b>{descriptions.length}</b> description{descriptions.length === 1 ? "" : "s"} saved</span>
        {descriptions.length > 0 && (
          <button type="button" className="link-btn" aria-expanded={show} onClick={() => setShow(!show)}>{show ? "Hide list" : "View list"}</button>
        )}
        {descriptions.length > 0 && (
          <button type="button" className="btn danger small push-right" disabled={busy} onClick={clearAll}>Clear all</button>
        )}
      </div>
      {show && descriptions.length > 0 && (
        <ul className="vendor-list">
          {descriptions.map(d => (
            <li key={d.id}>
              <div><strong>{d.text}</strong></div>
              <button type="button" className="btn ghost small" aria-label={`Delete ${d.text}`} disabled={busy} onClick={() => void removeOne(d)}>✕</button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

const LINE_FROM: Record<LineSource, string> = { file: "from file", wallet: "↺ remembered", default: "default", list: "from list" };

/** "Set all lines 2+ to [description] [Apply]" above the preview table. */
function SetAllLines({ descriptions, initial, count, onApply }: {
  descriptions: InvoiceDescription[]; initial: string; count: number; onApply: (text: string) => void;
}) {
  const [text, setText] = useState(initial);
  useEffect(() => { if (initial) setText(initial); }, [initial]);
  if (!count) return null;
  return (
    <div className="inline wrap set-all-lines">
      <span className="field-label">Set all lines 2+ ({count}) to</span>
      <select value={text} onChange={e => setText(e.target.value)} aria-label="Description for all lines 2+">
        <option value="">{descriptions.length ? "Choose description…" : "Upload a Descriptions list first"}</option>
        {descriptions.map(d => <option key={d.id} value={d.text}>{d.text}</option>)}
      </select>
      <button type="button" className="btn secondary small" disabled={!text} onClick={() => onApply(text)}>Apply to all</button>
    </div>
  );
}

/** Lines of one invoice / voucher: line 1 typed (default Advertising Services), lines 2+ picked from the Descriptions list. */
function LinesEditor({ lines, descriptions, currency, onDescription }: {
  lines: InvoiceLine[];
  descriptions: InvoiceDescription[];
  currency: string;
  onDescription: (line: number, text: string) => void;
}) {
  const total = sum(lines.map(l => l.amount));
  return (
    <table className="lines-table">
      <thead><tr><th>Line</th><th>Wallet</th><th>Description</th><th className="right">Amount ({currency})</th><th /></tr></thead>
      <tbody>
        {lines.map((l, j) => {
          const options = descriptions.map(d => d.text);
          if (l.description && !options.includes(l.description)) options.unshift(l.description);
          return (
            <tr key={j} className={j > 0 && !l.description.trim() ? "needs-pick" : undefined}>
              <td className="muted">{j + 1}</td>
              <td><code className="wallet-short" title={l.wallet}>{walletSummary([{ wallet: l.wallet ?? "", amount: "" }])}</code></td>
              <td>
                {j === 0 ? (
                  <input className="wide-input" list={DESCRIPTION_OPTIONS} value={l.description} maxLength={500} aria-label="Line 1 description"
                    placeholder={DEFAULT_DESCRIPTION} onChange={e => onDescription(0, e.target.value)} />
                ) : (
                  <select className="wide-input" value={l.description} aria-label={`Line ${j + 1} description`} onChange={e => onDescription(j, e.target.value)}>
                    <option value="">{descriptions.length ? "Choose description…" : "Upload a Descriptions list first"}</option>
                    {options.map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                )}
              </td>
              <td className="mono right">{money(l.amount)}</td>
              <td>{l.from && <span className={`line-from ${l.from}`}>{LINE_FROM[l.from]}</span>}</td>
            </tr>
          );
        })}
      </tbody>
      <tfoot><tr><td colSpan={3} className="right">Invoice total ({lines.length} lines)</td><td className="mono right">{money(total)}</td><td /></tr></tfoot>
    </table>
  );
}

/* ───────────────────────── VENDOR mode (payment vouchers) ───────────────────────── */

const VOUCHER = { title: "Payment Voucher", currency: "USDT", firstNumber: "PV-0001", description: "Advertising Services" };

/** Uploads an Excel/CSV file chosen in a hidden file input and returns its name + base64 body. */
async function fileBody(file: File): Promise<{ fileName: string; data: string }> {
  if (file.size > MAX_UPLOAD) throw new Error("The file must be 18 MB or smaller.");
  return { fileName: file.name, data: (await readFile(file)).replace(/^data:[^,]*,/u, "") };
}

function FilePick({ label, busy, onFile }: { label: string; busy: boolean; onFile: (f: File) => void }) {
  return (
    <label className={`btn primary file-btn${busy ? " disabled" : ""}`}>
      {busy ? "Reading…" : label}
      <input type="file" accept=".xlsx,.csv,.tsv,.txt" hidden disabled={busy}
        onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onFile(f); }} />
    </label>
  );
}

function ToMode({ setup, reload, notify }: { setup: InvoiceSetup; reload: () => Promise<void>; notify: Notify }) {
  const senders = setup.parties.sender;
  const vendors = setup.parties.vendor;
  const [companyId, setCompanyId] = useState<number | null>(senders[0]?.id ?? null);
  const [vendorId, setVendorId] = useState<number | null>(vendors[0]?.id ?? null);
  const [showVendors, setShowVendors] = useState(false);
  const [days, setDays] = useState<Day[]>([]);
  const [paymentsFile, setPaymentsFile] = useState<Uploaded | null>(null);
  const [vendorFile, setVendorFile] = useState<Uploaded | null>(null);
  const [busy, setBusy] = useState<"" | "vendors" | "payments" | "generate">("");
  /** Numbering for vendors without a shortcut. */
  const [firstNumber, setFirstNumber] = useState(VOUCHER.firstNumber);
  const [step, setStep] = useState<"day" | "month">("day");

  /** Numbers follow each voucher's vendor: its own shortcut sequence (continuing from history) or the default numbering. */
  const renumber = useCallback((ds: Day[], paidTo: number | null = vendorId, first: string = firstNumber) => {
    const nums = numberRows(ds.map(d => d.vendorId), prefixLookup(vendors, paidTo), setup.counters.to, first);
    return ds.map((d, i) => (d.number === nums[i] ? d : { ...d, number: nums[i] }));
  }, [vendors, vendorId, firstNumber, setup.counters.to]);

  // Counters move on after every Generate (and vendors may get a new shortcut): keep the numbers current.
  useEffect(() => { setDays(ds => renumber(ds)); }, [setup]);

  // A removed profile falls back to the first one left; preview rows pointing at a removed vendor use "Paid to".
  useEffect(() => {
    if (!senders.some(p => p.id === companyId)) setCompanyId(senders[0]?.id ?? null);
    if (!vendors.some(p => p.id === vendorId)) setVendorId(vendors[0]?.id ?? null);
    const ids = new Set(vendors.map(v => v.id));
    const senderIds = new Set(senders.map(s => s.id));
    const stale = (d: Day) => (d.vendorId != null && !ids.has(d.vendorId)) || (d.companyId != null && !senderIds.has(d.companyId));
    setDays(ds => ds.some(stale)
      ? ds.map(d => (stale(d) ? {
        ...d,
        vendorId: d.vendorId != null && !ids.has(d.vendorId) ? null : d.vendorId,
        companyId: d.companyId != null && !senderIds.has(d.companyId) ? null : d.companyId,
      } : d)) : ds);
  }, [senders, vendors, companyId, vendorId]);

  async function run<T>(what: typeof busy, job: () => Promise<T>): Promise<T | undefined> {
    setBusy(what);
    try {
      return await job();
    } catch (err) {
      notify("error", (err as Error).message);
      return undefined;
    } finally {
      setBusy("");
    }
  }

  const uploadVendors = (file: File) => run("vendors", async () => {
    const r = await api<ImportResult>("/api/invoices/parties/import", "POST", { kind: "vendor", ...(await fileBody(file)) });
    await reload();
    setVendorFile({ name: file.name, detail: importDetail(r, "vendors"), ids: r.ids });
    notify("ok", `Vendors: ${r.added} added, ${r.updated} updated${r.unchanged ? `, ${r.unchanged} unchanged` : ""}${r.warnings.length ? ` (${r.warnings.length} rows skipped)` : ""}.`);
  });

  /** × on the vendor list file: removes the vendors that file saved (generated vouchers are kept). */
  const removeVendorFile = async () => {
    if (!vendorFile) return;
    const ids = vendorFile.ids ?? [];
    if (ids.length && !await confirmAction(`Remove the ${ids.length} vendors saved from ${vendorFile.name}? Vouchers you already generated are kept.`)) return;
    void run("vendors", async () => {
      if (ids.length) await api("/api/invoices/parties/remove", "POST", { kind: "vendor", ids });
      await reload();
      setVendorFile(null);
      notify("ok", `Removed the vendors from ${vendorFile.name}.`);
    });
  };

  const clearVendors = async () => {
    if (!vendors.length || !await confirmAction(`Delete all ${vendors.length} saved vendors? Vouchers you already generated are kept.`)) return;
    void run("vendors", async () => {
      await api("/api/invoices/vendors", "DELETE");
      await reload();
      setVendorFile(null);
      notify("ok", "Vendor list cleared.");
    });
  };

  const removeVendor = async (v: InvoiceParty) => {
    if (!await confirmAction(`Delete vendor "${v.name}"?`)) return;
    void run("vendors", async () => {
      await api(`/api/invoices/parties/${v.id}`, "DELETE");
      await reload();
    });
  };

  const uploadPayments = (file: File) => run("payments", async () => {
    const r = await api<{ days: Day[]; rows: number; remembered: number; rememberedIssuer: number; warnings: string[] }>("/api/invoices/parse", "POST",
      { ...(await fileBody(file)), firstNumber, description: VOUCHER.description, vendorId });
    setDays(r.days.map(d => ({
      number: d.number, date: d.date, description: d.description, vendorId: d.vendorId, linkedTo: d.linkedTo ?? null, payments: d.payments,
      companyId: d.companyId ?? null, companyLinked: d.companyLinked ?? null,
    })));
    const skipped = r.warnings.filter(w => w.startsWith("Row ")).length;
    setPaymentsFile({ name: file.name, detail: `${r.rows} payment${r.rows === 1 ? "" : "s"} → ${r.days.length} voucher${r.days.length === 1 ? "" : "s"}`
      + `${r.remembered ? ` · ${r.remembered} by remembered wallet` : ""}${r.rememberedIssuer ? ` · ${r.rememberedIssuer} with remembered Our Company` : ""}${skipped ? ` · ${skipped} row${skipped === 1 ? "" : "s"} skipped` : ""}` });
  });

  const setDay = (i: number, patch: Partial<Day>) => setDays(ds => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const setDayVendor = (i: number, id: number | null) => setDays(ds => renumber(ds.map((d, j) => (j === i ? { ...d, vendorId: id } : d))));
  const changePaidTo = (id: number) => { setVendorId(id); setDays(ds => renumber(ds, id)); };
  const changeFirst = (v: string) => { setFirstNumber(v); setDays(ds => renumber(ds, vendorId, v)); };
  /** One-payment voucher (typed in, or uploaded with a single payment): its wallet and amount are edited in the table. */
  /** Line 1 is the voucher's description; lines 2+ are each payment's own. */
  const setLine = (i: number, line: number, text: string) => setDays(ds => ds.map((d, j) => (j !== i ? d : line === 0
    ? { ...d, description: text, payments: d.payments.map((p, k) => (k === 0 ? { ...p, from: undefined } : p)) }
    : { ...d, payments: d.payments.map((p, k) => (k === line ? { ...p, description: text, from: undefined } : p)) })));
  // Same as SALES: blank lines 2+ take the saved Descriptions list in turn.
  const descriptionIds = setup.descriptions.map(d => d.id).join(",");
  useEffect(() => {
    if (!setup.descriptions.length) return;
    setDays(ds => {
      const next = descriptionRotor(setup.descriptions.map(d => d.text));
      let changed = false;
      const out = ds.map(d => {
        if (d.payments.length < 2 || !d.payments.some((p, k) => k > 0 && !(p.description ?? "").trim())) return d;
        changed = true;
        return { ...d, payments: fillBlankLines(d.payments, next) };
      });
      return changed ? out : ds;
    });
  }, [descriptionIds, days.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const dayLines = (d: Day): InvoiceLine[] => d.payments.map((p, k) => ({ wallet: p.wallet, amount: p.amount, from: p.from, description: k === 0 ? d.description : p.description ?? "" }));
  const missing = missingLines(days.filter(d => d.payments.length > 1).map(dayLines));
  const extraLines = days.reduce((n, d) => n + Math.max(0, d.payments.length - 1), 0);
  const setAllLines = (text: string) => setDays(ds => ds.map(d => (d.payments.length > 1
    ? { ...d, payments: d.payments.map((p, k) => (k ? { ...p, description: text, from: undefined } : p)) } : d)));
  const setPayment = (i: number, patch: Partial<DayPayment>) =>
    setDays(ds => ds.map((d, j) => (j === i ? { ...d, payments: [{ ...(d.payments[0] ?? { wallet: "", amount: "" }), ...patch }] } : d)));

  /** Adds vouchers after the last one: next day / month, same vendor, wallet, description and amount. */
  function addVouchers(count: number) {
    setDays(ds => {
      const out = [...ds];
      for (let i = 0; i < count && out.length < 500; i++) {
        const last = out[out.length - 1];
        if (!last) {
          out.push({ number: "", date: today(), description: VOUCHER.description, vendorId: null, payments: [{ wallet: "", amount: "" }] });
          continue;
        }
        const wallet = last.payments.find(p => p.wallet.trim())?.wallet ?? "";
        const amount = last.payments.length ? String(sum(last.payments.map(p => p.amount)) || "") : "";
        out.push({
          number: "", description: last.description, vendorId: last.vendorId, companyId: last.companyId ?? null, payments: [{ wallet, amount }],
          date: isIsoDate(last.date) ? (step === "day" ? addDays(last.date, 1) : addMonths(last.date, 1)) : last.date,
        });
      }
      return renumber(out);
    });
  }

  const generate = () => run("generate", async () => {
    if (!companyId) throw new Error("Choose Our Company first.");
    if (!vendorId && days.some(d => !d.vendorId)) throw new Error("Choose who the payments were paid to (upload the vendor list first).");
    const r = await api<Generated>("/api/invoices/generate", "POST",
      { mode: "to", companyId, vendorId, title: VOUCHER.title, currency: VOUCHER.currency, days });
    downloadResult(r);
    await reload();
    notify("ok", r.invoices.length === 1 ? `Voucher ${r.invoices[0].number} created.` : `${r.invoices.length} vouchers created (zip).`);
  });

  const grand = sum(days.flatMap(d => d.payments.map(p => p.amount)));
  const paidTo = vendors.find(v => v.id === vendorId) ?? null;

  return (
    <div className="vendor-flow">
      <Card title="Our Company" icon="①">
        <PartyPicker kind="sender" parties={senders} value={companyId} onChange={setCompanyId} reload={reload} notify={notify} minimal mode="to" />
      </Card>

      <Card title="Vendors (Paid To)" icon="②">
        <div className="inline wrap">
          <FilePick label="Upload Excel" busy={busy === "vendors"} onFile={f => void uploadVendors(f)} />
          {vendorFile && <FileChip file={vendorFile} disabled={busy !== ""} removeLabel="Remove this file's vendors" onRemove={removeVendorFile} />}
          <button type="button" className="link-btn" onClick={() => download("/api/invoices/sample-parties.xlsx")}>Download sample</button>
        </div>
        <span className="muted small">
          Columns read: <b>Company Name</b>, <b>Address</b>, <b>Shortcut</b> (or <b>Prefix</b>) — e.g. IDMG gives IDMG-001, IDMG-002…
        </span>
        <div className="inline wrap vendor-count">
          <span><b>{vendors.length}</b> vendor{vendors.length === 1 ? "" : "s"} saved</span>
          {vendors.length > 0 && (
            <button type="button" className="link-btn" aria-expanded={showVendors} onClick={() => setShowVendors(!showVendors)}>
              {showVendors ? "Hide list" : "View list"}
            </button>
          )}
          {vendors.length > 0 && (
            <button type="button" className="btn danger small push-right" disabled={busy !== ""} onClick={clearVendors}>Clear all vendors</button>
          )}
        </div>
        {showVendors && vendors.length > 0 && (
          <ul className="vendor-list">
            {vendors.map(v => (
              <li key={v.id}>
                <div>
                  {v.prefix ? <span className="prefix-tag">{v.prefix}</span> : <span className="prefix-tag none" title="No shortcut: default numbering">—</span>}
                  <strong>{v.name}</strong>{v.address && <span className="muted"> — {v.address}</span>}
                </div>
                <button type="button" className="btn ghost small" aria-label={`Delete ${v.name}`} disabled={busy !== ""} onClick={() => removeVendor(v)}>✕</button>
              </li>
            ))}
          </ul>
        )}
        {vendors.length > 0 && (
          <Field label="Paid to (for new wallets)">
            <select value={vendorId ?? ""} onChange={e => changePaidTo(Number(e.target.value))}>
              {vendors.map(v => <option key={v.id} value={v.id}>{partyLabel(v)}</option>)}
            </select>
          </Field>
        )}
      </Card>

      <DescriptionsCard descriptions={setup.descriptions} lineDefault={setup.lineDefault} reload={reload} notify={notify} saved={setup.descriptionsFile} />

      <Card title="Upload Payments File" icon="③">
        <div className="inline wrap">
          <FilePick label="Upload Payments File" busy={busy === "payments"} onFile={f => void uploadPayments(f)} />
          {paymentsFile && <FileChip file={paymentsFile} disabled={busy !== ""} removeLabel="Remove file and clear the vouchers"
            onRemove={() => { setPaymentsFile(null); setDays([]); }} />}
          <button type="button" className="link-btn" onClick={() => download("/api/invoices/sample.xlsx")}>Download sample</button>
        </div>
        <span className="muted small">
          Columns read: <b>Date</b> (or <b>Date(UTC)</b>), <b>Amount</b>, <b>Wallet Address</b> (or <b>Address</b>), and optionally <b>Description</b>. A wallet used before goes to the same vendor again and
          continues that vendor&rsquo;s numbers; new wallets go to <b>Paid to</b>. One voucher per wallet per date. A wallet also keeps the
          <b> Our Company</b> that issued its vouchers last time (change it per row; the change is remembered on Generate).
        </span>
      </Card>

      <Card title={`Vouchers (${days.length})`} icon="④" className="vendor-preview">
          <div className="inline wrap invoice-tools">
            <span className="field-label">New rows add</span>
            <StepToggle step={step} setStep={setStep} />
            <span className="field-label push-right">Without a shortcut, numbers start at</span>
            <input className="number-start" value={firstNumber} maxLength={80} onChange={e => changeFirst(e.target.value)} />
          </div>
          <DescriptionOptions descriptions={setup.descriptions} />
          <SetAllLines descriptions={setup.descriptions} initial={setup.lineDefault} count={extraLines} onApply={setAllLines} />
          <div className="invoice-table">
            <table>
              <thead><tr><th>No.</th><th>Date</th><th>Our Company</th><th>Paid To</th><th>Wallet</th><th>Description</th><th className="right">Amount ({VOUCHER.currency})</th><th /></tr></thead>
              <tbody>
                {days.map((d, i) => {
                  const multi = d.payments.length > 1;
                  const need = multi ? missingLines([dayLines(d)]) : 0;
                  return [
                  <tr key={i} className={multi ? "has-lines" : undefined}>
                    <td><input value={d.number} maxLength={80} onChange={e => setDay(i, { number: e.target.value })} /></td>
                    <td><input type="date" value={d.date} onChange={e => setDay(i, { date: e.target.value })} /></td>
                    <td><IssuerCell senders={senders} pageId={companyId} value={d.companyId} linked={d.companyLinked ?? undefined} onChange={id => setDay(i, { companyId: id })} /></td>
                    <td>
                      <select value={d.vendorId && d.vendorId !== vendorId ? d.vendorId : ""} onChange={e => setDayVendor(i, e.target.value ? Number(e.target.value) : null)}>
                        <option value="">{paidTo ? partyLabel(paidTo) : "— choose vendor —"}</option>
                        {vendors.filter(v => v.id !== vendorId).map(v => <option key={v.id} value={v.id}>{partyLabel(v)}</option>)}
                      </select>
                    </td>
                    <td>
                      <div className="party-cell">
                        {d.linkedTo !== undefined && <LinkTag linkedTo={d.linkedTo} partyId={d.vendorId ?? vendorId} />}
                        {d.linkedTo === undefined && d.payments.length <= 1 ? (
                          <input className="wallet-input" value={d.payments[0]?.wallet ?? ""} maxLength={200} placeholder="Wallet address"
                            onChange={e => setPayment(i, { wallet: e.target.value })} />
                        ) : (
                          <code className="wallet-short" title={[...new Set(d.payments.map(p => p.wallet).filter(Boolean))].join("\n")}>
                            {walletSummary(d.payments)}
                          </code>
                        )}
                      </div>
                    </td>
                    <td>
                      {multi
                        ? <span className={need ? "lines-note need" : "lines-note"}>{d.payments.length} lines{need ? ` · ${need} to choose` : ""} ↓</span>
                        : <input className="wide-input" list={DESCRIPTION_OPTIONS} value={d.description} maxLength={500} onChange={e => setDay(i, { description: e.target.value })} />}
                    </td>
                    <td className="mono right">
                      {d.payments.length <= 1
                        ? <input className="amount-input" inputMode="decimal" value={d.payments[0]?.amount ?? ""} placeholder="0.00" maxLength={40}
                          onChange={e => setPayment(i, { amount: e.target.value })} />
                        : money(sum(d.payments.map(p => p.amount)))}
                    </td>
                    <td><button type="button" className="btn ghost small" aria-label={`Remove voucher ${i + 1}`} onClick={() => setDays(ds => renumber(ds.filter((_, j) => j !== i)))}>✕</button></td>
                  </tr>,
                  multi && (
                    <tr key={`${i}-lines`} className="lines-row">
                      <td />
                      <td colSpan={7}>
                        <LinesEditor lines={dayLines(d)} descriptions={setup.descriptions} currency={VOUCHER.currency} onDescription={(line, text) => setLine(i, line, text)} />
                      </td>
                    </tr>
                  ),
                  ];
                })}
                {days.length === 0 && (
                  <tr><td colSpan={8} className="muted empty-row">No vouchers yet — upload a payments file above, or click ＋ Add row.</td></tr>
                )}
              </tbody>
              <tfoot><tr><td colSpan={6} className="right">TOTAL</td><td className="mono right">{money(grand)}</td><td /></tr></tfoot>
            </table>
          </div>
          <div className="inline wrap">
            <button type="button" className="btn secondary" disabled={days.length >= 500} onClick={() => addVouchers(1)}>＋ Add row</button>
            <button type="button" className="btn secondary" disabled={days.length >= 500} onClick={() => addVouchers(5)}>＋ Add 5 rows</button>
            {days.length > 0 && (
              <button type="button" className="btn ghost" onClick={async () => { if (await confirmAction("Remove every row from the table?")) { setDays([]); setPaymentsFile(null); } }}>Clear table</button>
            )}
            {missing > 0 && <span className="lines-note need push-right">Choose a description for {missing} line{missing === 1 ? "" : "s"} to generate</span>}
            <button type="button" className={`btn primary big${missing ? "" : " push-right"}`} disabled={busy !== "" || days.length === 0 || missing > 0} onClick={() => void generate()}>
              {busy === "generate" ? "Generating…" : days.length <= 1 ? "Generate voucher (.docx)" : `Generate ${days.length} vouchers (.zip)`}
            </button>
          </div>
      </Card>
    </div>
  );
}

/** "2wPs…Q97d" or "2wPs…Q97d +1" for a voucher's wallets. */
function walletSummary(payments: DayPayment[]): string {
  const ws = [...new Set(payments.map(p => p.wallet.trim()).filter(Boolean))];
  if (!ws.length) return "—";
  const short = ws[0].length > 12 ? `${ws[0].slice(0, 4)}…${ws[0].slice(-4)}` : ws[0];
  return ws.length > 1 ? `${short} +${ws.length - 1}` : short;
}

/* ───────────────────────── History ───────────────────────── */

const HISTORY_PAGE = 15;

/** Page numbers to show: first, last, and two either side of the current page; null = "…". */
export function pageList(page: number, pages: number): (number | null)[] {
  const out: (number | null)[] = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - page) <= 2) out.push(p);
    else if (out[out.length - 1] !== null) out.push(null);
  }
  return out;
}

function Pager({ page, pages, total, onPage }: { page: number; pages: number; total: number; onPage: (p: number) => void }) {
  const from = (page - 1) * HISTORY_PAGE + 1;
  const to = Math.min(total, page * HISTORY_PAGE);
  return (
    <div className="pager">
      <span className="muted small">Showing {from}–{to} of {total}</span>
      {pages > 1 && (
        <div className="pager-buttons">
          <button type="button" className="btn ghost small" disabled={page <= 1} onClick={() => onPage(page - 1)}>‹ Previous</button>
          {pageList(page, pages).map((p, i) => p === null
            ? <span key={`gap${i}`} className="pager-gap">…</span>
            : <button key={p} type="button" className={`btn small ${p === page ? "primary" : "ghost"}`} aria-current={p === page ? "page" : undefined} onClick={() => onPage(p)}>{p}</button>)}
          <button type="button" className="btn ghost small" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next ›</button>
        </div>
      )}
    </div>
  );
}

function HistoryTable({ history, reload, notify }: { history: InvoiceHistoryRow[]; reload: () => Promise<void>; notify: Notify }) {
  const [filter, setFilter] = useState<"all" | InvoiceMode>("all");
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const all = filter === "all" ? history : history.filter(h => h.mode === filter);
  const pages = Math.max(1, Math.ceil(all.length / HISTORY_PAGE));
  const at = Math.min(page, pages);
  const rows = all.slice((at - 1) * HISTORY_PAGE, at * HISTORY_PAGE);
  const KEPT = "Saved companies, vendors, payment wallets and number sequences are not affected.";

  async function run(job: () => Promise<string>) {
    setBusy(true);
    try {
      const msg = await job();
      await reload();
      notify("ok", msg);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const removeOne = async (h: InvoiceHistoryRow) => {
    if (!await confirmAction(`Delete ${MODE_LABEL[h.mode]} ${h.number} (${h.billTo || "—"}, ${money(h.total)}) and its .docx file?\n\nThis cannot be undone. ${KEPT}`)) return;
    void run(async () => { await api(`/api/invoices/${h.id}`, "DELETE"); return `Deleted ${h.number}.`; });
  };

  const removeAll = async () => {
    if (!await confirmAction(`Delete ALL ${history.length} records from Invoice History, with their .docx files?\n\nThis cannot be undone. ${KEPT}`)) return;
    void run(async () => {
      const r = await api<{ removed: number }>("/api/invoices/history", "DELETE");
      return `Invoice History cleared (${r.removed} deleted).`;
    });
  };

  return (
    <Card title="Invoice History" icon="☰" className="invoice-history">
      <div className="inline wrap">
        <div className="seg fit">
          {(["all", "from", "to"] as const).map(f => (
            <button key={f} type="button" className={filter === f ? "on" : ""} onClick={() => { setFilter(f); setPage(1); }}>{f === "all" ? "All" : MODE_LABEL[f]}</button>
          ))}
        </div>
        {history.length > 0 && (
          <button type="button" className="btn danger small push-right" disabled={busy} onClick={removeAll}>
            🗑 Delete all ({history.length})
          </button>
        )}
      </div>
      {rows.length === 0 ? <p className="muted">No invoices yet.</p> : (
        <div className="alerts-table">
          <table>
            <thead>
              <tr><th>Type</th><th>Number</th><th>Date</th><th>Issuer</th><th>Bill To / Paid To</th><th>Total</th><th>Created</th><th /></tr>
            </thead>
            <tbody>
              {rows.map(h => (
                <tr key={h.id}>
                  <td><span className={`mode-tag ${h.mode}`}>{MODE_LABEL[h.mode]}</span></td>
                  <td className="mono">{h.number}</td>
                  <td>{isIsoDate(h.date) ? displayDate(h.date) : h.date}</td>
                  <td>{h.issuer}</td>
                  <td>{h.billTo || "—"}</td>
                  <td className="mono">{money(h.total)}</td>
                  <td className="muted">{timeAgo(h.createdAt, Date.now())}</td>
                  <td>
                    <div className="inline nowrap">
                      <button type="button" className="btn ghost small" onClick={() => download(`/api/invoices/${h.id}/file`)}>Download</button>
                      <button type="button" className="btn ghost small danger-text" title="Delete this record" aria-label={`Delete ${h.number}`}
                        disabled={busy} onClick={() => removeOne(h)}>🗑 Delete</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {all.length > 0 && <Pager page={at} pages={pages} total={all.length} onPage={setPage} />}
    </Card>
  );
}
