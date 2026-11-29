import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import Logo from "../components/Logo";
import { useAuth } from "./AuthContext";
import { BLOCK_MESSAGE } from "./flow";

/** Shows the right step for where the person is: sign in, new password, authenticator setup, code, blocked or locked. */
export default function SignInScreen() {
  const auth = useAuth();

  let body: ReactNode;
  switch (auth.status) {
    case "loading":
      body = <p className="text-[15px] text-slate-700 dark:text-slate-300">Checking your sign-in…</p>;
      break;
    case "password_change":
      body = <PasswordChangeStep />;
      break;
    case "mfa_enroll":
      body = <EnrollStep />;
      break;
    case "mfa_challenge":
      body = <CodeStep />;
      break;
    case "blocked":
      body = <BlockedStep />;
      break;
    case "locked":
      body = <LockedStep />;
      break;
    default:
      body = <SignInStep />;
  }

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-[var(--surface-1)]" role="dialog" aria-modal="true" aria-label="Sign in to Handova">
      <div className="min-h-full flex flex-col items-center justify-center px-5 py-10">
        <div className="w-full max-w-sm">
          <div className="flex items-center justify-between mb-8">
            <div className="flex items-center gap-2">
              <Logo size={32} />
              <span className="font-display text-xl font-semibold">Handova</span>
            </div>
            {auth.dismissible && (
              <button onClick={auth.closeSignIn} aria-label="Close sign-in" className="p-2 text-slate-600 hover:text-slate-900 dark:hover:text-white">
                <X size={20} aria-hidden="true" />
              </button>
            )}
          </div>
          {body}
        </div>
      </div>
    </div>
  );
}

// ---- small pieces ---------------------------------------------------------------------------

function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-5">
      <h1 className="font-display text-2xl font-semibold mb-1">{title}</h1>
      {children && <p className="text-[15px] text-slate-700 dark:text-slate-300 leading-relaxed">{children}</p>}
    </div>
  );
}

function Problem({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="text-sm font-bold text-red-700 dark:text-red-400 mb-3">
      {message}
    </p>
  );
}

function useAutoFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return ref;
}

function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="text-sm font-bold text-teal-800 dark:text-teal-300 underline underline-offset-2 min-h-[44px]">
      {children}
    </button>
  );
}

// ---- steps ------------------------------------------------------------------------------------

function SignInStep() {
  const auth = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const first = useAutoFocus<HTMLInputElement>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    const err = await auth.signIn(email, password);
    if (err) {
      setError(err);
      setPassword("");
    }
    setBusy(false);
  };

  return (
    <form onSubmit={submit} noValidate>
      <Heading title="Sign in">Use the email and password your administrator gave you. Accounts are not created here.</Heading>
      <label htmlFor="signin-email" className="block text-sm font-bold mb-1">Email</label>
      <input
        id="signin-email" ref={first} type="email" inputMode="email" autoComplete="username" autoCapitalize="none" spellCheck={false}
        value={email} onChange={(e) => setEmail(e.target.value)} className="input-field mb-4" required
      />
      <label htmlFor="signin-password" className="block text-sm font-bold mb-1">Password</label>
      <input
        id="signin-password" type={show ? "text" : "password"} autoComplete="current-password"
        value={password} onChange={(e) => setPassword(e.target.value)} className="input-field mb-2" required
      />
      <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300 mb-4 min-h-[44px]">
        <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} className="h-4 w-4" />
        Show password
      </label>
      <Problem message={error} />
      <button type="submit" disabled={busy || !email || !password} className="btn-primary w-full">
        {busy ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}

function PasswordChangeStep() {
  const auth = useAuth();
  const [pw, setPw] = useState("");
  const [again, setAgain] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const first = useAutoFocus<HTMLInputElement>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pw !== again) {
      setError("The two passwords do not match.");
      return;
    }
    setBusy(true);
    setError("");
    const err = await auth.changePassword(pw);
    if (err) setError(err);
    setBusy(false);
  };

  return (
    <form onSubmit={submit} noValidate>
      <Heading title="Set a new password">
        You signed in with a temporary password. Choose your own now. Use at least 12 characters, with a letter and a number or symbol.
      </Heading>
      <label htmlFor="new-password" className="block text-sm font-bold mb-1">New password</label>
      <input
        id="new-password" ref={first} type={show ? "text" : "password"} autoComplete="new-password"
        value={pw} onChange={(e) => setPw(e.target.value)} className="input-field mb-4" required
      />
      <label htmlFor="new-password-again" className="block text-sm font-bold mb-1">Type it again</label>
      <input
        id="new-password-again" type={show ? "text" : "password"} autoComplete="new-password"
        value={again} onChange={(e) => setAgain(e.target.value)} className="input-field mb-2" required
      />
      <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300 mb-4 min-h-[44px]">
        <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} className="h-4 w-4" />
        Show passwords
      </label>
      <Problem message={error} />
      <button type="submit" disabled={busy || !pw || !again} className="btn-primary w-full mb-2">
        {busy ? "Saving…" : "Save new password"}
      </button>
      <LinkButton onClick={auth.signOut}>Sign out</LinkButton>
    </form>
  );
}

function EnrollStep() {
  const auth = useAuth();
  const [setup, setSetup] = useState<{ factorId: string; qr: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    auth.startEnroll().then((r) => {
      if (!alive) return;
      if (typeof r === "string") setError(r);
      else setSetup(r);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!setup) return;
    setBusy(true);
    setError("");
    const err = await auth.verify(code, setup.factorId);
    if (err) {
      setError(err);
      setCode("");
    }
    setBusy(false);
  };

  return (
    <form onSubmit={submit} noValidate>
      <Heading title="Set up your authenticator app">
        Your role needs a second step at sign-in. Install an authenticator app on your phone, scan this code with it, then type the 6-digit number it shows.
      </Heading>
      {setup ? (
        <div className="mb-4">
          <img src={setup.qr} alt="QR code to scan with your authenticator app" width={180} height={180} className="bg-white border border-[var(--border-strong)] rounded-lg p-2 mb-3" />
          <p className="text-sm text-slate-700 dark:text-slate-300 mb-1">Cannot scan? Enter this key in the app:</p>
          <p className="font-mono text-sm break-all select-all">{setup.secret}</p>
        </div>
      ) : (
        !error && <p className="text-[15px] text-slate-700 dark:text-slate-300 mb-4">Preparing your code…</p>
      )}
      <label htmlFor="enroll-code" className="block text-sm font-bold mb-1">6-digit code</label>
      <input
        id="enroll-code" inputMode="numeric" autoComplete="one-time-code" maxLength={7}
        value={code} onChange={(e) => setCode(e.target.value)} className="input-field mb-4" disabled={!setup}
      />
      <Problem message={error} />
      <button type="submit" disabled={busy || !setup || code.replace(/\s/g, "").length < 6} className="btn-primary w-full mb-2">
        {busy ? "Checking…" : "Confirm"}
      </button>
      <LinkButton onClick={auth.signOut}>Sign out</LinkButton>
    </form>
  );
}

function CodeStep() {
  const auth = useAuth();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const first = useAutoFocus<HTMLInputElement>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    const err = await auth.verify(code);
    if (err) {
      setError(err);
      setCode("");
    }
    setBusy(false);
  };

  return (
    <form onSubmit={submit} noValidate>
      <Heading title="Enter your code">Open your authenticator app and type the 6-digit number it shows for Handova.</Heading>
      <label htmlFor="mfa-code" className="block text-sm font-bold mb-1">6-digit code</label>
      <input
        id="mfa-code" ref={first} inputMode="numeric" autoComplete="one-time-code" maxLength={7}
        value={code} onChange={(e) => setCode(e.target.value)} className="input-field mb-4"
      />
      <Problem message={error} />
      <button type="submit" disabled={busy || code.replace(/\s/g, "").length < 6} className="btn-primary w-full mb-2">
        {busy ? "Checking…" : "Continue"}
      </button>
      <LinkButton onClick={auth.signOut}>Use a different account</LinkButton>
    </form>
  );
}

function BlockedStep() {
  const auth = useAuth();
  return (
    <div>
      <Heading title="You cannot continue yet" />
      <p role="alert" className="text-[15px] text-slate-800 dark:text-slate-200 leading-relaxed mb-5">
        {BLOCK_MESSAGE[auth.blockReason ?? "account_not_found"]}
      </p>
      <button onClick={auth.signOut} className="btn-secondary w-full">Sign out</button>
    </div>
  );
}

function LockedStep() {
  const auth = useAuth();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const first = useAutoFocus<HTMLInputElement>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    const err = await auth.unlock(password);
    if (err) {
      setError(err);
      setPassword("");
    }
    setBusy(false);
  };

  return (
    <form onSubmit={submit} noValidate>
      <Heading title="Locked">Handova locked itself to protect patient information. Enter your password to continue.</Heading>
      <p className="text-sm font-bold mb-3 break-all">{auth.email}</p>
      <label htmlFor="unlock-password" className="block text-sm font-bold mb-1">Password</label>
      <input
        id="unlock-password" ref={first} type="password" autoComplete="current-password"
        value={password} onChange={(e) => setPassword(e.target.value)} className="input-field mb-4"
      />
      <Problem message={error} />
      <button type="submit" disabled={busy || !password} className="btn-primary w-full mb-2">
        {busy ? "Unlocking…" : "Unlock"}
      </button>
      <LinkButton onClick={auth.signOut}>Sign out and clear this device</LinkButton>
    </form>
  );
}
