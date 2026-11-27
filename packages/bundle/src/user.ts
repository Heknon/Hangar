import { appendFileSync, chownSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { HangarError } from "@hangar/protocol";

export interface UserInfo {
  name: string;
  uid: number;
  gid: number;
  home: string;
  shell: string;
}

export function parsePasswd(text: string): UserInfo[] {
  return text
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(":"))
    .filter((fields) => fields.length >= 7)
    .map(([name, , uid, gid, , home, shell]) => ({ name: name!, uid: Number(uid), gid: Number(gid), home: home!, shell: shell! }));
}

function parseGroup(text: string): { name: string; gid: number }[] {
  return text
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(":"))
    .filter((fields) => fields.length >= 3)
    .map(([name, , gid]) => ({ name: name!, gid: Number(gid) }));
}

export interface UserPlan {
  user: UserInfo;
  passwdLine?: string;
  groupLine?: string;
}

/** Decide how `name` maps to a uid/gid, and which lines to append to /etc/passwd and /etc/group. */
export function planUser(name: string, passwdText: string, groupText: string, shell: string): UserPlan {
  if (!/^[a-z_][a-z0-9_.-]*\$?$/i.test(name)) throw new HangarError("invalid_spec", `remoteUser ${name} is not a valid user name`);
  const users = parsePasswd(passwdText);
  const existing = users.find((user) => user.name === name);
  if (existing) return { user: existing };
  const groups = parseGroup(groupText);
  const taken = new Set([...users.map((user) => user.uid), ...groups.map((group) => group.gid)]);
  let id = 1000;
  while (taken.has(id)) id++;
  const namedGroup = groups.find((group) => group.name === name);
  const gid = namedGroup?.gid ?? id;
  const user = { name, uid: id, gid, home: `/home/${name}`, shell };
  return {
    user,
    passwdLine: `${name}:x:${id}:${gid}::${user.home}:${shell}`,
    ...(namedGroup ? {} : { groupLine: `${name}:x:${gid}:` }),
  };
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const appendLine = (path: string, line: string) => {
  const text = read(path);
  appendFileSync(path, `${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
};

/** As root: create the user if needed and make sure it owns its home. Returns what was done, for the log. */
export function ensureUser(name: string, etc = "/etc"): { user: UserInfo; created: boolean } {
  const shell = ["/bin/bash", "/bin/sh"].find((path) => existsSync(path)) ?? "/bin/sh";
  const plan = planUser(name, read(`${etc}/passwd`), read(`${etc}/group`), shell);
  if (plan.groupLine) appendLine(`${etc}/group`, plan.groupLine);
  if (plan.passwdLine) {
    appendLine(`${etc}/passwd`, plan.passwdLine);
    if (existsSync(`${etc}/shadow`)) appendLine(`${etc}/shadow`, `${name}:*:19000:0:99999:7:::`);
  }
  ensureOwnedDir(plan.user.home, plan.user);
  return { user: plan.user, created: plan.passwdLine !== undefined };
}

export function ensureOwnedDir(path: string, owner: { uid: number; gid: number }): void {
  mkdirSync(path, { recursive: true });
  if (process.getuid?.() === 0) chownSync(path, owner.uid, owner.gid);
}

export function lookupUser(name: string, etc = "/etc"): UserInfo | undefined {
  return parsePasswd(read(`${etc}/passwd`)).find((user) => user.name === name);
}
