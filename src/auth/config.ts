/// <reference types="vite/client" />
/**
 * Sign-in settings, read at build time from Vercel's environment variables.
 * The two Supabase values are public by design (the publishable key is safe in a browser).
 * With either missing, sign-in is simply off and the app behaves as it always has.
 */
const env = import.meta.env as Record<string, string | undefined>;

export const SUPABASE_URL = (env.VITE_SUPABASE_URL ?? "").trim();
export const SUPABASE_PUBLISHABLE_KEY = (env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "").trim();
export const isAuthConfigured = SUPABASE_URL !== "" && SUPABASE_PUBLISHABLE_KEY !== "";

/** Stage 2: when "true", the whole app waits behind sign-in. Off by default (Stage 1: only the API is protected). */
export const AUTH_REQUIRED = env.VITE_AUTH_REQUIRED === "true";

/**
 * Minutes of no activity before the screen locks. PLACEHOLDER: the hospital's leadership should set
 * the real value. Override per build with VITE_IDLE_LOCK_MINUTES.
 */
const configured = Number(env.VITE_IDLE_LOCK_MINUTES);
export const IDLE_LOCK_MINUTES = Number.isFinite(configured) && configured > 0 ? configured : 10;

export const LAST_USER_KEY = "handova_last_user";
