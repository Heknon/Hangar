import { describe, expect, it } from "bun:test";
import { linkIdentities, type IdentityStore } from "./link-identities.ts";

const USERS = [
  { id: "alice", name: "Alice", email: "alice@example.test", admin: false },
  { id: "bob", name: "Bob", email: "bob@example.test", admin: false },
];

/** A store like the broker's: identities point at users that must exist. */
function store(overrides: Partial<IdentityStore> = {}) {
  const users = new Set<string>();
  const identities = new Map<string, string>();
  const base: IdentityStore = {
    async ensureUser(user) {
      users.add(user.id);
    },
    async insertIdentity(providerId, subject, userId) {
      if (!users.has(userId)) throw new Error('insert or update on table "identities" violates foreign key constraint');
      const key = `${providerId}\0${subject}`;
      if (identities.has(key)) return false;
      identities.set(key, userId);
      return true;
    },
    async identityUser(providerId, subject) {
      return identities.get(`${providerId}\0${subject}`);
    },
  };
  return { users, identities, store: { ...base, ...overrides } };
}

describe("dev-real's identity linking (review 6a nit)", () => {
  it("makes each user and links its identity, and linking again is fine", async () => {
    const s = store();
    await linkIdentities(s.store, "ldap", USERS);
    await linkIdentities(s.store, "ldap", USERS);
    expect([...s.identities.values()]).toEqual(["alice", "bob"]);
  });

  it("stops with the reason when a link fails, instead of signing in as alice-2 later", async () => {
    const failing = store({
      async insertIdentity() {
        throw new Error("relation identities does not exist");
      },
    });
    await expect(linkIdentities(failing.store, "ldap", USERS)).rejects.toThrow("could not link ldap identity alice to user alice: relation identities does not exist");
    const taken = store();
    await taken.store.ensureUser({ id: "alice-2", name: undefined, email: undefined, admin: false, source: "ldap" });
    await taken.store.insertIdentity("ldap", "alice", "alice-2");
    await expect(linkIdentities(taken.store, "ldap", USERS)).rejects.toThrow("already belongs to alice-2");
  });
});
