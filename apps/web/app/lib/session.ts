import { LoginResponse, type Me } from "@hangar/protocol";

/** A signed-in console session. Kept in sessionStorage unless the user asked to stay signed in. */
export interface Session {
  token: string;
  expiresAt: string;
  user: Me;
}

const KEY = "hangar.session";

function stores(): Storage[] {
  const out: Storage[] = [];
  try {
    out.push(window.sessionStorage, window.localStorage);
  } catch {
    // Storage can be disabled (privacy modes); the session then lives only in memory.
  }
  return out;
}

let memory: Session | undefined;

export function loadSession(now = Date.now()): Session | undefined {
  if (memory) return memory;
  for (const store of stores()) {
    const raw = store.getItem(KEY);
    if (!raw) continue;
    try {
      const parsed = LoginResponse.parse(JSON.parse(raw));
      if (Date.parse(parsed.expiresAt) <= now) {
        store.removeItem(KEY);
        continue;
      }
      memory = parsed;
      return parsed;
    } catch {
      store.removeItem(KEY);
    }
  }
  return undefined;
}

export function saveSession(session: Session, remember: boolean): void {
  clearSession();
  memory = session;
  const [sessionStore, localStore] = stores();
  (remember ? localStore : sessionStore)?.setItem(KEY, JSON.stringify(session));
}

export function updateSessionUser(user: Me): void {
  if (!memory) return;
  memory = { ...memory, user };
  for (const store of stores()) if (store.getItem(KEY)) store.setItem(KEY, JSON.stringify(memory));
}

export function clearSession(): void {
  memory = undefined;
  for (const store of stores()) store.removeItem(KEY);
}
