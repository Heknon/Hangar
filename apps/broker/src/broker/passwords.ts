import { HangarError } from "@hangar/protocol";
import { INVALID_LOGIN, type PasswordBackend } from "./ldap.ts";
import type { Store } from "./store.ts";

/**
 * argon2id with OWASP's recommended minimum (19 MiB, two passes, one lane). Bun's implementation; the
 * encoded hash carries its parameters, so raising them later only changes new hashes.
 */
const ARGON2 = { algorithm: "argon2id", memoryCost: 19_456, timeCost: 2 } as const;

export const hashPassword = (password: string): Promise<string> => Bun.password.hash(password, ARGON2);

/** A hash of nothing anyone knows, verified when the account does not exist, so both take the same time. */
let decoy: Promise<string> | undefined;

/** Passwords people choose for local accounts: long enough, and not their own username. */
export function checkNewPassword(username: string, password: string): void {
  if (password.length < 12) throw new HangarError("invalid_spec", "a password needs at least 12 characters", { path: "password" });
  if (password.toLowerCase().includes(username.toLowerCase())) throw new HangarError("invalid_spec", "a password cannot contain the username", { path: "password" });
}

/**
 * Local accounts (the `password` sign-in provider): the username is the Hangar user id, the hash is in
 * `passwords`. Every wrong credential fails the same way, after the same work.
 */
export function localPasswordBackend(store: Store): PasswordBackend {
  return {
    async verify(username, password) {
      const id = username.toLowerCase();
      const stored = await store.passwordHash(id);
      decoy ??= hashPassword(`decoy ${crypto.randomUUID()}`);
      const ok = await Bun.password.verify(password, stored ?? (await decoy)).catch(() => false);
      if (!stored || !ok) throw new HangarError("unauthorized", INVALID_LOGIN, { retryable: false });
      const user = await store.getUser(id);
      if (!user) throw new HangarError("unauthorized", INVALID_LOGIN, { retryable: false });
      return { id: user.id, name: user.name, email: user.email, admin: user.admin };
    },
  };
}
