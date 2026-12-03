import { HangarError, type AccessRole, type ShareRole } from "@hangar/protocol";

/**
 * What each role may do with an environment (next.md section 17). A role includes everything below it.
 *
 * - viewer: see it (status, events, logs, snapshots, zones, cost, its exposed ports), and nothing it serves:
 *   no runtime, no control channel and no preview (a preview is what the environment serves, and what it
 *   serves can be a shell: code-server, a dev server's console, an app that runs what it is sent);
 * - user: also connect to its runtimes, open its private previews, and use its control runtime (shell, run,
 *   ssh, `port forward`), as its Linux user, and expose and close ports privately;
 * - admin: also pause, resume, delete, its snapshots and zones, port share links (making a port open to links,
 *   making and revoking links), its networks (joining and leaving them, publishing ports to them), moving it to
 *   another provider, and share it (up to user);
 * - owner: also rename it, share at any role policy allows, and bring it back once deleted.
 */
export type EnvAction = "read" | "preview" | "connect" | "control" | "ports" | "links" | "pause" | "delete" | "snapshots" | "zones" | "network" | "move" | "share" | "rename" | "restore";

const NEEDS: Record<EnvAction, AccessRole> = {
  read: "viewer",
  preview: "user",
  connect: "user",
  control: "user",
  ports: "user",
  links: "admin",
  pause: "admin",
  delete: "admin",
  snapshots: "admin",
  zones: "admin",
  network: "admin",
  move: "admin",
  share: "admin",
  rename: "owner",
  restore: "owner",
};

const RANK: Record<AccessRole, number> = { viewer: 1, user: 2, admin: 3, owner: 4 };

/** What the action is called in a refusal. */
const DOING: Record<EnvAction, string> = {
  read: "seeing it",
  preview: "opening its previews",
  connect: "connecting to its runtimes",
  control: "running commands in it",
  ports: "exposing and closing its ports",
  links: "making share links to its previews",
  pause: "pausing and resuming it",
  delete: "deleting it",
  snapshots: "managing its snapshots",
  zones: "managing its zones",
  network: "putting it in networks and publishing its ports to them",
  move: "moving it to another provider",
  share: "sharing it",
  rename: "renaming it",
  restore: "bringing it back",
};

/** How an action is named in a refusal ("pausing and resuming it"). */
export const doing = (action: EnvAction): string => DOING[action];

export const atLeast =(role: AccessRole | undefined, needed: AccessRole): boolean => !!role && RANK[role] >= RANK[needed];

export const highest = (roles: readonly (AccessRole | undefined)[]): AccessRole | undefined =>
  roles.reduce<AccessRole | undefined>((best, role) => (role && (!best || RANK[role] > RANK[best]) ? role : best), undefined);

export function allows(role: AccessRole | undefined, action: EnvAction): boolean {
  return atLeast(role, NEEDS[action]);
}

/** Refuses `action` for `role`, saying what the role allows and who can grant more. */
export function requireRole(role: AccessRole, action: EnvAction, env: string): void {
  if (allows(role, action)) return;
  const needed = NEEDS[action];
  throw new HangarError("forbidden", `${DOING[action]} needs ${needed === "owner" ? "the owner" : `the ${needed} role`}, and you have ${role} access to ${env}; ask its owner${needed === "owner" ? "" : " to share it with you at that role"}`);
}

/** What a share lets people do, said when sharing (shown verbatim by clients). */
export function shareNote(who: string, role: ShareRole, env: string, linuxUser: string | undefined): string {
  if (role === "viewer") return `${who} can see ${env} (status, logs, cost and its exposed ports), but not open its previews; nothing runs in it as them.`;
  const as = linuxUser ? `its Linux user (${linuxUser})` : "its Linux user";
  return `${who} can run commands in ${env} as ${as}, the same account as its owner: they can read every file and secret there, and read, write into and stop the owner's shells. Share as viewer to let them look without that.`;
}
