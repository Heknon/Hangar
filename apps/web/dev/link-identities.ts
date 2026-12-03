/** What linking needs of the broker's store. */
export interface IdentityStore {
  ensureUser(user: { id: string; name: string | undefined; email: string | undefined; admin: boolean; source: "ldap" }): Promise<void>;
  insertIdentity(providerId: string, subject: string, userId: string): Promise<boolean>;
  identityUser(providerId: string, subject: string): Promise<string | undefined>;
}

/**
 * Links the directory's identity for each seeded user to the user of the same id, so signing in with a password is
 * that user, not a new `alice-2`. A failure stops dev-real with the reason: swallowed, it only showed up later as an
 * empty console for a user whose environments were all someone else's.
 */
export async function linkIdentities(store: IdentityStore, providerId: string, users: { id: string; name: string; email: string; admin: boolean }[]): Promise<void> {
  for (const user of users) {
    try {
      await store.ensureUser({ ...user, source: "ldap" });
      if (await store.insertIdentity(providerId, user.id, user.id)) continue;
      const owner = await store.identityUser(providerId, user.id);
      if (owner !== user.id) throw new Error(`the identity already belongs to ${owner ?? "nobody it can find"}`);
    } catch (error) {
      throw new Error(`dev-real could not link ${providerId} identity ${user.id} to user ${user.id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
}
