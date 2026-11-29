import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabase } from "./client";
import { AUTH_REQUIRED, IDLE_LOCK_MINUTES, isAuthConfigured } from "./config";
import { onAuthRequired } from "./authEvents";
import {
  readSession, signInWithPassword, signOutAndWipe, startEnroll, submitNewPassword, verifyCode, type SessionInfo,
} from "./authService";
import { decideStep, idleExpired, type BlockReason, type Profile, type Role, type Step } from "./flow";

export type AuthStatus = "disabled" | "loading" | Step | "locked";

export interface AuthValue {
  enabled: boolean;
  required: boolean;
  status: AuthStatus;
  blockReason?: BlockReason;
  /** "unknown" until a verified, active person is signed in. Always comes from the database, never from the browser. */
  role: Role | "unknown";
  profile: Profile | null;
  email: string;
  /** True when the sign-in screen should be showing. */
  showScreen: boolean;
  /** The screen was opened by the person or by a refused request, and may be closed again. */
  dismissible: boolean;
  openSignIn: () => void;
  closeSignIn: () => void;
  signIn: (email: string, password: string) => Promise<string | null>;
  changePassword: (newPassword: string) => Promise<string | null>;
  startEnroll: () => Promise<{ factorId: string; qr: string; secret: string } | string>;
  verify: (code: string, factorId?: string) => Promise<string | null>;
  factorId: string | null;
  unlock: (password: string) => Promise<string | null>;
  lock: () => void;
  signOut: () => Promise<void>;
}

const NOT_AVAILABLE = async () => "Sign-in is not available.";
export const DISABLED: AuthValue = {
  enabled: false, required: false, status: "disabled", role: "unknown", profile: null, email: "",
  showScreen: false, dismissible: false, factorId: null,
  openSignIn: () => {}, closeSignIn: () => {}, signIn: NOT_AVAILABLE, changePassword: NOT_AVAILABLE,
  startEnroll: NOT_AVAILABLE, verify: NOT_AVAILABLE, unlock: NOT_AVAILABLE, lock: () => {}, signOut: async () => {},
};

export const AuthContext = createContext<AuthValue>(DISABLED);

/** The signed-in person, their role and the sign-in actions. With sign-in off it is inert. */
export const useAuth = () => useContext(AuthContext);
/** The role for the current person. "unknown" until sign-in is complete. */
export const useCurrentRole = (): Role | "unknown" => useContext(AuthContext).role;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [client, setClient] = useState<SupabaseClient | null>(null);
  const [status, setStatus] = useState<AuthStatus>(isAuthConfigured ? "loading" : "disabled");
  const [blockReason, setBlockReason] = useState<BlockReason | undefined>();
  const [info, setInfo] = useState<SessionInfo | null>(null);
  const [promptOpen, setPromptOpen] = useState(false);
  const lastActivity = useRef(Date.now());
  const clientRef = useRef<SupabaseClient | null>(null);

  const refresh = useCallback(async (c?: SupabaseClient | null) => {
    const cl = c ?? clientRef.current;
    if (!cl) return;
    const session = await readSession(cl);
    setInfo(session);
    if (!session) {
      setStatus("signed_out");
      setBlockReason(undefined);
      return;
    }
    const { step, reason } = decideStep(session);
    setBlockReason(reason);
    setStatus(step);
    if (step === "signed_in") setPromptOpen(false);
    lastActivity.current = Date.now();
  }, []);

  // Load the library, then read the stored session.
  useEffect(() => {
    if (!isAuthConfigured) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    getSupabase().then(async (c) => {
      if (cancelled || !c) return;
      clientRef.current = c;
      setClient(c);
      await refresh(c);
      const { data } = c.auth.onAuthStateChange((event) => {
        if (event === "SIGNED_OUT") {
          setInfo(null);
          setStatus("signed_out");
        } else if (event === "TOKEN_REFRESHED") {
          // The token changed behind the scenes. Keep the screen as it is.
        }
      });
      unsubscribe = () => data.subscription.unsubscribe();
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [refresh]);

  // The server refused a request and wants a sign-in.
  useEffect(
    () =>
      onAuthRequired(() => {
        if (!isAuthConfigured) return;
        setPromptOpen(true);
        void refresh();
      }),
    [refresh],
  );

  // Lock the screen after a period of no activity (shared phones).
  useEffect(() => {
    if (status !== "signed_in") return;
    const touch = () => {
      lastActivity.current = Date.now();
    };
    const events = ["pointerdown", "keydown", "touchstart", "scroll"] as const;
    for (const e of events) window.addEventListener(e, touch, { passive: true });
    // Check a few times per timeout (at most every 10 s, at least every second).
    const every = Math.max(1000, Math.min(10_000, (IDLE_LOCK_MINUTES * 60_000) / 4));
    const timer = setInterval(() => {
      if (idleExpired(lastActivity.current, Date.now(), IDLE_LOCK_MINUTES)) setStatus("locked");
    }, every);
    const onVisible = () => {
      if (document.visibilityState === "visible" && idleExpired(lastActivity.current, Date.now(), IDLE_LOCK_MINUTES)) setStatus("locked");
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      for (const e of events) window.removeEventListener(e, touch);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [status]);

  const profile = info && info.profile && info.profile !== "error" ? info.profile : null;
  const email = info?.email ?? "";

  const signIn = useCallback(async (e: string, p: string) => {
    if (!clientRef.current) return "Sign-in is not available.";
    const err = await signInWithPassword(clientRef.current, e, p);
    if (!err) await refresh();
    return err;
  }, [refresh]);

  const changePassword = useCallback(async (pw: string) => {
    if (!clientRef.current) return "Sign-in is not available.";
    const err = await submitNewPassword(clientRef.current, email, pw);
    if (!err) await refresh();
    return err;
  }, [email, refresh]);

  const enroll = useCallback(async () => {
    if (!clientRef.current) return "Sign-in is not available.";
    return startEnroll(clientRef.current);
  }, []);

  const verify = useCallback(async (code: string, factorId?: string) => {
    if (!clientRef.current) return "Sign-in is not available.";
    const id = factorId ?? info?.factorId;
    if (!id) return "Authenticator app not found. Please sign in again.";
    const err = await verifyCode(clientRef.current, id, code);
    if (!err) await refresh();
    return err;
  }, [info, refresh]);

  const unlock = useCallback(async (password: string) => {
    if (!clientRef.current) return "Sign-in is not available.";
    const err = await signInWithPassword(clientRef.current, email, password);
    if (!err) await refresh();
    return err;
  }, [email, refresh]);

  const signOut = useCallback(async () => {
    if (clientRef.current) await signOutAndWipe(clientRef.current);
    // A fresh page clears everything held in memory, too.
    window.location.hash = "";
    window.location.reload();
  }, []);

  const value = useMemo<AuthValue>(() => {
    if (!isAuthConfigured) return DISABLED;
    const signedIn = status === "signed_in";
    const mustAct = status === "blocked" || status === "password_change" || status === "mfa_enroll" || status === "mfa_challenge" || status === "locked";
    const gate = AUTH_REQUIRED && status !== "signed_in";
    const prompt = status === "signed_out" && promptOpen;
    return {
      enabled: true,
      required: AUTH_REQUIRED,
      status,
      blockReason,
      role: signedIn && profile ? profile.role : "unknown",
      profile: signedIn ? profile : null,
      email,
      factorId: info?.factorId ?? null,
      showScreen: status !== "disabled" && (mustAct || gate || prompt),
      dismissible: prompt && !AUTH_REQUIRED,
      openSignIn: () => setPromptOpen(true),
      closeSignIn: () => setPromptOpen(false),
      signIn, changePassword, startEnroll: enroll, verify, unlock,
      lock: () => status === "signed_in" && setStatus("locked"),
      signOut,
    };
  }, [status, blockReason, profile, email, info, promptOpen, signIn, changePassword, enroll, verify, unlock, signOut]);

  void client;
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
