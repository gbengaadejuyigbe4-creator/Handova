/** A tiny notice board: apiFetch posts here when the server says the person must sign in again. */
type Listener = (code: string) => void;
const listeners = new Set<Listener>();

export function onAuthRequired(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitAuthRequired(code: string) {
  for (const l of [...listeners]) l(code);
}
