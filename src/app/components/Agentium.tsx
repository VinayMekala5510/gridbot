"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Decimal from "decimal.js";
import type { KeyboardEvent } from "react";
import { AGENTIUM_ACCEPT, AGENTIUM_COMPANIES, AGENTIUM_MAX_FILE, companyName, showDate, showNumber } from "@/shared/agentium";
import type { AgentiumCompany, AgentiumInvoice, AgentiumState, AgentiumUploadResult } from "@/shared/agentium";
import { api } from "../lib/client";

type Notify = (kind: "ok" | "error", text: string) => void;
interface Draft { date: string; amount: string; tokens: string; wallet: string }
const emptyDraft = (): Draft => ({ date: "", amount: "", tokens: "", wallet: "" });
const draftOf = (r: AgentiumInvoice): Draft => ({ date: r.date ?? "", amount: r.amount ?? "", tokens: r.tokens ?? "", wallet: r.wallet ?? "" });
/** "Aium62QYbdAC…nTAA" — the full address is in the tooltip. */
const shortWallet = (w: string) => (w.length > 18 ? `${w.slice(0, 8)}…${w.slice(-6)}` : w);

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function Agentium({ notify }: { notify: Notify }) {
  const [state, setState] = useState<AgentiumState | null>(null);
  const [company, setCompany] = useState<AgentiumCompany>(AGENTIUM_COMPANIES[0].id);
  const [uploading, setUploading] = useState<{ company: AgentiumCompany; done: number; total: number } | null>(null);
  const [report, setReport] = useState<{ company: AgentiumCompany; results: AgentiumUploadResult[] } | null>(null);
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try { setState(await api<AgentiumState>("/api/agentium")); } catch (err) { notify("error", (err as Error).message); }
  }, [notify]);
  useEffect(() => { void load(); }, [load]);

  const rows = useMemo(() => (state?.invoices ?? []).filter(i => i.company === company), [state, company]);
  const summary = state?.summaries.find(s => s.company === company);
  // All three companies together: grand total, invoices, tokens, date range and each company's share of the total.
  const combined = useMemo(() => {
    if (!state) return null;
    const total = state.summaries.reduce((t, x) => t.plus(x.total), new Decimal(0));
    const froms = state.summaries.map(x => x.from).filter((d): d is string => !!d).sort();
    const tos = state.summaries.map(x => x.to).filter((d): d is string => !!d).sort();
    return {
      total: total.toFixed(), count: state.summaries.reduce((n, x) => n + x.count, 0),
      tokens: state.summaries.reduce((t, x) => t.plus(x.tokens), new Decimal(0)).toFixed(),
      from: froms[0] ?? null, to: tos[tos.length - 1] ?? null,
      shares: state.summaries.map(x => ({ id: x.company, name: x.name, pct: total.gt(0) ? new Decimal(x.total).div(total).times(100).toNumber() : 0 })),
    };
  }, [state]);

  async function upload(target: AgentiumCompany, files: FileList | null) {
    const list = files ? [...files] : [];
    if (!list.length) return;
    setCompany(target);
    setEditing(null);
    setUploading({ company: target, done: 0, total: list.length });
    const results: AgentiumUploadResult[] = [];
    for (const file of list) {
      if (file.size > AGENTIUM_MAX_FILE) {
        results.push({ fileName: file.name, status: "error", added: [], message: "The file is larger than 15 MB", warnings: [] });
      } else {
        try {
          results.push(await api<AgentiumUploadResult>("/api/agentium/upload", "POST", { company: target, fileName: file.name, data: await readFile(file) }));
        } catch (err) {
          results.push({ fileName: file.name, status: "error", added: [], message: (err as Error).message, warnings: [] });
        }
      }
      setUploading({ company: target, done: results.length, total: list.length });
    }
    setUploading(null);
    setReport({ company: target, results });
    await load();
    const added = results.reduce((n, r) => n + r.added.length, 0);
    const skipped = results.filter(r => r.status !== "added").length;
    notify(added ? "ok" : "error", `${companyName(target)}: ${added} invoice${added === 1 ? "" : "s"} added${skipped ? `, ${skipped} file${skipped === 1 ? "" : "s"} skipped` : ""}`);
  }

  function startEdit(r: AgentiumInvoice | null) {
    setEditing(r ? r.id : "new");
    setDraft(r ? draftOf(r) : emptyDraft());
  }

  async function save() {
    if (editing === null) return;
    setSaving(true);
    try {
      if (editing === "new") await api("/api/agentium/invoices", "POST", { company, ...draft });
      else await api(`/api/agentium/invoices/${editing}`, "POST", draft);
      setEditing(null);
      await load();
      notify("ok", "Invoice saved");
    } catch (err) { notify("error", (err as Error).message); } finally { setSaving(false); }
  }

  async function remove(r: AgentiumInvoice) {
    const what = `${showDate(r.date)} · ${showNumber(r.amount, true)}${r.sourceFile ? ` (${r.sourceFile})` : ""}`;
    if (!window.confirm(`Delete this ${companyName(r.company)} invoice?\n${what}${r.sourceFile ? "\n\nIts saved file is deleted with it (unless other rows came from the same file), and the file can be uploaded again." : ""}`)) return;
    try {
      await api(`/api/agentium/invoices/${r.id}`, "DELETE");
      if (editing === r.id) setEditing(null);
      await load();
    } catch (err) { notify("error", (err as Error).message); }
  }

  const keys = (e: KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); void save(); }
    if (e.key === "Escape") setEditing(null);
  };
  const editRow = (key: string | number, no: string, source: string) => (
    <tr key={key} className="agentium-edit">
      <td>{no}</td>
      <td><input type="date" value={draft.date} aria-label="Date" autoFocus onChange={e => setDraft(d => ({ ...d, date: e.target.value }))} onKeyDown={keys} /></td>
      <td><input inputMode="decimal" value={draft.amount} placeholder="0.00" aria-label="Amount" onChange={e => setDraft(d => ({ ...d, amount: e.target.value }))} onKeyDown={keys} /></td>
      <td><input inputMode="decimal" value={draft.tokens} placeholder="optional" aria-label="Tokens" onChange={e => setDraft(d => ({ ...d, tokens: e.target.value }))} onKeyDown={keys} /></td>
      <td><input className="agentium-wallet-input" value={draft.wallet} placeholder="optional" aria-label="Wallet Address" spellCheck={false} autoComplete="off" onChange={e => setDraft(d => ({ ...d, wallet: e.target.value }))} onKeyDown={keys} /></td>
      <td className="agentium-file">{source}</td>
      <td className="agentium-actions">
        <button type="button" className="btn small primary" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</button>
        <button type="button" className="btn small ghost" disabled={saving} onClick={() => setEditing(null)}>Cancel</button>
      </td>
    </tr>
  );

  return (
    <div className={`page agentium-page ag-${company}`}>
      <div className="agentium-hero">
        {/* eslint-disable-next-line @next/next/no-img-element -- a small static logo */}
        <img className="agentium-logo" src="/brand/agentium-logo.png" alt="" width={202} height={143} />
        <h1 className="page-title">AGENTIUM</h1>
        <span className="agentium-exports">
          {state?.invoices.length ? <>
            <a className="btn small agentium-export zip" href="/api/agentium/export/invoices.zip" download title="Every original invoice file, in AGENTIUM/<company>/ folders">⬇ Download All Invoices (.ZIP)</a>
            <a className="btn small agentium-export xlsx" href="/api/agentium/export/master.xlsx" download title="AGENTIUM.xlsx — one sheet per company: Date, Amount, Tokens, Wallet Address">⬇ Download Master Excel (.XLSX)</a>
          </> : <>
            <button type="button" className="btn small agentium-export zip" disabled>⬇ Download All Invoices (.ZIP)</button>
            <button type="button" className="btn small agentium-export xlsx" disabled>⬇ Download Master Excel (.XLSX)</button>
          </>}
        </span>
      </div>

      <section className="agentium-combined" aria-label="Combined total, all companies">
        <div className="agentium-combined-main">
          <div className="agentium-combined-label">Combined grand total · all 3 companies</div>
          <div className="agentium-combined-total">{combined ? showNumber(combined.total, true) : "…"}</div>
          <div className="agentium-combined-range">
            {!combined ? "…" : combined.from ? `${showDate(combined.from)} – ${showDate(combined.to)}` : "No invoices yet"}
          </div>
        </div>
        <div className="agentium-combined-stats">
          <div><span className="agentium-combined-num">{combined ? combined.count.toLocaleString("en-US") : "…"}</span><span>Invoices</span></div>
          <div><span className="agentium-combined-num">{combined ? showNumber(combined.tokens) : "…"}</span><span>Tokens</span></div>
        </div>
        {combined && combined.count > 0 && (
          <div className="agentium-combined-split">
            <div className="agentium-combined-bar" aria-hidden="true">
              {combined.shares.filter(x => x.pct > 0).map(x => <span key={x.id} className={`ag-${x.id}`} style={{ width: `${x.pct}%` }} />)}
            </div>
            <div className="agentium-combined-legend">
              {combined.shares.map(x => <span key={x.id} className={`ag-${x.id}`}><i />{x.name} <b>{x.pct.toFixed(1)}%</b></span>)}
            </div>
          </div>
        )}
      </section>

      <div className="agentium-cards">
        {AGENTIUM_COMPANIES.map(c => {
          const s = state?.summaries.find(x => x.company === c.id);
          const busy = uploading?.company === c.id;
          return (
            <div key={c.id} role="button" tabIndex={0} aria-pressed={company === c.id}
              className={`agentium-card ag-${c.id}${company === c.id ? " on" : ""}`}
              onClick={() => { setCompany(c.id); setEditing(null); }}
              onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setCompany(c.id); setEditing(null); } }}>
              <div className="agentium-card-name"><span className="agentium-dot" aria-hidden="true" />{c.name}</div>
              <div className="agentium-card-total">{s ? showNumber(s.total, true) : "…"}</div>
              <div className="agentium-card-label">Total amount</div>
              <div className="agentium-card-range">
                {!s ? "…" : s.from ? `${showDate(s.from)} – ${showDate(s.to)}` : "No invoices yet"}
              </div>
              <div className="agentium-card-meta">
                {s && s.count > 0 && <><span className="agentium-badge">{s.count} invoice{s.count === 1 ? "" : "s"}</span><span>{showNumber(s.tokens)} tokens</span></>}
                {s && s.needsReview > 0 && <span className="chip warn agentium-badge-warn">{s.needsReview} to check</span>}
              </div>
              <label className={`btn small file-btn agentium-upload${uploading ? " disabled" : ""}`} onClick={e => e.stopPropagation()}>
                {busy ? `Reading ${uploading.done + 1 > uploading.total ? uploading.total : uploading.done + 1} of ${uploading.total}…` : "Upload invoice"}
                <input type="file" multiple accept={AGENTIUM_ACCEPT} hidden disabled={!!uploading}
                  onChange={e => { void upload(c.id, e.target.files); e.target.value = ""; }} />
              </label>
            </div>
          );
        })}
      </div>

      {report && (
        <div className="agentium-report">
          <div className="agentium-report-head">
            <b>Last upload · {companyName(report.company)}</b>
            <button type="button" className="icon-btn" aria-label="Close upload report" onClick={() => setReport(null)}>×</button>
          </div>
          <ul>
            {report.results.map((r, i) => (
              <li key={i}>
                <span className={`chip ${r.status === "added" ? "ok" : "warn"}`}>{r.status === "added" ? "Added" : r.status === "duplicate" ? "Duplicate" : "Not read"}</span>
                <span className="agentium-report-file">{r.fileName}</span>
                <span className="agentium-report-msg">{r.message}
                  {r.added.length === 1 && ` · ${showDate(r.added[0].date)} · ${showNumber(r.added[0].amount, true)}${r.added[0].tokens ? ` · ${showNumber(r.added[0].tokens)} tokens` : ""}${r.added[0].wallet ? ` · wallet ${shortWallet(r.added[0].wallet)}` : ""}`}
                </span>
                {r.warnings.map((w, j) => <span key={j} className="hint warn agentium-report-warn">{w}</span>)}
              </li>
            ))}
          </ul>
        </div>
      )}

      <section className="form-card agentium-table-card">
        <div className="agentium-table-head">
          <span className="seg agentium-tabs" role="tablist" aria-label="Company">
            {AGENTIUM_COMPANIES.map(c => (
              <button type="button" role="tab" aria-selected={company === c.id} key={c.id} className={`ag-${c.id}${company === c.id ? " on" : ""}`}
                onClick={() => { setCompany(c.id); setEditing(null); }}>{c.name}</button>
            ))}
          </span>
          <span className="agentium-table-tools">
            <button type="button" className="btn small agentium-add" disabled={editing !== null} onClick={() => startEdit(null)}>+ Add invoice</button>
            {rows.length > 0
              ? <a className="btn small agentium-csv" href={`/api/agentium/${company}.csv`} download>↓ Download CSV</a>
              : <button type="button" className="btn small agentium-csv" disabled>↓ Download CSV</button>}
          </span>
        </div>

        <div className="agentium-table">
          <table>
            <thead><tr><th>#</th><th>Date</th><th className="num">Amount</th><th className="num">Tokens</th><th>Wallet Address</th><th>Source File</th><th>Actions</th></tr></thead>
            <tbody>
              {editing === "new" && editRow("new", "New", "Manual entry")}
              {rows.map((r, i) => editing === r.id ? editRow(r.id, String(i + 1), r.sourceFile ?? "Manual entry") : (
                <tr key={r.id} className={!r.date || !r.amount ? "agentium-missing" : ""}>
                  <td>{i + 1}</td>
                  <td>{r.date ? showDate(r.date) : <span className="chip warn">Missing</span>}</td>
                  <td className="num mono">{r.amount ? showNumber(r.amount, true) : <span className="chip warn">Missing</span>}</td>
                  <td className="num mono">{r.tokens ? showNumber(r.tokens) : "—"}</td>
                  <td className="mono agentium-wallet" title={r.wallet ?? undefined}>{r.wallet ? shortWallet(r.wallet) : <span className="muted">—</span>}</td>
                  <td className="agentium-file">
                    {r.sourceFile && r.fileHash ? (
                      <span className="agentium-file-links">
                        {/\.(pdf|csv)$/iu.test(r.sourceFile)
                          ? <a href={`/api/agentium/invoices/${r.id}/file`} target="_blank" rel="noopener" title={`View ${r.sourceFile}`}>{r.sourceFile}</a>
                          : <span title={r.sourceFile}>{r.sourceFile}</span>}
                        <a className="agentium-dl" href={`/api/agentium/invoices/${r.id}/file?download=1`} download title={`Download ${r.sourceFile}`} aria-label={`Download ${r.sourceFile}`}>↓ Download</a>
                      </span>
                    ) : r.sourceFile ?? <span className="muted">Manual entry</span>}
                  </td>
                  <td className="agentium-actions">
                    <button type="button" className="btn small ghost" disabled={editing !== null} onClick={() => startEdit(r)}>Edit</button>
                    <button type="button" className="btn small ghost danger-text" disabled={editing !== null} onClick={() => void remove(r)}>Delete</button>
                  </td>
                </tr>
              ))}
              {!rows.length && editing !== "new" && (
                <tr><td colSpan={7} className="agentium-empty">{state ? `No invoices for ${companyName(company)} yet — upload one in its box above, or add one by hand.` : "Loading…"}</td></tr>
              )}
            </tbody>
            {rows.length > 0 && summary && (
              <tfoot><tr>
                <td></td><td>Total</td>
                <td className="num mono">{showNumber(summary.total, true)}</td>
                <td className="num mono">{showNumber(summary.tokens)}</td>
                <td colSpan={3}></td>
              </tr></tfoot>
            )}
          </table>
        </div>
      </section>
    </div>
  );
}
