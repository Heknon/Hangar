import type { ConsoleSession, Me } from "@hangar/protocol";

/**
 * The console's session. The session itself is an HttpOnly cookie the broker sets, which no script on the
 * page can read; the page keeps only who is signed in, until when, and the CSRF token that every change
 * sends back (X-Hangar-CSRF). Nothing goes to localStorage or sessionStorage: a reload asks the broker
 * (GET /v1/auth/session) and the cookie answers.
 */
export type Session = ConsoleSession;

/** Where consoles before cookie sessions kept a bearer token: cleared, so no token outlives the upgrade. */
const LEGACY_KEY = "hangar.session";

let memory: Session | undefined;

export function loadSession(now = Date.now()): Session | undefined {
  if (memory && Date.parse(memory.expiresAt) <= now) memory = undefined;
  return memory;
}

export function saveSession(session: Session): void {
  forgetLegacy();
  memory = session;
}

export function updateSessionUser(user: Me): void {
  if (memory) memory = { ...memory, user };
}

export function clearSession(): void {
  memory = undefined;
  forgetLegacy();
}

/** The CSRF token for requests that change something, while signed in. */
export const csrfToken = () => loadSession()?.csrf;

function forgetLegacy(): void {
  try {
    window.sessionStorage.removeItem(LEGACY_KEY);
    window.localStorage.removeItem(LEGACY_KEY);
  } catch {
    // Storage can be disabled (privacy modes): nothing is kept there then either.
  }
}
