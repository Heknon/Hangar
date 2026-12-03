import { randomBytes } from "node:crypto";
import { CreateOrgRequest, HangarError, OrgMemberRequest, type Org, type OrgRole } from "@hangar/protocol";
import { parseOrThrow } from "@hangar/core";
import type { Audited } from "./audit.ts";
import type { Principal } from "./auth.ts";
import type { Store } from "./store.ts";

/** The owner key of an org's environments, templates and providers: `org:<slug>`. A user id never starts with it. */
export const orgOwner = (slug: string) => `org:${slug}`;
export const orgSlugOf = (owner: string) => (owner.startsWith("org:") ? owner.slice(4) : undefined);

const RANK: Record<OrgRole, number> = { member: 1, admin: 2, owner: 3 };

/** What happens to the environments someone made in an org when they leave it (Broker does the pausing). */
export type OnJoin = (orgSlug: string, user: string) => Promise<void>;
export type OnLeave = (orgSlug: string, user: string) => Promise<void>;
/** Before a change to `users`' membership of org `slug`: what to call once it is made, to act on access they lost. */
export type OnChange = (orgSlug: string, users: string[]) => Promise<() => Promise<void>>;

/**
 * Orgs are optional (next.md section 17): a group of users that can own environments and be shared with as
 * a whole. Nobody outside an org learns anything about it: not its members, not that its slug is taken by
 * an org rather than free (a create that collides says the slug is taken, as a user id would).
 */
export class Orgs {
  readonly #store: Store;
  readonly #audited: Audited;
  readonly #onLeave: OnLeave;
  readonly #reserved: (id: string) => Promise<boolean>;

  readonly #onJoin: OnJoin;
  readonly #onChange: OnChange;
  readonly #beforeDelete: (slug: string) => Promise<void>;

  constructor(options: { store: Store; audited: Audited; onLeave: OnLeave; onJoin?: OnJoin; onChange?: OnChange; beforeDelete?: (slug: string) => Promise<void>; reserved: (id: string) => Promise<boolean> }) {
    this.#beforeDelete = options.beforeDelete ?? (async () => {});
    this.#onJoin = options.onJoin ?? (async () => {});
    this.#onChange = options.onChange ?? (async () => async () => {});
    this.#store = options.store;
    this.#audited = options.audited;
    this.#onLeave = options.onLeave;
    this.#reserved = options.reserved;
  }

  /** The caller's orgs and their role in each, by slug. */
  async memberships(user: string): Promise<Map<string, OrgRole>> {
    return this.#store.membershipsOf(user);
  }

  async list(user: Principal): Promise<Org[]> {
    return this.#store.orgsOf(user.id);
  }

  /** One org, with its members, for its members only: anyone else gets not found. */
  async get(user: Principal, slug: string): Promise<Org> {
    const { org, role } = await this.#member(user, slug);
    return { ...org, role, members: await this.#store.orgMembers(org.id) };
  }

  async create(user: Principal, body: unknown): Promise<Org> {
    const request = parseOrThrow(CreateOrgRequest, body, "org");
    let owner: string | undefined;
    return this.#audited(user.id, `orgs.create:${request.slug}`, async () => {
      // A slug is what `slug/name` addresses an org's environments by, as a user id addresses theirs: never both.
      // That includes the ids broker.yaml names (static tokens' users, auth.admins), before anyone has used them.
      if (await this.#reserved(request.slug)) throw new HangarError("conflict", `${request.slug} is taken; choose another`, { path: "slug" });
      const id = `org_${randomBytes(8).toString("hex")}`;
      if (!(await this.#store.insertOrg({ id, slug: request.slug, name: request.name, createdBy: user.id }))) {
        throw new HangarError("conflict", `${request.slug} is taken; choose another`, { path: "slug" });
      }
      await this.#store.putOrgMember(id, user.id, "owner");
      owner = orgOwner(request.slug);
      return this.get(user, request.slug);
    }, () => owner);
  }

  async rename(user: Principal, slug: string, body: unknown): Promise<Org> {
    const name = parseOrThrow(CreateOrgRequest.shape.name, (body as { name?: unknown } | null)?.name, "name");
    let owner: string | undefined;
    return this.#audited(user.id, `orgs.rename:${slug}`, async () => {
      const { org } = await this.#member(user, slug, "admin");
      owner = orgOwner(slug);
      await this.#store.renameOrg(org.id, name);
      return this.get(user, slug);
    }, () => owner);
  }

  /** Only its owners delete it, and only once it owns no environments. */
  async delete(user: Principal, slug: string): Promise<void> {
    let owner: string | undefined;
    await this.#audited(user.id, `orgs.delete:${slug}`, async () => {
      const { org } = await this.#member(user, slug, "owner");
      owner = orgOwner(slug);
      const live = await this.#store.liveEnvsOf(orgOwner(slug));
      if (live.length) throw new HangarError("conflict", `${slug} still owns ${live.length} environment${live.length === 1 ? "" : "s"}; delete them first`);
      // In cloud mode, not while it pays for a subscription.
      await this.#beforeDelete(slug);
      // Its members lose what was shared with the org.
      const changed = await this.#onChange(slug, (await this.#store.orgMembers(org.id)).map((member) => member.user));
      await this.#store.deleteOrg(org.id);
      await changed();
    }, () => owner);
  }

  /**
   * Adds someone who has signed in, or changes their role. Admins add members and admins; only owners make
   * owners or change an owner's role.
   */
  async putMember(user: Principal, slug: string, body: unknown): Promise<Org> {
    const request = parseOrThrow(OrgMemberRequest, body, "member");
    let owner: string | undefined;
    return this.#audited(user.id, `orgs.member:${slug}`, async () => {
      const { org, role } = await this.#member(user, slug, "admin");
      owner = orgOwner(slug);
      if (!(await this.#store.getUser(request.user))) {
        throw new HangarError("not_found", `nobody called ${request.user} has signed in to this Hangar yet; they need to sign in once before they can join`, { path: "user" });
      }
      const current = (await this.#store.membershipsOf(request.user)).get(slug);
      if ((request.role === "owner" || current === "owner") && role !== "owner") throw new HangarError("forbidden", `only an owner of ${slug} can make or change owners`);
      if (current === "owner" && request.role !== "owner" && (await this.#owners(org.id)) <= 1) throw new HangarError("conflict", `${request.user} is the last owner of ${slug}; make someone else an owner first`);
      // An admin made a member loses what the org's admins have.
      const changed = current && current !== request.role ? await this.#onChange(slug, [request.user]) : undefined;
      await this.#store.putOrgMember(org.id, request.user, request.role);
      await changed?.();
      // Someone added back: what they made and was being offboarded is theirs again.
      if (!current) await this.#onJoin(slug, request.user);
      return this.get(user, slug);
    }, () => owner);
  }

  /**
   * Removes a member (an admin removes members and admins, an owner anyone), or the caller leaves. What they
   * made in the org is paused at once, then archived and deleted on policy's schedule, unless an admin takes
   * it over first.
   */
  async removeMember(user: Principal, slug: string, member: string): Promise<void> {
    let owner: string | undefined;
    await this.#audited(user.id, `orgs.remove:${slug}`, async () => {
      const own = member === user.id;
      const { org, role } = await this.#member(user, slug, own ? "member" : "admin");
      owner = orgOwner(slug);
      const theirs = (await this.#store.membershipsOf(member)).get(slug);
      if (!theirs) throw new HangarError("not_found", `${member} is not a member of ${slug}`);
      if (!own && theirs === "owner" && role !== "owner") throw new HangarError("forbidden", `only an owner of ${slug} can remove an owner`);
      if (theirs === "owner" && (await this.#owners(org.id)) <= 1) throw new HangarError("conflict", `${member} is the last owner of ${slug}; make someone else an owner first`);
      const changed = await this.#onChange(slug, [member]);
      await this.#store.removeOrgMember(org.id, member);
      await this.#onLeave(slug, member);
      await changed();
    }, () => owner);
  }

  /** Throws unless the caller is in the org with at least `needed` (not found when not in it at all). */
  async require(user: Principal, slug: string, needed: OrgRole = "member"): Promise<void> {
    await this.#member(user, slug, needed);
  }

  async #owners(orgId: string): Promise<number> {
    return (await this.#store.orgMembers(orgId)).filter((m) => m.role === "owner").length;
  }

  /** The org and the caller's role in it, at least `needed`; anyone outside it gets not found, whatever the slug. */
  async #member(user: Principal, slug: string, needed: OrgRole = "member") {
    const found = await this.#store.orgBySlug(slug);
    // A deleted org's tombstone is no org: it only keeps its slug from being taken.
    const org = found && !found.deleted ? found : undefined;
    const role = org && (user.admin ? "owner" : (await this.#store.membershipsOf(user.id)).get(slug));
    if (!org || !role) throw new HangarError("not_found", `no org ${slug}`);
    if (RANK[role] < RANK[needed]) throw new HangarError("forbidden", `that needs the ${needed} role in ${slug}, and you are ${role === "member" ? "a member" : `an ${role}`}`);
    return { org, role };
  }
}
