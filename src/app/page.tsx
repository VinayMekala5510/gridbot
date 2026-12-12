"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { gridModelOf } from "@/shared/types";
import type { Snapshot } from "@/shared/types";
import { BotCard } from "./components/BotCard";
import { AccountSettings } from "./components/AccountSettings";
import { BotParameters } from "./components/BotParameters";
import { PriceAlerts } from "./components/PriceAlerts";
import { Invoices } from "./components/Invoices";
import { BotTile, botTag } from "./components/BotTile";
import { ThemeToggle } from "./components/ThemeToggle";
import { api, fmtPnl, pnlClass } from "./lib/client";

type Toast = { id: number; kind: "ok" | "error"; text: string };
type Filter = "all" | "active" | "stopped";
type View = "dashboard" | "accounts" | "new-bot" | "alerts" | "invoices";
const VIEWS: { id: View; label: string; icon: string }[] = [
  { id: "dashboard", label: "Dashboard", icon: "▦" },
  { id: "accounts", label: "Account Settings", icon: "⚿" },
  { id: "new-bot", label: "Bot Parameters", icon: "＋" },
  { id: "alerts", label: "Price Alerts", icon: "⚑" },
  { id: "invoices", label: "INVOICE BUILDER", icon: "▤" },
];
const ACTIVE_KEY = "gridbot.activeAccount";

export default function Dashboard() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [connected, setConnected] = useState(false);
  const [activeAccountId, setActiveAccountId] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [killing, setKilling] = useState(false);
  const [user, setUser] = useState<string | null>(null);
  const [view, setView] = useState<View>("dashboard");
  const [detailId, setDetailId] = useState<number | null>(null);
  const toastId = useRef(0);

  // The current page lives in the URL hash (#accounts, #new-bot, #bot-12) so refresh and back/forward keep it.
  useEffect(() => {
    const read = () => {
      const h = window.location.hash.slice(1);
      const bot = /^bot-(\d+)$/u.exec(h);
      setDetailId(bot ? Number(bot[1]) : null);
      setView(VIEWS.some(v => v.id === h) ? (h as View) : "dashboard");
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  function go(next: View) {
    if (window.location.hash !== `#${next}`) window.location.hash = next;
    setView(next);
    setDetailId(null);
    window.scrollTo({ top: 0 });
  }

  function openBot(id: number) {
    window.location.hash = `bot-${id}`;
    setView("dashboard");
    setDetailId(id);
    window.scrollTo({ top: 0 });
  }

  const detailBot = detailId === null ? null : snap?.bots.find(b => b.id === detailId) ?? null;

  const notify = useCallback((kind: Toast["kind"], text: string) => {
    const id = ++toastId.current;
    setToasts(t => [...t, { id, kind, text }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), kind === "error" ? 9000 : 4500);
  }, []);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(ACTIVE_KEY);
      if (saved) setActiveAccountId(Number(saved));
    } catch { /* storage unavailable */ }
    api<{ user: string | null }>("/api/me").then(r => setUser(r.user)).catch(() => undefined);
    const source = new EventSource("/api/stream");
    source.onmessage = e => { setSnap(JSON.parse(e.data) as Snapshot); setConnected(true); };
    source.onerror = () => {
      setConnected(false);
      // Session expired → back to the login page.
      fetch("/api/me").then(r => { if (r.status === 401) window.location.replace("/login"); }).catch(() => undefined);
    };
    return () => source.close();
  }, []);

  async function logout() {
    await api("/api/logout", "POST").catch(() => undefined);
    window.location.replace("/login");
  }

  // Price alerts that fire while the dashboard is open: toast + short beep.
  const alertSeen = useRef<Map<number, string> | null>(null);
  useEffect(() => {
    if (!snap) return;
    const prev = alertSeen.current;
    const next = new Map(snap.alerts.map(a => [a.id, a.status] as const));
    if (prev) {
      for (const a of snap.alerts) {
        if (a.status === "watching" || prev.get(a.id) === a.status || !prev.has(a.id)) continue;
        notify("error", `Price alert: ${a.symbol} ${a.status === "triggered_upper" ? "reached the upper limit" : "reached the lower limit"} at ${a.triggeredPrice}`);
        beep();
      }
    }
    alertSeen.current = next;
  }, [snap, notify]);

  // Drop a stale active-account selection (e.g. account deleted elsewhere).
  useEffect(() => {
    if (snap && activeAccountId !== null && !snap.accounts.some(a => a.id === activeAccountId)) chooseAccount(null);
  }, [snap, activeAccountId]);

  function chooseAccount(id: number | null) {
    setActiveAccountId(id);
    try { id === null ? localStorage.removeItem(ACTIVE_KEY) : localStorage.setItem(ACTIVE_KEY, String(id)); } catch { /* ignore */ }
  }

  async function killAll() {
    if (!window.confirm("MASTER KILL SWITCH\n\nStop EVERY bot and cancel ALL open orders on every connected live account (including orders not placed by these bots)?")) return;
    setKilling(true);
    try {
      const res = await api<{ bots: number; accountCancels: { account: string; canceled: number; failed: number; error?: string }[] }>("/api/kill-all", "POST");
      const problems = res.accountCancels.filter(a => a.failed || a.error);
      notify(problems.length ? "error" : "ok",
        `Emergency stop: ${res.bots} bot(s) stopped. ` +
        (res.accountCancels.length ? res.accountCancels.map(a => `${a.account}: ${a.error ? `ERROR ${a.error}` : `${a.canceled} canceled${a.failed ? `, ${a.failed} FAILED` : ""}`}`).join("; ") : "No live accounts."));
    } catch (err) {
      notify("error", (err as Error).message);
    } finally {
      setKilling(false);
    }
  }

  // Search: bots whose symbol (or name) matches come first; the rest stay below, dimmed.
  const q = query.trim().toUpperCase().replace(/[-_/ ]/gu, "");
  const matches = (b: { config: { symbol: string; name: string } }) =>
    q !== "" && (b.config.symbol.toUpperCase().replace(/[-_/ ]/gu, "").includes(q) || b.config.name.toUpperCase().includes(query.trim().toUpperCase()));
  const bots = (snap?.bots ?? [])
    .filter(b => filter === "all" ? true : filter === "active" ? b.status === "running" || b.status === "idle" : !(b.status === "running" || b.status === "idle"))
    .sort((a, b) => Number(matches(b)) - Number(matches(a)));

  return (
    <div className="app">
      <header className="topbar">
        {/* String Metaverse logo; the dark-theme copy has its tagline in light text. */}
        <div className="brand brand-logo" aria-label="String Metaverse Ltd.">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="brand-img on-dark" src="/brand/string-metaverse-logo-dark.png" alt="String Metaverse Ltd. — A Web3.0 Enterprise" width={691} height={160} />
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="brand-img on-light" src="/brand/string-metaverse-logo.png" alt="String Metaverse Ltd. — A Web3.0 Enterprise" width={691} height={160} />
        </div>
        <div className="topbar-right">
          {snap?.storage === "memory" && <span className="chip warn">In-memory storage</span>}
          <span className={`conn ${connected ? "on" : "off"}`}><i />{connected ? "Live" : "Reconnecting…"}</span>
          <ThemeToggle />
          {user && <span className="user-chip">{user}</span>}
          <button className="btn ghost small" onClick={logout}>Log out</button>
        </div>
      </header>

      <div className="shell">
        <nav className="sidebar nav" aria-label="Main">
          {VIEWS.map(v => (
            <button key={v.id} className={`nav-item ${view === v.id ? "on" : ""}`} aria-current={view === v.id ? "page" : undefined} onClick={() => go(v.id)}>
              <span className="nav-icon">{v.icon}</span>
              <span className="nav-label">{v.label}</span>
              {v.id === "dashboard" && snap && <span className="nav-count">{snap.totals.runningBots}</span>}
              {v.id === "accounts" && snap && <span className="nav-count">{snap.accounts.length}</span>}
              {v.id === "alerts" && snap && <span className={`nav-count${snap.alerts.some(a => a.status !== "watching") ? " hot" : ""}`}
                title="Alerts still waiting for their limit (triggered alerts are not counted)">{snap.alerts.filter(a => a.status === "watching").length}</span>}
            </button>
          ))}
        </nav>

        <main className="main">
          {view === "accounts" && (
            <AccountSettings accounts={snap?.accounts ?? []} activeAccountId={activeAccountId} onActiveAccount={chooseAccount} notify={notify} />
          )}
          {view === "alerts" && <PriceAlerts alerts={snap?.alerts ?? []} now={snap?.serverTime ?? Date.now()} notify={notify} />}
          {view === "invoices" && <Invoices notify={notify} />}
          {view === "new-bot" && (
            <BotParameters accounts={snap?.accounts ?? []} activeAccountId={activeAccountId} notify={notify} onCreated={() => go("dashboard")} />
          )}
          {view === "dashboard" && detailId !== null && (
            <div className="page detail-page">
              <button className="back-btn" onClick={() => go("dashboard")}>← Back to bots</button>
              {detailBot && snap ? (
                <>
                  <div className="detail-meta">
                    <span className={`tile-tag ${gridModelOf(detailBot.config)}`}>{gridModelOf(detailBot.config).toUpperCase()}</span>
                    <span className="tile-hash">#{botTag(detailBot)}</span>
                    <span className="muted small">Started {new Date(detailBot.createdAt).toLocaleString("en-US")}
                      {detailBot.stoppedAt ? ` · Stopped ${new Date(detailBot.stoppedAt).toLocaleString("en-US")}` : ""}</span>
                  </div>
                  <BotCard bot={detailBot} now={snap.serverTime} notify={notify} onRemoved={() => go("dashboard")} />
                </>
              ) : (
                <div className="placeholder">{snap ? "This bot is no longer on the dashboard." : "Loading…"}</div>
              )}
            </div>
          )}
          {view === "dashboard" && detailId === null && <>
          <section className="overview">
            <div className="stat"><span>RTP PnL</span><b className={`mono ${pnlClass(snap?.totals.rtpPnl ?? 0)}`}>{snap ? fmtPnl(snap.totals.rtpPnl) : "—"}</b><small>completed roundtrips, all bots</small></div>
            <div className="stat"><span>Square-off PnL</span><b className={`mono ${pnlClass(snap?.totals.squareoffPnl ?? 0)}`}>{snap ? fmtPnl(snap.totals.squareoffPnl) : "—"}</b><small>basket square-offs, all basket-grid bots</small></div>
            <div className="stat"><span>Recovery RTP PnL</span><b className={`mono ${pnlClass(snap?.totals.recoveryPnl ?? 0)}`}>{snap ? fmtPnl(snap.totals.recoveryPnl) : "—"}</b><small>{snap ? `${snap.totals.recoveryRtps} Recovery RTP${snap.totals.recoveryRtps === 1 ? "" : "s"}, after fees` : "Recovery-grid, all bots"}</small></div>
            <div className="stat"><span>Running bots</span><b className="mono">{snap ? snap.totals.runningBots : "—"}</b><small>of {snap?.totals.totalBots ?? 0} on dashboard</small></div>
            <div className="stat"><span>Completed roundtrips</span><b className="mono">{snap ? snap.totals.roundtrips : "—"}</b><small>entry + target both filled</small></div>
            <button className="kill-all" onClick={killAll} disabled={killing || !snap}>
              <span className="kill-icon">⏻</span>
              <span><b>{killing ? "STOPPING ALL…" : "MASTER KILL SWITCH"}</b><small>Emergency stop all · cancel all orders</small></span>
            </button>
          </section>

          <div className="list-head">
            <h2>Bot instances <button className="btn primary small" onClick={() => go("new-bot")}>＋ New bot</button></h2>
            <input className="bot-search" type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search symbol or bot name…" aria-label="Search bots by symbol or name" />
            {query.trim() && <span className="muted small">{bots.filter(matches).length} match{bots.filter(matches).length === 1 ? "" : "es"}</span>}
            <div className="seg" role="group" aria-label="Filter bots">
              {(["all", "active", "stopped"] as Filter[]).map(f => (
                <button key={f} className={filter === f ? "on" : ""} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                  {f[0].toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
          </div>

          {!snap ? <div className="placeholder">Connecting to the bot server…</div>
            : bots.length === 0 ? (
              <div className="placeholder">
                {snap.bots.length === 0
                  ? <>No bots yet. <button className="link-btn inline-link" onClick={() => go("new-bot")}>Create one in Bot Parameters</button>. Start with Paper mode to test your settings.</>
                  : "No bots match this filter."}
              </div>
            ) : (
              <div className="tiles">{bots.map(b => <BotTile key={b.id} bot={b} onOpen={() => openBot(b.id)} dimmed={query.trim() !== "" && !matches(b)} />)}</div>
            )}
          </>}
        </main>
      </div>

      <div className="toasts" aria-live="polite">
        {toasts.map(t => <div key={t.id} className={`toast ${t.kind}`}>{t.text}</div>)}
      </div>
    </div>
  );
}

/** Short two-tone beep (browsers only play sound after the page has been clicked once). */
function beep() {
  try {
    const ctx = new AudioContext();
    [880, 1320].forEach((hz, i) => {
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.frequency.value = hz;
      gain.gain.setValueAtTime(0.15, ctx.currentTime + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.18 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.18);
      osc.stop(ctx.currentTime + i * 0.18 + 0.17);
    });
    setTimeout(() => void ctx.close(), 800);
  } catch { /* audio unavailable */ }
}
