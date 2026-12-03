import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Attribute, Change, Client } from "ldapts";
import type { LoginResponse } from "@hangar/protocol";
import { LdapConfig } from "../config.ts";
import { testBroker, TOKENS } from "../testkit.ts";
import { escapeFilterValue, INVALID_LOGIN, ldapBackend, normalizeDn } from "./ldap.ts";

it("escapes filter values per RFC 4515", () => {
  expect(escapeFilterValue("alice")).toBe("alice");
  expect(escapeFilterValue("*")).toBe("\\2a");
  expect(escapeFilterValue("a)(uid=*")).toBe("a\\29\\28uid=\\2a");
  expect(escapeFilterValue("back\\slash\0")).toBe("back\\5cslash\\00");
  expect(escapeFilterValue("cn=Smith\\, J,ou=people")).toBe("cn=Smith\\5c, J,ou=people");
  expect(normalizeDn("CN=Admins, OU=Groups,dc=x")).toBe("cn=admins,ou=groups,dc=x");
});

const IMAGE = "mirror.gcr.io/bitnamilegacy/openldap:2.6.10";
const NAME = `hangar-test-broker-ldap-${process.pid}`;
const BASE = "dc=hangar,dc=test";
const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8" });
const dockerOk = docker("info").status === 0;
if (!dockerOk) console.warn("ldap.test.ts: Docker is unavailable, skipping the OpenLDAP container tests");

let url = "";

async function seed(): Promise<void> {
  // The image first runs a temporary server for its setup, then restarts: a connection to the first one is
  // closed under the seed when the machine is busy. Wait for the server it keeps.
  for (let i = 0; i < 120 && !/\*\* Starting slapd \*\*/.test(`${docker("logs", NAME).stdout}${docker("logs", NAME).stderr}`); i++) {
    await new Promise((r) => setTimeout(r, 500));
  }
  let lastError: unknown;
  for (let i = 0; i < 60; i++) {
    const probe = new Client({ url });
    try {
      await probe.bind("cn=config,cn=config", "configpass");
      await probe.unbind();
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (lastError) throw lastError;

  // memberOf is an overlay: load it before any group exists so memberships are recorded.
  const config = new Client({ url });
  await config.bind("cn=config,cn=config", "configpass");
  await config.modify("cn=module{0},cn=config", new Change({ operation: "add", modification: new Attribute({ type: "olcModuleLoad", values: ["/opt/bitnami/openldap/lib/openldap/memberof.so"] }) }));
  await config.add("olcOverlay=memberof,olcDatabase={2}mdb,cn=config", { objectClass: ["olcOverlayConfig", "olcMemberOf"], olcOverlay: "memberof" });
  await config.unbind();

  const admin = new Client({ url });
  await admin.bind(`cn=admin,${BASE}`, "adminpass");
  await admin.add(BASE, { objectClass: ["dcObject", "organization"], dc: "hangar", o: "Hangar" });
  for (const ou of ["people", "contractors", "groups"]) await admin.add(`ou=${ou},${BASE}`, { objectClass: "organizationalUnit", ou });
  const person = (uid: string, ou = "people", extra: Record<string, string> = {}) =>
    admin.add(`uid=${uid},ou=${ou},${BASE}`, { objectClass: "inetOrgPerson", uid, cn: `${uid} person`, sn: uid, userPassword: `${uid}-pw`, ...extra });
  await person("alice", "people", { mail: "alice@hangar.test" });
  await person("bob");
  await person("eve");
  await person("dup");
  await person("dup", "contractors");
  await admin.add(`cn=hangar-users,ou=groups,${BASE}`, {
    objectClass: "groupOfNames",
    cn: "hangar-users",
    member: [`uid=alice,ou=people,${BASE}`, `uid=bob,ou=people,${BASE}`, `uid=dup,ou=people,${BASE}`],
  });
  await admin.add(`cn=hangar-admins,ou=groups,${BASE}`, { objectClass: "groupOfNames", cn: "hangar-admins", member: [`uid=alice,ou=people,${BASE}`] });
  await admin.unbind();
}

const ldapConfig = (extra: Record<string, unknown> = {}) =>
  LdapConfig.parse({
    url,
    bindDN: `cn=admin,${BASE}`,
    bindPasswordEnv: "TEST_LDAP_BIND_PASSWORD",
    userSearchBase: BASE,
    requiredGroup: `cn=hangar-users,ou=groups,${BASE}`,
    adminGroup: `CN=Hangar-Admins, ou=groups,${BASE}`,
    ...extra,
  });
const env = { TEST_LDAP_BIND_PASSWORD: "adminpass" };

describe.skipIf(!dockerOk)("LDAP against a real OpenLDAP server", () => {
  beforeAll(async () => {
    docker("rm", "-fv", NAME);
    const run = docker(
      "run", "-d", "--name", NAME, "-p", "127.0.0.1::1389",
      "-e", `LDAP_ROOT=${BASE}`, "-e", "LDAP_ADMIN_USERNAME=admin", "-e", "LDAP_ADMIN_PASSWORD=adminpass",
      "-e", "LDAP_CONFIG_ADMIN_ENABLED=yes", "-e", "LDAP_CONFIG_ADMIN_USERNAME=config", "-e", "LDAP_CONFIG_ADMIN_PASSWORD=configpass",
      "-e", "LDAP_SKIP_DEFAULT_TREE=yes", IMAGE,
    );
    if (run.status !== 0) throw new Error(`could not start ${IMAGE}: ${run.stderr}`);
    url = `ldap://${docker("port", NAME, "1389").stdout.trim().split("\n")[0]}`;
    await seed();
  }, 120_000);

  afterAll(() => {
    docker("rm", "-fv", NAME);
  });

  for (const mode of ["memberOf", "group search"] as const) {
    it(`binds, finds exactly one user and checks groups (${mode})`, async () => {
      const backend = ldapBackend(ldapConfig(mode === "group search" ? { groupSearchBase: `ou=groups,${BASE}` } : {}), env);
      expect(await backend.verify("alice", "alice-pw")).toEqual({ id: "alice", name: "alice person", email: "alice@hangar.test", admin: true });
      expect(await backend.verify("bob", "bob-pw")).toEqual({ id: "bob", name: "bob person", email: undefined, admin: false });
      for (const [username, password] of [
        ["alice", "wrong"],
        ["nobody", "x"],
        ["eve", "eve-pw"], // right password, not in requiredGroup
        ["dup", "dup-pw"], // two entries match
        // Filter injection (RFC 4515 escaping): wildcards, closing the filter early, an escape written out.
        ["*", "alice-pw"],
        ["alice)(uid=*", "alice-pw"],
        ["alic*", "alice-pw"],
        ["*)(uid=*))(|(uid=*", "alice-pw"],
        ["al\\2aice", "alice-pw"],
        ["alice\u0000", "alice-pw"],
      ] as const) {
        await expect(backend.verify(username, password), `${username}`).rejects.toMatchObject({ code: "unauthorized", message: INVALID_LOGIN });
      }
    });
  }

  it("reports a broken service account as the directory being unavailable", async () => {
    await expect(ldapBackend(ldapConfig(), { TEST_LDAP_BIND_PASSWORD: "wrong" }).verify("alice", "alice-pw")).rejects.toMatchObject({ code: "backend_unavailable" });
    await expect(ldapBackend(ldapConfig({ url: "ldap://127.0.0.1:1" }), env).verify("alice", "alice-pw")).rejects.toMatchObject({ code: "backend_unavailable" });
  });

  it("signs in through the broker with an LDAP provider alongside static tokens", async () => {
    process.env.TEST_LDAP_BIND_PASSWORD = "adminpass";
    const ldap = { kind: "ldap", id: "corp", url, bindDN: `cn=admin,${BASE}`, bindPasswordEnv: "TEST_LDAP_BIND_PASSWORD", userSearchBase: `ou=people,${BASE}`, adminGroup: `cn=hangar-admins,ou=groups,${BASE}` };
    const t = await testBroker({ config: { auth: { tokens: { [TOKENS.root]: { user: "root", admin: true } }, providers: [ldap] } }, env: process.env });
    try {
      const login = await t.as(undefined)<LoginResponse>("POST", "/v1/auth/login", { username: "alice", password: "alice-pw" });
      expect(login.status).toBe(200);
      expect(login.body.user).toEqual({ id: "alice", name: "alice person", email: "alice@hangar.test", admin: true, via: "session" });
      expect((await t.as(login.body.token)("GET", "/v1/environments")).status).toBe(200);
      expect((await t.as(TOKENS.root)("GET", "/v1/me")).status).toBe(200);
      expect((await t.as(undefined)("POST", "/v1/auth/login", { username: "alice", password: "nope" })).status).toBe(401);
      // The directory's alice is the identity (corp, alice): her next sign-in is the same user.
      expect((await t.broker.store.db.query("select provider_id, subject, user_id from identities")).rows).toEqual([{ provider_id: "corp", subject: "alice", user_id: "alice" }]);
    } finally {
      await t.close();
    }
  });
});
