"use client";
import { useCallback, useEffect, useState } from "react";
import {
  addDays, addMonths, displayDate, incrementNumber, isIsoDate, money,
} from "@/shared/invoices";
import type {
  DayPayment, FromRow, InvoiceHistoryRow, InvoiceMode, InvoiceParty, InvoicePartyKind, InvoiceSetup, InvoiceWallet,
} from "@/shared/invoices";
import { api, timeAgo } from "../lib/client";
import { Card, Field } from "./ui";

type Notify = (kind: "ok" | "error", text: string) => void;
type Generated = { batchId: string; invoices: InvoiceHistoryRow[] };
/** A TO-mode day as shown in the preview table. */
type Day = { number: string; date: string; description: string; vendorId: number | null; payments: DayPayment[] };

/** Tab names: SALES = our outgoing invoices (FROM), VENDOR = uploaded payment records (TO). */
const MODE_LABEL: Record<InvoiceMode, string> = { from: "SALES", to: "VENDOR" };
const today = () => new Date().toISOString().slice(0, 10);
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
  const [mode, setMode] = useState<InvoiceMode>("from");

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
      <h1 className="page-title">Invoices</h1>
      <div className="seg strong invoice-mode" role="tablist">
        <button role="tab" aria-selected={mode === "from"} className={`mode-sales${mode === "from" ? " on" : ""}`} onClick={() => setMode("from")}>
          {mode === "from" && <span aria-hidden="true">✓ </span>}SALES
        </button>
        <button role="tab" aria-selected={mode === "to"} className={`mode-vendor${mode === "to" ? " on" : ""}`} onClick={() => setMode("to")}>
          {mode === "to" && <span aria-hidden="true">✓ </span>}VENDOR
        </button>
      </div>
      {!setup ? <p className="muted">Loading…</p>
        : mode === "from" ? <FromMode setup={setup} reload={reload} notify={notify} />
          : <ToMode setup={setup} reload={reload} notify={notify} />}
      <HistoryTable history={history} />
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
function BulkImport({ kind, reload, notify, onDone }: { kind: InvoicePartyKind; reload: () => Promise<void>; notify: Notify; onDone: () => void }) {
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);

  async function send(fileName: string, data: string) {
    setBusy(true);
    try {
      const r = await api<{ added: number; updated: number; unchanged: number; warnings: string[] }>(
        "/api/invoices/parties/import", "POST", { kind, fileName, data });
      await reload();
      setWarnings(r.warnings);
      notify("ok", `Imported: ${r.added} added, ${r.updated} updated${r.unchanged ? `, ${r.unchanged} already up to date` : ""}.`);
      if (!r.warnings.length) onDone();
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) return notify("error", "The file must be 8 MB or smaller.");
    try {
      await send(file.name, (await readFile(file)).replace(/^data:[^,]*,/u, ""));
    } catch (err) {
      notify("error", (err as Error).message);
    }
  }

  return (
    <div className="party-edit">
      <p className="muted small">
        Columns: <b>Name</b>, <b>Address</b>, <b>Contact</b> (or separate Email / Phone columns). A name that is already saved
        gets its address and contact updated; new names are added.
      </p>
      <div className="inline wrap">
        <label className="btn secondary file-btn">
          {busy ? "Importing…" : "Upload Excel / CSV"}
          <input type="file" accept=".xlsx,.csv,.tsv,.txt" hidden disabled={busy}
            onChange={e => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
        </label>
        <button type="button" className="btn ghost" onClick={() => download("/api/invoices/sample-parties.xlsx")}>Download Sample Excel</button>
      </div>
      <Field label="…or paste rows copied from Excel (Name, Address, Contact)">
        <textarea rows={4} value={paste} onChange={e => setPaste(e.target.value)} placeholder={"Acme Ltd.\t1 Main St, City\tbilling@acme.com"} />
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

function PartyPicker({ kind, parties, value, onChange, reload, notify }: {
  kind: InvoicePartyKind; parties: InvoiceParty[]; value: number | null;
  onChange: (id: number) => void; reload: () => Promise<void>; notify: Notify;
}) {
  const [edit, setEdit] = useState<Partial<InvoiceParty> | null>(null);
  const [bulk, setBulk] = useState(false);
  const [busy, setBusy] = useState(false);
  const text = PARTY_TEXT[kind];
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

  async function remove() {
    if (!edit?.id || !window.confirm(`Remove "${edit.name}" from the ${text.title} list? Past invoices are kept.`)) return;
    setBusy(true);
    try {
      await api(`/api/invoices/parties/${edit.id}`, "DELETE");
      await reload();
      setEdit(null);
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
            {parties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button type="button" className="btn secondary" disabled={!current} onClick={() => current && setEdit({ ...current })}>Edit</button>
          <button type="button" className="btn secondary" onClick={() => { setBulk(false); setEdit({ name: "", address: "", contact: "", logo: null }); }}>Add</button>
        </div>
      </Field>
      <button type="button" className="link-btn fit" aria-expanded={bulk} onClick={() => { setEdit(null); setBulk(!bulk); }}>
        {bulk ? "Close bulk import" : `⇪ Bulk import ${text.plural} (Excel / CSV / paste)`}
      </button>
      {bulk && <BulkImport kind={kind} reload={reload} notify={notify} onDone={() => setBulk(false)} />}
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
      {edit && (
        <div className="party-edit">
          <Field label={text.name}><input value={edit.name ?? ""} onChange={e => setEdit({ ...edit, name: e.target.value })} maxLength={200} /></Field>
          <Field label="Address"><textarea rows={2} value={edit.address ?? ""} onChange={e => setEdit({ ...edit, address: e.target.value })} maxLength={500} /></Field>
          <Field label="Contact (email / phone)"><input value={edit.contact ?? ""} onChange={e => setEdit({ ...edit, contact: e.target.value })} maxLength={200} /></Field>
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

function WalletManager({ wallets, reload, notify }: { wallets: InvoiceWallet[]; reload: () => Promise<void>; notify: Notify }) {
  const [edit, setEdit] = useState<Partial<InvoiceWallet> | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    if (!edit) return;
    setBusy(true);
    try {
      await api("/api/invoices/wallets", "POST", { id: edit.id, label: edit.label ?? "", address: edit.address ?? "" });
      await reload();
      setEdit(null);
      notify("ok", "Wallet saved.");
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(w: InvoiceWallet) {
    if (!window.confirm(`Remove the ${w.label} wallet ${w.address}? Past invoices are kept.`)) return;
    try {
      await api(`/api/invoices/wallets/${w.id}`, "DELETE");
      await reload();
    } catch (err) {
      notify("error", (err as Error).message);
    }
  }

  return (
    <div className="stack">
      <span className="field-label">Payment wallets</span>
      {wallets.map(w => (
        <div key={w.id} className="wallet-row">
          <span className="wallet-label">{w.label}</span>
          <code>{w.address}</code>
          <button type="button" className="btn ghost small" onClick={() => setEdit({ ...w })}>Edit</button>
          <button type="button" className="btn ghost small" onClick={() => void remove(w)}>Remove</button>
        </div>
      ))}
      {edit ? (
        <div className="party-edit">
          <div className="row2">
            <Field label="Network / coin"><input value={edit.label ?? ""} placeholder="SOL" onChange={e => setEdit({ ...edit, label: e.target.value })} maxLength={40} /></Field>
            <Field label="Address"><input value={edit.address ?? ""} onChange={e => setEdit({ ...edit, address: e.target.value })} maxLength={200} /></Field>
          </div>
          <div className="inline">
            <button type="button" className="btn primary" disabled={busy || !edit.label?.trim() || !edit.address?.trim()} onClick={() => void save()}>Save wallet</button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => setEdit(null)}>Cancel</button>
          </div>
        </div>
      ) : <button type="button" className="btn secondary small fit" onClick={() => setEdit({ label: "", address: "" })}>＋ Add wallet</button>}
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
  const [senderId, setSenderId] = useState<number | null>(senders[0]?.id ?? null);
  const [clientId, setClientId] = useState<number | null>(clients[0]?.id ?? null);
  const [step, setStep] = useState<"day" | "month">("day");
  const [rows, setRows] = useState<FromRow[]>(() => [{
    number: "INV-0001", date: today(), description: "Advertising Services", amount: "", walletId: setup.wallets[0]?.id ?? null,
  }]);
  const [busy, setBusy] = useState(false);

  // A removed profile or wallet falls back to the first one left.
  useEffect(() => {
    if (!senders.some(p => p.id === senderId)) setSenderId(senders[0]?.id ?? null);
    if (!clients.some(p => p.id === clientId)) setClientId(clients[0]?.id ?? null);
    const ids = new Set(setup.wallets.map(w => w.id));
    const clientIds = new Set(clients.map(c => c.id));
    const stale = (r: FromRow) => (r.walletId != null && !ids.has(r.walletId)) || (r.clientId != null && !clientIds.has(r.clientId));
    setRows(rs => rs.some(stale) ? rs.map(r => (stale(r) ? {
      ...r,
      walletId: r.walletId != null && !ids.has(r.walletId) ? setup.wallets[0]?.id ?? null : r.walletId,
      clientId: r.clientId != null && !clientIds.has(r.clientId) ? null : r.clientId,
    } : r)) : rs);
  }, [senders, clients, senderId, clientId, setup.wallets]);

  const [warnings, setWarnings] = useState<string[]>([]);
  const [fileName, setFileName] = useState("");
  const [combine, setCombine] = useState(true);

  /** SALES sheet → replaces the table. Blank numbers/dates continue from the first row's number/date and the +1 Day/Month choice. */
  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) return notify("error", "The file must be 8 MB or smaller.");
    setBusy(true);
    try {
      const data = (await readFile(file)).replace(/^data:[^,]*,/u, "");
      const first = rows[0];
      const r = await api<{ rows: FromRow[]; warnings: string[] }>("/api/invoices/parse-sales", "POST", {
        fileName: file.name, data, firstNumber: first?.number ?? "", startDate: first?.date ?? "", step, description: first?.description ?? "", combine,
      });
      const defaultWallet = setup.wallets[0]?.id ?? null;
      setRows(r.rows.map(x => ({ ...x, walletId: x.walletId ?? defaultWallet })));
      setWarnings(r.warnings);
      setFileName(file.name);
      await reload(); // new clients / wallets from the sheet
      notify("ok", `${r.rows.length} invoice row${r.rows.length === 1 ? "" : "s"} loaded from ${file.name}.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const next = (r: FromRow): FromRow => ({
    ...r, number: incrementNumber(r.number), amount: r.amount,
    date: isIsoDate(r.date) ? (step === "day" ? addDays(r.date, 1) : addMonths(r.date, 1)) : r.date,
  });

  function addRows(count: number) {
    setRows(rs => {
      const out = [...rs];
      for (let i = 0; i < count && out.length < 500; i++) out.push(next(out[out.length - 1]));
      return out;
    });
  }

  const set = (i: number, patch: Partial<FromRow>) => setRows(rs => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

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
  const defaultClient = clients.find(c => c.id === clientId) ?? null;

  return (
    <div className="form-grid">
      <Card title="From / Bill To" icon="✉">
        <PartyPicker kind="sender" parties={senders} value={senderId} onChange={setSenderId} reload={reload} notify={notify} />
        <PartyPicker kind="client" parties={clients} value={clientId} onChange={setClientId} reload={reload} notify={notify} />
      </Card>
      <Card title="Payment wallet" icon="◈">
        <WalletManager wallets={setup.wallets} reload={reload} notify={notify} />
      </Card>
      <Card title="Upload invoices" icon="⇪">
        <p className="muted small">
          Excel (.xlsx) or CSV with <b>Date</b>, <b>Client</b> (Bill To), <b>Payment Wallet</b>, <b>Amount</b> — optionally also{" "}
          <b>Invoice Number</b> and <b>Description</b>. Only Amount is required. A blank number or date continues from the row above
          (+1, and +1 Day / +1 Month as chosen below); a blank description uses the first row&apos;s (Advertising Services);
          a blank Client or wallet uses the one selected on this page. A client name that is not saved yet is added as a new client.
        </p>
        <label className="check-row">
          <input type="checkbox" checked={combine} onChange={e => setCombine(e.target.checked)} />
          <span>Add up payments to the same client on the same date — <b>one invoice per client per day</b></span>
        </label>
        <div className="inline invoice-tools">
          <span className="field-label">Blank dates step</span>
          <StepToggle step={step} setStep={setStep} />
          <span className="muted small">from {rows[0]?.number || "INV-0001"} on {rows[0] && isIsoDate(rows[0].date) ? displayDate(rows[0].date) : "today"}</span>
        </div>
        <div className="inline wrap">
          <label className="btn secondary file-btn">
            {busy ? "Reading…" : "Upload Excel / CSV"}
            <input type="file" accept=".xlsx,.csv,.tsv,.txt" hidden disabled={busy}
              onChange={e => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
          </label>
          <button type="button" className="btn ghost" onClick={() => download("/api/invoices/sample-sales.xlsx")}>Download Sample Excel</button>
        </div>
        {fileName && <span className="muted small">Loaded: {fileName} — the table below was replaced.</span>}
        {warnings.length > 0 && (
          <ul className="invoice-warnings">
            {warnings.slice(0, 8).map(w => <li key={w}>{w}</li>)}
            {warnings.length > 8 && <li>…and {warnings.length - 8} more.</li>}
          </ul>
        )}
      </Card>
      <Card title={`Invoices (${rows.length})`} icon="▤" className="wide">
        <div className="inline invoice-tools">
          <span className="field-label">New rows add</span>
          <StepToggle step={step} setStep={setStep} />
          <span className="muted small">and the next invoice number.</span>
        </div>
        <div className="invoice-table">
          <table>
            <thead>
              <tr><th>#</th><th>Bill To</th><th>Invoice Number</th><th>Date</th><th>Description</th><th>Amount (USD)</th><th>Payment Wallet</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  <td className="muted">{i + 1}</td>
                  <td>
                    <select value={r.clientId && r.clientId !== clientId ? r.clientId : ""} onChange={e => set(i, { clientId: e.target.value ? Number(e.target.value) : null })}>
                      <option value="">{defaultClient ? `${defaultClient.name} (default)` : "— default —"}</option>
                      {clients.filter(c => c.id !== clientId).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </td>
                  <td><input value={r.number} onChange={e => set(i, { number: e.target.value })} maxLength={80} /></td>
                  <td><input type="date" value={r.date} onChange={e => set(i, { date: e.target.value })} /></td>
                  <td><input className="wide-input" value={r.description} onChange={e => set(i, { description: e.target.value })} maxLength={500} /></td>
                  <td><input inputMode="decimal" value={r.amount} placeholder="0.00" onChange={e => set(i, { amount: e.target.value })} maxLength={40} /></td>
                  <td>
                    <select value={r.walletId ?? ""} onChange={e => set(i, { walletId: e.target.value ? Number(e.target.value) : null })}>
                      <option value="">— none —</option>
                      {setup.wallets.map(w => <option key={w.id} value={w.id}>{w.label} {w.address.slice(0, 6)}…{w.address.slice(-4)}</option>)}
                    </select>
                  </td>
                  <td>
                    <button type="button" className="btn ghost small" disabled={rows.length === 1} aria-label={`Remove row ${i + 1}`}
                      onClick={() => setRows(rs => rs.filter((_, j) => j !== i))}>✕</button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr><td colSpan={5} className="right">TOTAL</td><td className="mono">USD {money(total)}</td><td colSpan={2} /></tr>
            </tfoot>
          </table>
        </div>
        <div className="inline">
          <button type="button" className="btn secondary" disabled={rows.length >= 500} onClick={() => addRows(1)}>＋ Add row</button>
          <button type="button" className="btn secondary" disabled={rows.length >= 500} onClick={() => addRows(5)}>＋ Add 5 rows</button>
          <button type="button" className="btn primary push-right" disabled={busy} onClick={() => void generate()}>
            {busy ? "Generating…" : rows.length === 1 ? "Generate invoice (.docx)" : `Generate ${rows.length} invoices (.zip)`}
          </button>
        </div>
      </Card>
    </div>
  );
}

/* ───────────────────────── VENDOR mode (payment vouchers) ───────────────────────── */

function renumber(days: Day[], first: string): Day[] {
  return first.trim() ? days.map((d, i) => ({ ...d, number: incrementNumber(first.trim(), i) })) : days;
}

function ToMode({ setup, reload, notify }: { setup: InvoiceSetup; reload: () => Promise<void>; notify: Notify }) {
  const senders = setup.parties.sender;
  const vendors = setup.parties.vendor;
  const [companyId, setCompanyId] = useState<number | null>(senders[0]?.id ?? null);
  const [vendorId, setVendorId] = useState<number | null>(vendors[0]?.id ?? null);
  const [title, setTitle] = useState("Payment Voucher");
  const [currency, setCurrency] = useState("USDT");
  const [firstNumber, setFirstNumber] = useState("PV-0001");
  const [description, setDescription] = useState("Advertising Services");
  const [days, setDays] = useState<Day[]>([]);
  const [fileName, setFileName] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  // A removed profile falls back to the first one left; vouchers pointing at a removed vendor use the default.
  useEffect(() => {
    if (!senders.some(p => p.id === companyId)) setCompanyId(senders[0]?.id ?? null);
    if (!vendors.some(p => p.id === vendorId)) setVendorId(vendors[0]?.id ?? null);
    const ids = new Set(vendors.map(v => v.id));
    setDays(ds => ds.some(d => d.vendorId != null && !ids.has(d.vendorId))
      ? ds.map(d => (d.vendorId != null && !ids.has(d.vendorId) ? { ...d, vendorId: null } : d)) : ds);
  }, [senders, vendors, companyId, vendorId]);

  async function upload(file: File | undefined) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) return notify("error", "The file must be 8 MB or smaller.");
    setBusy(true);
    try {
      const data = (await readFile(file)).replace(/^data:[^,]*,/u, "");
      const r = await api<{ days: (Day & { total: string; wallets: string[] })[]; rows: number; warnings: string[] }>(
        "/api/invoices/parse", "POST", { fileName: file.name, data, firstNumber, description });
      setDays(r.days.map(d => ({ number: d.number, date: d.date, description: d.description, vendorId: d.vendorId, payments: d.payments })));
      setWarnings(r.warnings);
      setFileName(file.name);
      setOpen(null);
      await reload(); // vendors added from the sheet
      notify("ok", `${r.rows} payments read into ${r.days.length} voucher${r.days.length === 1 ? "" : "s"}.`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const setDay = (i: number, patch: Partial<Day>) => setDays(ds => ds.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const setPayment = (i: number, k: number, patch: Partial<DayPayment>) =>
    setDay(i, { payments: days[i].payments.map((p, j) => (j === k ? { ...p, ...patch } : p)) });

  async function generate() {
    if (!companyId) return notify("error", "Pick Our Company first.");
    if (!days.length) return notify("error", "Upload an Excel or CSV file first.");
    if (!vendorId && days.some(d => !d.vendorId)) return notify("error", "Some vouchers have no vendor — choose a default vendor or a vendor on each row.");
    setBusy(true);
    try {
      const r = await api<Generated>("/api/invoices/generate", "POST", { mode: "to", companyId, vendorId, title, currency, days });
      downloadResult(r);
      await reload();
      notify("ok", r.invoices.length === 1 ? `Voucher ${r.invoices[0].number} created.` : `${r.invoices.length} vouchers created (zip).`);
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const grand = sum(days.flatMap(d => d.payments.map(p => p.amount)));
  const defaultVendor = vendors.find(v => v.id === vendorId) ?? null;

  return (
    <div className="form-grid">
      <Card title="From / Paid To" icon="⌂">
        <PartyPicker kind="sender" parties={senders} value={companyId} onChange={setCompanyId} reload={reload} notify={notify} />
        <PartyPicker kind="vendor" parties={vendors} value={vendorId} onChange={setVendorId} reload={reload} notify={notify} />
      </Card>
      <Card title="Voucher settings" icon="⚙">
        <div className="row2">
          <Field label="Document title"><input value={title} onChange={e => setTitle(e.target.value)} maxLength={60} /></Field>
          <Field label="Currency"><input value={currency} onChange={e => setCurrency(e.target.value)} maxLength={10} /></Field>
        </div>
        <div className="row2">
          <Field label="Starting Voucher Number" info="Any format. Each following voucher gets the next number: PV-0001, PV-0002, …">
            <input value={firstNumber} onChange={e => { setFirstNumber(e.target.value); setDays(ds => renumber(ds, e.target.value)); }} maxLength={80} />
          </Field>
          <Field label="Default description" info="Used for vouchers whose rows have no Description in the sheet.">
            <input value={description} maxLength={500}
              onChange={e => {
                const v = e.target.value, old = description;
                setDescription(v);
                setDays(ds => ds.map(d => (d.description === old || !d.description ? { ...d, description: v } : d)));
              }} />
          </Field>
        </div>
      </Card>
      <Card title="Upload payments" icon="⇪">
        <p className="muted small">
          Excel (.xlsx) or CSV: <b>Date</b>, <b>Vendor</b>, <b>Payment Wallet</b>, <b>Amount</b> and optional <b>Description</b>.
          Dates as DD-MM-YYYY or YYYY-MM-DD. Payments to the same vendor on the same date are added together into one voucher.
          A blank Vendor uses the default vendor above; a vendor name not saved yet is added to the vendor list.
        </p>
        <div className="inline wrap">
          <label className="btn secondary file-btn">
            {busy ? "Reading…" : "Upload Excel / CSV"}
            <input type="file" accept=".xlsx,.csv,.tsv,.txt" hidden disabled={busy}
              onChange={e => { void upload(e.target.files?.[0]); e.target.value = ""; }} />
          </label>
          <button type="button" className="btn ghost" onClick={() => download("/api/invoices/sample.xlsx")}>Download Sample Excel</button>
        </div>
        {fileName && <span className="muted small">Loaded: {fileName}</span>}
        {warnings.length > 0 && (
          <ul className="invoice-warnings">
            {warnings.slice(0, 8).map(w => <li key={w}>{w}</li>)}
            {warnings.length > 8 && <li>…and {warnings.length - 8} more.</li>}
          </ul>
        )}
      </Card>
      <Card title={`Preview (${days.length} voucher${days.length === 1 ? "" : "s"})`} icon="▤" className="wide">
        {days.length === 0 ? <p className="muted">Upload a file to see one voucher per vendor per date here.</p> : (
          <div className="invoice-table">
            <table>
              <thead>
                <tr><th>Voucher Number</th><th>Date</th><th>Paid To</th><th>Description</th><th>Payments</th><th>Wallets</th><th>Total</th><th /></tr>
              </thead>
              <tbody>
                {days.map((d, i) => {
                  const wallets = [...new Set(d.payments.map(p => p.wallet.trim()).filter(Boolean))];
                  return (
                    <DayRows key={i} day={d} index={i} wallets={wallets} currency={currency} open={open === i}
                      vendors={vendors} defaultVendor={defaultVendor}
                      toggle={() => setOpen(open === i ? null : i)}
                      setDay={patch => setDay(i, patch)} setPayment={(k, patch) => setPayment(i, k, patch)}
                      remove={() => { setDays(ds => ds.filter((_, j) => j !== i)); setOpen(null); }} />
                  );
                })}
              </tbody>
              <tfoot>
                <tr><td colSpan={6} className="right">GRAND TOTAL</td><td className="mono">{currency} {money(grand)}</td><td /></tr>
              </tfoot>
            </table>
          </div>
        )}
        <div className="inline">
          <button type="button" className="btn primary push-right" disabled={busy || days.length === 0} onClick={() => void generate()}>
            {busy ? "Working…" : days.length <= 1 ? "Generate voucher (.docx)" : `Generate ${days.length} vouchers (.zip)`}
          </button>
        </div>
      </Card>
    </div>
  );
}

function DayRows({ day, index, wallets, currency, open, vendors, defaultVendor, toggle, setDay, setPayment, remove }: {
  day: Day; index: number; wallets: string[]; currency: string; open: boolean;
  vendors: InvoiceParty[]; defaultVendor: InvoiceParty | null; toggle: () => void;
  setDay: (patch: Partial<Day>) => void; setPayment: (k: number, patch: Partial<DayPayment>) => void; remove: () => void;
}) {
  const total = sum(day.payments.map(p => p.amount));
  return (
    <>
      <tr>
        <td><input value={day.number} onChange={e => setDay({ number: e.target.value })} maxLength={80} /></td>
        <td><input type="date" value={day.date} onChange={e => setDay({ date: e.target.value })} /></td>
        <td>
          <select value={day.vendorId && day.vendorId !== defaultVendor?.id ? day.vendorId : ""}
            onChange={e => setDay({ vendorId: e.target.value ? Number(e.target.value) : null })}>
            <option value="">{defaultVendor ? `${defaultVendor.name} (default)` : "— choose vendor —"}</option>
            {vendors.filter(v => v.id !== defaultVendor?.id).map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        </td>
        <td><input className="wide-input" value={day.description} onChange={e => setDay({ description: e.target.value })} maxLength={500} /></td>
        <td><button type="button" className="link-btn" onClick={toggle} aria-expanded={open}>{day.payments.length} {open ? "▴" : "▾"}</button></td>
        <td className="wallet-cell" title={wallets.join("\n")}>{wallets.length === 0 ? "—" : wallets.length === 1 ? wallets[0] : `${wallets.length} wallets`}</td>
        <td className="mono">{currency} {money(total)}</td>
        <td><button type="button" className="btn ghost small" aria-label={`Remove voucher ${index + 1}`} onClick={remove}>✕</button></td>
      </tr>
      {open && (
        <tr className="day-detail">
          <td colSpan={8}>
            <table>
              <thead><tr><th>#</th><th>Payment Wallet</th><th>Amount</th></tr></thead>
              <tbody>
                {day.payments.map((p, k) => (
                  <tr key={k}>
                    <td className="muted">{k + 1}</td>
                    <td><input className="wide-input" value={p.wallet} onChange={e => setPayment(k, { wallet: e.target.value })} maxLength={200} /></td>
                    <td><input inputMode="decimal" value={p.amount} onChange={e => setPayment(k, { amount: e.target.value })} maxLength={40} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </td>
        </tr>
      )}
    </>
  );
}

/* ───────────────────────── History ───────────────────────── */

function HistoryTable({ history }: { history: InvoiceHistoryRow[] }) {
  const [filter, setFilter] = useState<"all" | InvoiceMode>("all");
  const rows = filter === "all" ? history : history.filter(h => h.mode === filter);
  return (
    <Card title="Invoice History" icon="☰" className="invoice-history">
      <div className="seg fit">
        {(["all", "from", "to"] as const).map(f => (
          <button key={f} type="button" className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>{f === "all" ? "All" : MODE_LABEL[f]}</button>
        ))}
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
                  <td><button type="button" className="btn ghost small" onClick={() => download(`/api/invoices/${h.id}/file`)}>Download</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
