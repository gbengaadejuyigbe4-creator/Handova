import type { SupabaseClient } from "@supabase/supabase-js";
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL, isAuthConfigured } from "./config";

let pending: Promise<SupabaseClient | null> | null = null;

/**
 * The Supabase client, loaded only when it is first needed so the library is not part of the first
 * download (useful on slow connections). Resolves to null when sign-in is not configured.
 */
export function getSupabase(): Promise<SupabaseClient | null> {
  if (!isAuthConfigured) return Promise.resolve(null);
  if (!pending) {
    pending = import("@supabase/supabase-js").then(({ createClient }) =>
      createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "handova-auth" },
      }),
    );
  }
  return pending;
}
