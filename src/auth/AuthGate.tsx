import type { ReactNode } from "react";
import { useAuth } from "./AuthContext";
import SignInScreen from "./SignInScreen";

/**
 * Wraps the whole app. It shows the sign-in screen when it is needed and, when sign-in is required
 * (Stage 2), keeps the app itself from rendering until the person is signed in.
 * While the screen is locked the app stays in place behind it, so nothing in progress is lost, but it
 * cannot be reached by keyboard or screen reader.
 */
export default function AuthGate({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const hideApp = auth.enabled && auth.required && auth.status !== "signed_in";
  const locked = auth.status === "locked";

  return (
    <>
      {auth.showScreen && <SignInScreen />}
      {!hideApp && (
        <div inert={locked || auth.showScreen} aria-hidden={locked || auth.showScreen || undefined}>
          {children}
        </div>
      )}
    </>
  );
}
