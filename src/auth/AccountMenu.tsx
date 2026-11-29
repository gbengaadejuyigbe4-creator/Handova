import { useEffect, useRef, useState } from "react";
import { Lock, LogIn, UserRound } from "lucide-react";
import { useAuth } from "./AuthContext";
import { ROLE_LABEL } from "./flow";

/** The account control in the header: Sign in when signed out; role, Lock and Sign out when signed in. */
export default function AccountMenu() {
  const auth = useAuth();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) {
        setOpen(false);
        setConfirming(false);
      }
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  if (!auth.enabled || auth.status === "loading") return null;

  if (auth.status !== "signed_in" || !auth.profile) {
    return (
      <button onClick={auth.openSignIn} aria-label="Sign in" className="flex items-center gap-1.5 px-2 min-h-[44px] text-sm font-bold text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white">
        <LogIn size={18} aria-hidden="true" />
        <span className="hidden sm:inline">Sign in</span>
      </button>
    );
  }

  const role = ROLE_LABEL[auth.profile.role];
  const name = auth.profile.full_name?.trim();

  return (
    <div className="relative" ref={box}>
      <button
        onClick={() => setOpen((v) => !v)} aria-haspopup="true" aria-expanded={open} aria-label={`Account: ${role}`}
        className="flex items-center gap-1.5 px-2 min-h-[44px] text-sm font-bold text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white"
      >
        <UserRound size={18} aria-hidden="true" />
        <span className="hidden sm:inline">{role}</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full mt-1 w-64 z-40 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-1)] p-3 text-sm">
          <p className="font-bold">{name || role}</p>
          {name && <p className="text-slate-700 dark:text-slate-300">{role}</p>}
          <p className="text-slate-700 dark:text-slate-300 break-all mb-3">{auth.email}</p>
          {confirming ? (
            <div>
              <p className="mb-2 leading-snug">Signing out removes drafts and past reports from this device. Continue?</p>
              <div className="flex gap-2">
                <button onClick={auth.signOut} className="btn-primary flex-1">Sign out</button>
                <button onClick={() => setConfirming(false)} className="btn-secondary flex-1">Cancel</button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <button onClick={() => { setOpen(false); auth.lock(); }} className="btn-secondary w-full">
                <Lock size={16} aria-hidden="true" /> Lock screen
              </button>
              <button onClick={() => setConfirming(true)} className="btn-secondary w-full">Sign out</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
