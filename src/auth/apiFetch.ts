import { getSupabase } from "./client";
import { emitAuthRequired } from "./authEvents";

/** Reasons the server gives when the person has to sign in (again) or finish setting up. */
const AUTH_CODES = new Set(["sign_in_required", "invalid_token", "mfa_required", "password_change_required"]);

export async function getAccessToken(): Promise<string | null> {
  try {
    const client = await getSupabase();
    if (!client) return null;
    const { data } = await client.auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

/**
 * The one way the app calls its own API. It adds the person's sign-in token when there is one,
 * and tells the sign-in screen when the server asks the person to sign in again.
 * With sign-in off it is exactly fetch().
 */
export async function apiFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
  fetchFn: typeof fetch = (...args) => fetch(...args),
): Promise<Response> {
  const token = await getAccessToken();
  const headers = new Headers(init.headers);
  if (token && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);

  const res = await fetchFn(input, { ...init, headers });

  if (res.status === 401 || res.status === 403) {
    try {
      const body = await res.clone().json();
      if (body && typeof body.code === "string" && AUTH_CODES.has(body.code)) emitAuthRequired(body.code);
    } catch {
      /* not JSON: nothing to announce */
    }
  }
  return res;
}
