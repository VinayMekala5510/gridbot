"use client";
import { useEffect, useRef, useState } from "react";

/** One open question: its message and how to answer it. */
interface Ask { message: string; resolve: (ok: boolean) => void }

let open: ((ask: Ask) => void) | null = null;

/**
 * The dashboard's confirmation dialog, used instead of the browser's `window.confirm()`.
 * Resolves true on "Yes", false on "Cancel", Esc or a click outside the card.
 */
export function confirmAction(message: string): Promise<boolean> {
  // <ConfirmHost/> is mounted with the dashboard; without it nothing is confirmed, so nothing runs.
  if (!open) return Promise.resolve(false);
  const show = open;
  return new Promise(resolve => show({ message, resolve }));
}

/** Renders the centred "Are you sure?" card. Mount once, at the top of the dashboard. */
export function ConfirmHost() {
  const [ask, setAsk] = useState<Ask | null>(null);
  const current = useRef<Ask | null>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const yesBtn = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    open = next => {
      current.current?.resolve(false); // a newer question replaces an unanswered one
      current.current = next;
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setAsk(next);
    };
    return () => { open = null; current.current?.resolve(false); current.current = null; };
  }, []);

  const answer = (ok: boolean) => {
    current.current?.resolve(ok);
    current.current = null;
    setAsk(null);
    returnFocus.current?.focus?.();
  };

  useEffect(() => {
    if (!ask) return;
    // Cancel has focus first, so a stray Enter or Space never confirms by accident.
    cancelBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); answer(false); }
      else if (e.key === "Tab") {
        // Keep Tab on the two buttons while the dialog is open.
        e.preventDefault();
        (document.activeElement === yesBtn.current ? cancelBtn : yesBtn).current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = overflow; };
  }, [ask]);

  if (!ask) return null;
  return (
    <div className="confirm-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) answer(false); }}>
      <div className="confirm-card" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-message">
        <div className="confirm-icon" aria-hidden="true">!</div>
        <h2 id="confirm-title" className="confirm-title">Are you sure?</h2>
        <p id="confirm-message" className="confirm-message">{ask.message}</p>
        <div className="confirm-actions">
          <button ref={yesBtn} type="button" className="confirm-yes" onClick={() => answer(true)}>Yes</button>
          <button ref={cancelBtn} type="button" className="confirm-cancel" onClick={() => answer(false)}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
