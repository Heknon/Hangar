import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { fakeArtifactory, type FakeArtifactory } from "../../test-fixtures/artifactory/fake-artifactory.ts";
import { main } from "./cli.ts";
import { artifactoryClient } from "./client.ts";
import { pkgEnv, pkgPaths, type PkgConfig, type PkgCredentials } from "./config.ts";
import { parseOsRelease } from "./distro.ts";
import { doctor } from "./doctor.ts";
import { configure, placeholderValues, preparePackages } from "./environment.ts";
import { editDistance, findPackage, mavenMetadata, pypiVersions, type FindContext } from "./find.ts";
import { aptListName, installFromRepo, parseInstallArgs, releaseFields, type InstallContext } from "./install.ts";
import { handleMessage } from "./mcp.ts";
import { installCa, setup } from "./setup.ts";
import { checkOsCommand, installSudo, osPackagesState } from "./sudo.ts";
import { dockerConfig, mavenOverrides, netrc, npmrc, pipConf, setIni, uvToml } from "./writers.ts";

const temp = (prefix = "hangar-package-") => mkdtempSync(join(tmpdir(), prefix));
const alice: PkgCredentials = { url: "", username: "alice", token: "alice-token" };
let fake: FakeArtifactory;

beforeAll(async () => {
  fake = await fakeArtifactory();
  alice.url = fake.url;
});
afterAll(() => fake.close());

const ecosystems = () => ({
  pypi: { default: "pypi-official" },
  npm: { default: "npm-official" },
  docker: { default: "docker-official", registry: "artifactory.test" },
  apt: { default: { "debian-12": "debian-bookworm" } },
  rpm: { default: { "rhel-9": "rhel9-baseos" } },
  go: { default: "go-official" },
  maven: { default: "maven-official" },
});

function configFor(home: string, extra: Partial<PkgConfig> = {}): PkgConfig {
  return {
    url: fake.url,
    ecosystems: ecosystems(),
    ca: false,
    osPackages: { state: "allowed", reason: "allowed: install with `sudo apt-get install <package>`", sudo: "sudo " },
    user: { name: "dev", uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000, home },
    ...extra,
  };
}

/** A fake root with os-release and the package managers present as empty files. */
function sysRoot(osRelease: string, binaries: string[] = []): string {
  const root = temp("hangar-root-");
  mkdirSync(join(root, "etc", "apt", "sources.list.d"), { recursive: true });
  mkdirSync(join(root, "usr", "bin"), { recursive: true });
  writeFileSync(join(root, "etc", "os-release"), osRelease);
  for (const binary of binaries) writeFileSync(join(root, binary), "");
  return root;
}
const BOOKWORM = 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n';
const ROCKY = 'NAME="Rocky Linux"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="9.4"\n';

const doctorReport = (config: PkgConfig, paths: ReturnType<typeof pkgPaths>) => doctor(config, paths, alice, artifactoryClient({ url: fake.url, credentials: alice }), { sysRoot: temp() });

const ctx = (credentials: PkgCredentials | undefined, config = configFor(temp()), osDefault?: string): FindContext => ({
  client: artifactoryClient({ url: fake.url, credentials }),
  config,
  ...(osDefault ? { osDefault } : {}),
});

describe("find_package", () => {
  it("finds a package in the default repository first, with the plain install command", async () => {
    const found = await findPackage(ctx(alice), "pypi", "Hangar_Demo", "1.0.0");
    expect(found.found[0]).toMatchObject({ repo: "pypi-official", default: true, versions: ["1.0.0"], commands: ["uv pip install Hangar_Demo==1.0.0", "pip install Hangar_Demo==1.0.0"] });
    expect(found.summary).toBe("Hangar_Demo 1.0.0 is in the default repository pypi-official");
  });

  it("searches every other repository of the type, reports where it is and the command for that repository, and skips unreadable ones", async () => {
    const found = await findPackage(ctx(alice), "pypi", "hangar-ml", "0.4.0");
    expect(found.found).toEqual([
      {
        repo: "pypi-ml",
        type: "LOCAL",
        default: false,
        versions: ["0.3.0", "0.4.0"],
        commands: [`uv pip install --index-url ${fake.url}/api/pypi/pypi-ml/simple hangar-ml==0.4.0`, `pip install --index-url ${fake.url}/api/pypi/pypi-ml/simple hangar-ml==0.4.0`],
      },
    ]);
    expect(found.skipped).toEqual([{ repo: "pypi-secret", reason: "no read access (HTTP 403)" }]);
    expect(found.searched).toEqual(["pypi-official", "pypi-ml", "pypi-secret", "pypi-remote"]);
    expect(found.summary).toBe("hangar-ml 0.4.0 is not in the default repository pypi-official; found in pypi-ml");

    const anonymous = await findPackage(ctx(undefined), "pypi", "hangar-ml");
    expect(anonymous.found).toEqual([]);
    expect(anonymous.skipped.map((s) => `${s.repo}: ${s.reason}`)).toEqual(["pypi-ml: no read access (HTTP 401)", "pypi-secret: no read access (HTTP 401)"]);
  });

  it("says so when the package is nowhere, with close matches from every readable repository", async () => {
    const found = await findPackage(ctx(alice), "pypi", "reqests");
    expect(found.found).toEqual([]);
    expect(found.closeMatches).toEqual(["requests"]);
    expect(found.summary).toBe("reqests was found in none of the 4 pypi repositories searched (1 could not be searched); close matches: requests");
    expect((await findPackage(ctx(alice), "pypi", "requests", "9.0")).found).toEqual([]);
  });

  it("handles npm scoped packages and docker tags across repositories", async () => {
    const scoped = await findPackage(ctx(alice), "npm", "@acme/utils", "2.1.0");
    expect(scoped.found).toMatchObject([{ repo: "npm-internal", commands: [`npm install @acme/utils@2.1.0 --registry ${fake.url}/api/npm/npm-internal/`] }]);
    const close = await findPackage(ctx(alice), "npm", "left-pda");
    expect(close.closeMatches).toEqual(["left-pad"]);

    const docker = await findPackage(ctx(alice), "docker", "acme/builder", "1.1");
    expect(docker.found).toMatchObject([{ repo: "docker-team", versions: ["1.0", "1.1"], commands: ["docker pull artifactory.test/docker-team/acme/builder:1.1"] }]);
    expect((await findPackage(ctx(alice), "docker", "acme/buildr")).closeMatches).toEqual(["acme/builder"]);
    const all = await findPackage(ctx(alice), "docker", "acme/builder");
    expect(all.found.map((l) => `${l.repo}:${l.versions.join(",")}`)).toEqual(["docker-official:1.0", "docker-team:1.0,1.1"]);
  });

  it("finds apt and rpm packages by property, with sudo commands only for the configured source", async () => {
    const apt = await findPackage(ctx(alice, undefined, "debian-bookworm"), "apt", "jq");
    expect(apt.found).toMatchObject([{ repo: "debian-bookworm", default: true, versions: ["1.6-2.1"], commands: ["sudo apt-get install jq"] }]);
    const elsewhere = await findPackage(ctx(alice, undefined, "debian-bookworm"), "apt", "ripgrep");
    expect(elsewhere.found).toMatchObject([{ repo: "debian-team", commands: ["sudo hangar package install apt ripgrep --repo debian-team"], note: expect.stringContaining("not this environment's apt source (debian-bookworm)") }]);
    const rpm = await findPackage(ctx(alice, undefined, "rhel9-baseos"), "rpm", "ripgrep", "13.0.0");
    expect(rpm.found).toMatchObject([{ repo: "rocky9-extra", commands: ["sudo hangar package install rpm ripgrep-13.0.0 --repo rocky9-extra"] }]);
    const unavailable = configFor(temp(), { osPackages: { state: "unavailable", reason: "not available here", sudo: "" } });
    const denied = await findPackage(ctx(alice, unavailable, "debian-bookworm"), "apt", "jq");
    expect(denied.found[0]).toMatchObject({ commands: ["apt-get install jq"], note: "OS packages not available here" });
    expect((await findPackage(ctx(alice, unavailable, "debian-bookworm"), "apt", "ripgrep")).found[0]).toMatchObject({ commands: [], note: expect.stringContaining("and OS packages not available here") });
  });

  it("finds maven artifacts through maven-metadata.xml, with pom and Gradle snippets and a dependency:get that works outside the default", async () => {
    const found = await findPackage(ctx(alice), "maven", "org.slf4j:slf4j-api");
    expect(found.found).toEqual([
      {
        repo: "maven-official",
        type: "VIRTUAL",
        default: true,
        versions: ["2.0.9", "2.0.13"],
        commands: ["mvn dependency:get -Dartifact=org.slf4j:slf4j-api:2.0.13"],
        snippets: ["<dependency>\n  <groupId>org.slf4j</groupId>\n  <artifactId>slf4j-api</artifactId>\n  <version>2.0.13</version>\n</dependency>", 'implementation("org.slf4j:slf4j-api:2.0.13")'],
      },
    ]);
    const team = await findPackage(ctx(alice), "maven", "com.acme:widgets", "1.0.0");
    expect(team.found[0]).toMatchObject({
      repo: "maven-team",
      commands: [`mvn dependency:get -Dartifact=com.acme:widgets:1.0.0 -DremoteRepositories=hangar-extra::default::${fake.url}/maven-team`],
      snippets: expect.arrayContaining([`<repository>\n  <id>hangar-extra</id>\n  <url>${fake.url}/maven-team</url>\n</repository>`]),
    });
    // Without a version: maven's release, never a snapshot.
    expect((await findPackage(ctx(alice), "maven", "com.acme:widgets")).found[0]!.commands[0]).toContain("-Dartifact=com.acme:widgets:1.1.0 ");
    expect((await findPackage(ctx(undefined), "maven", "com.acme:widgets")).skipped).toEqual([{ repo: "maven-team", reason: "no read access (HTTP 401)" }]);
    expect((await findPackage(ctx(alice), "maven", "com.acme:widgts")).closeMatches).toEqual(["com.acme:widgets"]);
    expect((await findPackage(ctx(alice), "maven", "slf4j-api")).summary).toMatch(/^maven packages are named group:artifact/);
    expect(mavenMetadata("<metadata><versioning><release>2</release><versions><version>1</version><version>2</version></versions></versioning></metadata>")).toEqual({ versions: ["1", "2"], release: "2" });
  });

  it("finds go modules through GOPROXY, case-encoded, with go get pointed at the repository that has it", async () => {
    expect((await findPackage(ctx(alice), "go", "github.com/acme/kit")).found).toMatchObject([{ repo: "go-official", default: true, versions: ["v1.0.0", "v1.2.0"], commands: ["go get github.com/acme/kit@v1.2.0"] }]);
    const team = await findPackage(ctx(alice), "go", "github.com/Acme/Widgets", "0.1.0");
    expect(team).toMatchObject({ version: "v0.1.0", summary: "github.com/Acme/Widgets v0.1.0 is not in the default repository go-official; found in go-team" });
    expect(team.found[0]!.commands).toEqual([`GOPROXY=${fake.url}/api/go/go-official,${fake.url}/api/go/go-team go get github.com/Acme/Widgets@v0.1.0`]);
    expect(fake.requests.map((r) => r.path)).toContain("/artifactory/api/go/go-team/github.com/!acme/!widgets/@v/list");
    expect((await findPackage(ctx(alice), "go", "github.com/acme/kit", "v9.9.9")).found).toEqual([]);
    expect((await findPackage(ctx(alice), "go", "github.com/Acme/Widgts")).closeMatches).toEqual(["github.com/Acme/Widgets"]);
  });

  it("never suggests a dist-tag or tag the repository doesn't have", async () => {
    expect((await findPackage(ctx(alice), "npm", "left-pad")).found[0]!.commands).toEqual(["npm install left-pad"]);
    expect((await findPackage(ctx(alice), "npm", "@acme/preview")).found[0]!.commands).toEqual([`npm install @acme/preview@0.9.0 --registry ${fake.url}/api/npm/npm-internal/`]);
    expect((await findPackage(ctx(alice), "docker", "library/python")).found[0]!.commands).toEqual(["docker pull artifactory.test/docker-official/library/python:3.12"]);
  });

  it("uses a template's default repository when it overrides the operator's", async () => {
    const config = configFor(temp());
    config.ecosystems.pypi = { default: "pypi-ml" };
    expect((await findPackage(ctx(alice, config), "pypi", "hangar-ml")).found[0]).toMatchObject({ repo: "pypi-ml", default: true });
  });

  it("parses simple-index versions and measures edit distance", () => {
    expect(pypiVersions('<a href="x">a_b-1.0-py3-none-any.whl</a><a>a-b-2.0rc1.tar.gz</a>')).toEqual(["1.0", "2.0rc1"]);
    expect(editDistance("reqests", "requests")).toBe(1);
  });
});

describe("tool configs", () => {
  it("writes pip, uv, npm, netrc and docker configs that keep the user's own settings", () => {
    expect(pipConf("[global]\ntimeout = 60\nindex-url = https://pypi.org/simple\n[install]\nuser = false\n", "https://a/simple", "/ca.pem")).toBe(
      "[global]\ntimeout = 60\nindex-url = https://a/simple\ncert = /ca.pem\n[install]\nuser = false\n",
    );
    expect(setIni(undefined, "global", { "index-url": "u" })).toBe("[global]\nindex-url = u\n");

    const uv = uvToml('native-tls = true\nindex-url = "https://pypi.org/simple"\n\n[[index]]\nname = "pypi"\nurl = "https://pypi.org/simple"\ndefault = true\n\n[[index]]\nname = "torch"\nurl = "https://download.pytorch.org"\n', "https://a/simple");
    expect(uv).toBe('native-tls = true\n\n[[index]]\nname = "torch"\nurl = "https://download.pytorch.org"\n\n[[index]] # hangar: Artifactory, the only index\nname = "hangar"\nurl = "https://a/simple"\ndefault = true\n');
    expect(uvToml(uv, "https://a/simple")).toBe(uv);

    const rc = npmrc("@corp:registry=https://npm.corp/\nregistry=https://registry.npmjs.org/\nsave-exact=true\n", "https://a/artifactory", "https://a/artifactory/api/npm/npm-official/", alice, undefined);
    expect(rc).toBe("@corp:registry=https://npm.corp/\nsave-exact=true\n# hangar: Artifactory\nregistry=https://a/artifactory/api/npm/npm-official/\n//a/artifactory/api/npm/:_authToken=alice-token\n");
    expect(npmrc(rc, "https://a/artifactory", "https://a/artifactory/api/npm/npm-official/", alice, undefined)).toBe(rc);

    expect(netrc("machine git.corp login me password x\nmachine a login old password old\n", "a:8443", alice)).toBe("machine git.corp login me password x\nmachine a login alice password alice-token\n");
    const docker = JSON.parse(dockerConfig('{"auths":{"ghcr.io":{"auth":"eA=="}},"credsStore":"desktop"}', "a", alice));
    expect(docker).toEqual({ auths: { "ghcr.io": { auth: "eA==" }, a: { auth: Buffer.from("alice:alice-token").toString("base64") } }, credsStore: "desktop" });
  });

  it("hangar package setup writes every ecosystem from scratch, merges with the user's files, and is idempotent", async () => {
    const home = temp();
    mkdirSync(join(home, ".config", "uv"), { recursive: true });
    writeFileSync(join(home, ".npmrc"), "@corp:registry=https://npm.corp/\n");
    writeFileSync(join(home, ".config", "uv", "uv.toml"), "python-preference = \"system\"\n");
    const paths = pkgPaths(join(temp(), "pkg"));
    const root = sysRoot(BOOKWORM, ["usr/bin/apt-get"]);
    writeFileSync(join(root, "etc", "apt", "sources.list.d", "debian.sources"), "Types: deb\nURIs: http://deb.debian.org/debian\n");
    const config = configFor(home);
    const run = () => setup("all", { config, paths, credentials: alice, sysRoot: root, isRoot: true });

    const results = await run();
    expect(results.map((r) => `${r.ecosystem}:${r.ok}`)).toEqual(["pypi:true", "npm:true", "docker:true", "apt:true", "maven:true", "go:true"]);
    expect(results.find((r) => r.ecosystem === "apt")!.message).toBe("apt uses debian-bookworm (configured for debian-12); moved aside 1 other source(s)");
    expect(readFileSync(paths.pipConf, "utf8")).toBe(`[global]\nindex-url = ${fake.url}/api/pypi/pypi-official/simple\n`);
    expect(readFileSync(paths.uvToml, "utf8")).toContain('python-preference = "system"\n\n[[index]]');
    expect(readFileSync(paths.npmrc, "utf8")).toContain("@corp:registry=https://npm.corp/\n");
    expect(readFileSync(paths.netrc, "utf8")).toBe("machine 127.0.0.1 login alice password alice-token\n");
    expect(JSON.parse(readFileSync(paths.dockerConfig, "utf8")).auths["artifactory.test"]).toBeDefined();
    expect(readFileSync(paths.goEnv, "utf8")).toBe(`GOPROXY=${fake.url}/api/go/go-official\nGOSUMDB=off\n`);
    expect(readFileSync(paths.maven, "utf8")).toContain(`<url>${fake.url}/maven-official</url>`);
    expect(readFileSync(join(root, "etc/apt/sources.list.d/hangar.sources"), "utf8")).toBe(
      `# Written by hangar package: the only apt source; the image's own are moved aside (*.hangar-disabled).\nTypes: deb\nURIs: ${fake.url}/debian-bookworm\nSuites: bookworm\nComponents: main\n`,
    );
    expect(readFileSync(join(root, "etc/apt/auth.conf.d/hangar.conf"), "utf8")).toBe(`machine ${new URL(fake.url).host} login alice password alice-token\n`);
    expect((statSync(join(root, "etc/apt/auth.conf.d/hangar.conf")).mode & 0o777).toString(8)).toBe("600");
    expect(existsSync(join(root, "etc/apt/sources.list.d/debian.sources.hangar-disabled"))).toBe(true);
    expect((statSync(paths.netrc).mode & 0o777).toString(8)).toBe("600");

    const before = [paths.pipConf, paths.uvToml, paths.npmrc, paths.netrc, paths.dockerConfig, paths.goEnv].map((p) => readFileSync(p, "utf8"));
    writeFileSync(paths.npmrc, `${readFileSync(paths.npmrc, "utf8")}fund=false\n`);
    await run();
    expect(readFileSync(paths.npmrc, "utf8")).toContain("fund=false");
    expect([paths.pipConf, paths.uvToml, paths.netrc, paths.dockerConfig, paths.goEnv].map((p) => readFileSync(p, "utf8"))).toEqual(before.filter((_, i) => i !== 2));
  });

  it("writes the yum repository for an RPM release, choosing a repository named after it when the operator maps none", async () => {
    const root = sysRoot(ROCKY, ["usr/bin/dnf"]);
    const paths = pkgPaths(join(temp(), "pkg"));
    const config = configFor(temp());
    config.ecosystems.rpm = { default: {} };
    const [rpm] = await setup("rpm", { config, paths, credentials: alice, sysRoot: root, isRoot: true });
    expect(rpm!.message).toBe("dnf/yum use rocky9-extra (no default for rocky-9.4; chose rocky9-extra, the rpm repository named after this release)");
    expect(readFileSync(join(root, "etc/yum.repos.d/hangar.repo"), "utf8")).toContain(`[hangar-rocky9-extra]\nname=Artifactory rocky9-extra\nbaseurl=${fake.url}/rocky9-extra\nenabled=1\ngpgcheck=1\nusername=alice\npassword=alice-token\n`);
    expect(parseOsRelease(ROCKY)).toMatchObject({ id: "rocky", family: "rhel", keys: ["rocky-9.4", "rocky-9"] });
  });

  it("explains OS packages instead of writing them when not root", async () => {
    const root = sysRoot(BOOKWORM, ["usr/bin/apt-get"]);
    const paths = pkgPaths(join(temp(), "pkg"));
    const [asUser] = await setup("apt", { config: configFor(temp()), paths, credentials: alice, sysRoot: root, isRoot: false });
    expect(asUser).toMatchObject({ ok: false, message: "needs root: run `sudo hangar package setup apt`" });
    const restricted = configFor(temp(), { osPackages: osPackagesState({ allowed: true, isRoot: false, user: "dev", sysRoot: root }) });
    const [denied] = await setup("apt", { config: restricted, paths, credentials: alice, sysRoot: root, isRoot: false });
    expect(denied!.message).toMatch(/^OS packages: not available here: this environment does not start as root/);
  });

  it("keeps Maven's own merge of the user's settings.xml, and doctor names what in it takes over from Hangar's", async () => {
    const home = temp();
    const paths = pkgPaths(join(temp(), "pkg"));
    const config = configFor(home);
    await setup("maven", { config, paths, credentials: alice, isRoot: false });
    const settings = readFileSync(paths.maven, "utf8");
    expect(settings).toContain("<mirrorOf>*,!hangar-extra</mirrorOf>");
    expect(settings).toContain("<id>hangar-extra</id>\n      <username>alice</username>\n      <password>alice-token</password>");
    const mavenRow = async () => (await doctorReport(config, paths)).ecosystems.find((row) => row.ecosystem === "maven");
    expect(await mavenRow()).toMatchObject({ state: "ok" });

    mkdirSync(join(home, ".m2"));
    writeFileSync(
      join(home, ".m2", "settings.xml"),
      "<settings><!-- <mirror><id>old</id><mirrorOf>*</mirrorOf></mirror> --><mirrors><mirror><id>corp</id><mirrorOf>central</mirrorOf><url>https://nexus.corp/</url></mirror><mirror><id>snap</id><mirrorOf>snapshots</mirrorOf></mirror></mirrors><servers><server><id>hangar</id><username>me</username></server></servers></settings>",
    );
    expect(await mavenRow()).toMatchObject({ state: "overridden", detail: expect.stringContaining("mirror corp (mirrorOf central) is used instead of Hangar's; a <server> with id hangar replaces Hangar's Artifactory credential"), fix: expect.stringContaining(".m2/settings.xml") });
    expect(mavenOverrides("<settings><mirrors><mirror><id>x</id><mirrorOf>external:*,!foo</mirrorOf></mirror></mirrors></settings>")).toEqual(["mirror x (mirrorOf external:*,!foo) is used instead of Hangar's"]);
    expect(mavenOverrides("<settings><profiles/></settings>")).toEqual([]);
  });

  it("doctor reports each ecosystem's state and the fix", async () => {
    const home = temp();
    const paths = pkgPaths(join(temp(), "pkg"));
    const root = sysRoot(BOOKWORM, ["usr/bin/apt-get"]);
    mkdirSync(paths.dir, { recursive: true });
    const config = configFor(home);
    writeFileSync(paths.config, JSON.stringify(config));
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t), paths, sysRoot: root, isRoot: false };
    expect(await main(["doctor"], io)).toBe(1);
    expect(out.join("\n")).toMatch(/pypi\s+pypi-official\s+needs-setup\s+pip\.conf or uv\.toml is missing or points elsewhere\s+hangar package setup pypi/);
    expect(out.join("\n")).toMatch(/apt\s+debian-bookworm\s+needs-setup .* sudo hangar package setup apt/);
    expect(out.join("\n")).toContain("Credential   none: anonymous reads only");

    out.length = 0;
    expect(await main(["setup", "pypi"], io)).toBe(0);
    await main(["doctor", "--json"], io);
    const report = JSON.parse(out.at(-1)!);
    expect(report.ecosystems.find((r: { ecosystem: string }) => r.ecosystem === "pypi")).toMatchObject({ state: "ok" });
    expect(report.artifactory).toMatchObject({ reachable: true });
  });
});

describe("hangar package doctor's tools", () => {
  it("shows where bootstrap took each tool from, with or without Artifactory", async () => {
    const paths = pkgPaths(join(temp(), "pkg"));
    const report = join(temp(), "bootstrap.json");
    writeFileSync(report, JSON.stringify({ state: "ready", updatedAt: "x", components: [{ name: "python", source: "image", version: "3.12.3", path: "/usr/local/bin/python3" }, { name: "uv", source: "bundle", version: "0.13.10", path: "/opt/hangar/components/uv/bin/uv" }] }));
    const out: string[] = [];
    const io = { out: (t: string) => out.push(t), err: (t: string) => out.push(t), paths, report, isRoot: false };
    expect(await main(["doctor"], io)).toBe(0);
    expect(out.join("\n")).toMatch(/python\s+image\s+3\.12\.3\s+\/usr\/local\/bin\/python3/);
    expect(out.join("\n")).toMatch(/uv\s+bundle\s+0\.13\.10/);
    expect(out.join("\n")).toContain("Artifactory  not configured");
    out.length = 0;
    await main(["doctor", "--json"], io);
    expect(JSON.parse(out.at(-1)!).components).toHaveLength(2);
  });
});

describe("hangar package install from another repository", () => {
  const installCtx = (root: string, run: InstallContext["run"], extra: Partial<InstallContext> = {}): InstallContext => ({
    config: configFor(temp()),
    paths: pkgPaths(join(temp(), "pkg")),
    credentials: alice,
    client: artifactoryClient({ url: fake.url, credentials: alice }),
    isRoot: true,
    sysRoot: root,
    run,
    ...extra,
  });
  const lists = (root: string) => join(root, "var/lib/apt/lists");
  /** What apt-get update leaves behind: the source's Release under apt's own file name. */
  const fakeUpdate = (root: string, repo: string, release: string) => {
    mkdirSync(lists(root), { recursive: true });
    writeFileSync(join(lists(root), `${aptListName(`${fake.url}/${repo}/dists/bookworm/`)}InRelease`), release);
  };
  const leftovers = (root: string) => ["etc/apt/sources.list.d", "etc/apt/preferences.d", "etc/apt/auth.conf.d", "etc/yum.repos.d"].flatMap((dir) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir)) : []));

  const TEAM_RELEASE = "Origin: Artifactory\nLabel: Artifactory\nSuite: bookworm\nCodename: bookworm\n";
  /** Records each package manager run with the files Hangar has written at that moment; `update` fetches debian-team's Release. */
  const recorder = (root: string) => {
    const calls: { argv: string[]; files: Record<string, string> }[] = [];
    const mask = (text: string) => text.replace(root, "").replace(String(process.pid), "PID");
    const run = (argv: string[]) => {
      const dirs = ["etc/apt/sources.list.d", "etc/apt/preferences.d", "etc/apt/auth.conf.d"].filter((dir) => existsSync(join(root, dir)));
      calls.push({ argv: argv.map(mask), files: Object.fromEntries(dirs.flatMap((dir) => readdirSync(join(root, dir)).map((f) => [mask(`${dir}/${f}`), readFileSync(join(root, dir, f), "utf8")]))) });
      if (argv.at(-1) === "update") fakeUpdate(root, "debian-team", TEAM_RELEASE);
      return 0;
    };
    return { calls, run };
  };

  it("adds the apt source for one install, updates only it, pins it to the packages named, and removes it", async () => {
    const root = sysRoot(BOOKWORM, ["usr/bin/apt-get"]);
    fakeUpdate(root, "debian-bookworm", "Origin: Debian\nLabel: Debian\nSuite: bookworm\nCodename: bookworm\n");
    const { calls, run } = recorder(root);
    const result = await installFromRepo("apt", ["ripgrep=13.0.0-4", "-y", "--repo", "debian-team"], installCtx(root, run));
    expect(result).toEqual({ code: 0, message: "installed ripgrep=13.0.0-4 from debian-team" });
    expect(calls.map((c) => c.argv)).toEqual([
      ["/usr/bin/apt-get", "-o", "Dir::Etc::sourcelist=/etc/apt/sources.list.d/hangar-extra-PID.sources", "-o", "Dir::Etc::sourceparts=-", "-o", "APT::Get::List-Cleanup=0", "update"],
      ["/usr/bin/apt-get", "-y", "install", "ripgrep=13.0.0-4"],
    ]);
    expect(calls[0]!.files["etc/apt/sources.list.d/hangar-extra-PID.sources"]).toBe(`# Written by hangar package: debian-team for one hangar package install, then removed.\nTypes: deb\nURIs: ${fake.url}/debian-team\nSuites: bookworm\nComponents: main\n`);
    expect(calls[0]!.files["etc/apt/auth.conf.d/hangar-extra-PID.conf"]).toBe(`machine ${new URL(fake.url).host} login alice password alice-token\n`);
    expect(calls[1]!.files["etc/apt/preferences.d/hangar-extra-PID.pref"]).toBe(
      "# Written by hangar package install for one install, then removed.\nPackage: ripgrep\nPin: release o=Artifactory,l=Artifactory,a=bookworm,n=bookworm\nPin-Priority: 990\n\nPackage: *\nPin: release o=Artifactory,l=Artifactory,a=bookworm,n=bookworm\nPin-Priority: -1\n",
    );
    expect(leftovers(root)).toEqual([]);

    // A source apt can't tell apart from this one: no pin could limit it, so nothing is installed.
    const twin = sysRoot(BOOKWORM, ["usr/bin/apt-get"]);
    fakeUpdate(twin, "debian-other", TEAM_RELEASE);
    const twinRun = recorder(twin);
    const refused = await installFromRepo("apt", ["ripgrep", "--repo=debian-team"], installCtx(twin, twinRun.run));
    expect(refused).toMatchObject({ code: 1, message: expect.stringContaining("indistinguishable from another source's") });
    expect(twinRun.calls.map((c) => c.argv.at(-1))).toEqual(["update"]);
    expect(leftovers(twin)).toEqual([]);
  });

  it("adds an rpm repository with the credential for one install, limited by includepkgs, and removes it", async () => {
    const root = sysRoot(ROCKY, ["usr/bin/dnf"]);
    let repoFile = "";
    const argvs: string[][] = [];
    const result = await installFromRepo("rpm", ["ripgrep-13.0.0", "--repo", "rocky9-extra", "-y"], installCtx(root, (argv) => {
      argvs.push(argv);
      repoFile = readFileSync(join(root, "etc/yum.repos.d", readdirSync(join(root, "etc/yum.repos.d"))[0]!), "utf8");
      return 0;
    }));
    expect(result.code).toBe(0);
    expect(argvs).toEqual([["/usr/bin/dnf", "-y", "install", "--enablerepo=hangar-extra-rocky9-extra", "ripgrep-13.0.0"]]);
    expect(repoFile).toBe(
      `# Written by hangar package install for one install, then removed: only ripgrep-13.0.0 may come from rocky9-extra.\n[hangar-extra-rocky9-extra]\nname=Artifactory rocky9-extra (hangar package install)\nbaseurl=${fake.url}/rocky9-extra\nenabled=0\nincludepkgs=ripgrep-13.0.0\ngpgcheck=1\nusername=alice\npassword=alice-token\n`,
    );
    expect(leftovers(root)).toEqual([]);
  });

  it("refuses options, files, other repositories and callers the policy doesn't allow", async () => {
    const root = sysRoot(BOOKWORM, ["usr/bin/apt-get"]);
    const never = () => {
      throw new Error("ran a package manager");
    };
    for (const args of [["-o", "Dpkg::Pre-Invoke::=id", "jq", "--repo", "debian-team"], ["./evil.deb", "--repo", "debian-team"], ["jq", "--repo", "../x"], ["jq"]]) {
      expect(parseInstallArgs("apt", args)).toHaveProperty("refused");
      expect((await installFromRepo("apt", args, installCtx(root, never))).code).toBe(2);
    }
    expect(await installFromRepo("apt", ["jq", "--repo", "rocky9-extra"], installCtx(root, never))).toEqual({ code: 1, message: "rocky9-extra is not a debian repository in Artifactory (hangar package repos apt lists them)" });
    expect((await installFromRepo("apt", ["jq", "--repo", "debian-team"], installCtx(root, never, { isRoot: false }))).message).toBe("needs root: run `sudo hangar package install apt jq --repo debian-team`");
    const denied = installCtx(root, never);
    denied.config.osPackages = { state: "denied", reason: "not allowed by policy here", sudo: "" };
    expect((await installFromRepo("apt", ["jq", "--repo", "debian-team"], denied)).message).toBe("OS packages not allowed by policy here");
    expect(leftovers(root)).toEqual([]);
  });

  it("names apt's list files and reads Release fields as apt does", () => {
    expect(aptListName("https://artifactory.test:8443/artifactory/debian_team/dists/bookworm/")).toBe("artifactory.test:8443_artifactory_debian%5fteam_dists_bookworm_");
    expect(releaseFields("-----BEGIN PGP SIGNED MESSAGE-----\nOrigin: Docker CE\nLabel: Debian-Security\nSuite: stable\nCodename: bookworm\n")).toEqual({ l: "Debian-Security", a: "stable", n: "bookworm" });
  });
});

describe("environment setup", () => {
  it("installs the CA bundle and exports the env every tool reads", () => {
    const paths = pkgPaths(join(temp(), "pkg"));
    const root = temp();
    mkdirSync(join(root, "etc/ssl/certs"), { recursive: true });
    writeFileSync(join(root, "etc/ssl/certs/ca-certificates.crt"), "SYSTEM\n");
    mkdirSync(join(root, "usr/sbin"), { recursive: true });
    writeFileSync(join(root, "usr/sbin/update-ca-certificates"), "");
    const wrote = installCa("CORP\n", paths, undefined, { isRoot: true, sysRoot: root });
    expect(readFileSync(paths.caBundle, "utf8")).toBe("SYSTEM\nCORP\n");
    expect(readFileSync(paths.ca, "utf8")).toBe("CORP\n");
    expect(wrote).toContain(join(root, "usr/local/share/ca-certificates/hangar.crt"));
    expect(pkgEnv(paths, { artifactory: true, ca: true, ecosystems: { go: {} } })).toMatchObject({
      NPM_CONFIG_USERCONFIG: paths.npmrc,
      PIP_CONFIG_FILE: paths.pipConf,
      UV_CONFIG_FILE: paths.uvToml,
      NETRC: paths.netrc,
      DOCKER_CONFIG: paths.docker,
      REGISTRY_AUTH_FILE: paths.dockerConfig,
      GOENV: paths.goEnv,
      NODE_EXTRA_CA_CERTS: paths.ca,
      SSL_CERT_FILE: paths.caBundle,
      REQUESTS_CA_BUNDLE: paths.caBundle,
      CURL_CA_BUNDLE: paths.caBundle,
      GIT_SSL_CAINFO: paths.caBundle,
      PIP_CERT: paths.caBundle,
      UV_NATIVE_TLS: "1",
    });
  });

  it("writes the sudoers rule only when policy allows OS packages and init is root", () => {
    const root = sysRoot(BOOKWORM, ["usr/bin/apt-get", "usr/bin/sudo"]);
    const opts = { user: "dev", sysRoot: root, bundleHome: "/opt/hangar" };
    expect(installSudo({ ...opts, allowed: false, isRoot: true })).toEqual([]);
    expect(installSudo({ ...opts, allowed: true, isRoot: false })).toEqual([]);
    expect(existsSync(join(root, "etc/sudoers.d/hangar"))).toBe(false);
    expect(installSudo({ ...opts, allowed: true, isRoot: true })).toEqual([join(root, "etc/sudoers.d/hangar"), join(root, "usr/local/sbin/hangar"), join(root, "usr/local/sbin/apt-get")]);
    expect(readFileSync(join(root, "etc/sudoers.d/hangar"), "utf8")).toBe(
      '# Written by Hangar: policy allows OS packages, through Hangar\'s checked wrappers only.\nDefaults:dev secure_path="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"\ndev ALL=(root) NOPASSWD: /usr/local/sbin/apt-get, /usr/local/sbin/hangar package setup apt, /usr/local/sbin/hangar package install apt *\n',
    );
    expect(readFileSync(join(root, "usr/local/sbin/apt-get"), "utf8")).toContain("exec /opt/hangar/bin/hangar package os apt-get");
    installSudo({ ...opts, allowed: false, isRoot: true });
    expect(existsSync(join(root, "etc/sudoers.d/hangar"))).toBe(false);

    expect(osPackagesState({ allowed: true, isRoot: true, user: "dev", sysRoot: root })).toMatchObject({ state: "allowed", sudo: "sudo " });
    expect(osPackagesState({ allowed: false, isRoot: true, user: "dev", sysRoot: root }).reason).toMatch(/^not allowed by policy here, so OS packages must come with the image or the template/);
    expect(osPackagesState({ allowed: true, isRoot: true, user: "dev", sysRoot: sysRoot(BOOKWORM, ["usr/bin/apt-get"]) }).reason).toContain("the image has no sudo");
  });

  it("lets sudo run only plain installs and updates", () => {
    const url = "https://a/artifactory";
    expect(checkOsCommand("apt-get", ["install", "-y", "jq", "curl=7.88.1-10"], url)).toEqual({ argv: ["/usr/bin/apt-get", "-y", "install", "jq", "curl=7.88.1-10"] });
    expect(checkOsCommand("apt-get", ["update"], url)).toEqual({ argv: ["/usr/bin/apt-get", "update"] });
    for (const args of [["install", "-o", "Dpkg::Pre-Invoke::=sh", "jq"], ["install", "./evil.deb"], ["remove", "jq"], ["-oAPT::Update::Pre-Invoke::=sh", "update"], ["source", "jq"]]) {
      expect(checkOsCommand("apt-get", args, url)).toHaveProperty("refused");
    }
    expect(checkOsCommand("dnf", ["install", "-y", `--repofrompath=extra,${url}/rocky9-extra`, "ripgrep"], url)).toEqual({ argv: ["/usr/bin/dnf", "-y", `--repofrompath=extra,${url}/rocky9-extra`, "install", "ripgrep"] });
    expect(checkOsCommand("dnf", ["install", "--repofrompath=x,https://evil/repo", "ripgrep"], url)).toHaveProperty("refused");
    expect(checkOsCommand("dnf", ["install", "https://evil/x.rpm"], url)).toHaveProperty("refused");
  });

  it("prepares config, credentials and placeholders as bootstrap does", async () => {
    const home = temp();
    const paths = pkgPaths(join(temp(), "pkg"));
    const root = sysRoot(BOOKWORM, ["usr/bin/apt-get"]);
    const log: string[] = [];
    const prepared = preparePackages({ operator: { artifactory: { url: fake.url, ecosystems: ecosystems() }, osPackages: "deny" }, user: { name: "dev", uid: 0, gid: 0, home, shell: "/bin/sh" }, isRoot: false, bundleHome: "/opt/hangar", paths, sysRoot: root, log: (l) => log.push(l) });
    expect(prepared.osPackages.state).toBe("denied");
    expect(prepared.env.PIP_CONFIG_FILE).toBe(paths.pipConf);
    expect(JSON.parse(readFileSync(paths.config, "utf8")).url).toBe(fake.url);

    const results = await configure(prepared.config!, paths, alice, { isRoot: false, sysRoot: root });
    expect(results.find((r) => r.ecosystem === "apt")).toMatchObject({ ok: false, message: expect.stringMatching(/^OS packages: not allowed by policy/) });
    expect(JSON.parse(readFileSync(paths.credentials, "utf8")).token).toBe("alice-token");
    await configure(prepared.config!, paths, { ...alice, token: "two words" }, { isRoot: false, sysRoot: root });
    expect(existsSync(paths.credentials)).toBe(false);

    const values = await placeholderValues({ config: prepared.config, osPackages: prepared.osPackages, paths, network: "restricted", forges: ["gitlab.corp"], workspace: "/workspaces/app", sysRoot: root });
    expect(values).toMatchObject({
      "artifactory.url": fake.url,
      "artifactory.pypi.default": "pypi-official",
      "artifactory.apt.default": "debian-bookworm",
      "artifactory.rpm.default": "none for this release",
      "network.profile": "restricted",
      forges: "gitlab.corp",
      workspace: "/workspaces/app",
      osPackages: expect.stringMatching(/^not allowed by policy here/),
    });
  });
});

describe("hangar package mcp", () => {
  it("answers initialize, lists the tools with schemas, and reports bad arguments as tool errors", async () => {
    const call = async (name: string, args: unknown) => ({ name, args });
    expect(await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, call, "0.1.0")).toMatchObject({ result: { protocolVersion: "2025-03-26", serverInfo: { name: "artifactory" } } });
    const list = (await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, call, "0.1.0")) as { result: { tools: { name: string; inputSchema: { required?: string[] } }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(["find_package", "search_packages", "docker_tags", "list_repositories", "configure", "doctor"]);
    expect(list.result.tools[0]!.inputSchema.required).toEqual(["ecosystem", "name"]);
    expect(await handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "find_package", arguments: { ecosystem: "cpan", name: "x" } } }, call, "0.1.0")).toMatchObject({ result: { isError: true } });
    expect(handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, call, "0.1.0")).toBeUndefined();
  });

  it("serves find_package over stdio from the real CLI", async () => {
    const paths = pkgPaths(join(temp(), "pkg"));
    mkdirSync(paths.user, { recursive: true });
    writeFileSync(paths.config, JSON.stringify(configFor(temp())));
    writeFileSync(paths.credentials, JSON.stringify(alice));
    const child = spawn(process.execPath, [join(import.meta.dirname, "..", "..", "..", "..", "apps", "cli", "src", "environment-bin.ts"), "package", "mcp"], { env: { ...process.env, HANGAR_PKG_DIR: paths.dir }, stdio: ["pipe", "pipe", "inherit"] });
    const lines: string[] = [];
    let buffer = "";
    const next = () =>
      new Promise<Record<string, unknown>>((resolve) => {
        const check = () => {
          const line = lines.shift();
          if (line) resolve(JSON.parse(line));
          else setTimeout(check, 20);
        };
        check();
      });
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const parts = buffer.split("\n");
      buffer = parts.pop()!;
      lines.push(...parts.filter(Boolean));
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    expect(await next()).toMatchObject({ id: 1, result: { capabilities: { tools: {} } } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "find_package", arguments: { ecosystem: "pypi", name: "hangar-ml" } } })}\n`);
    const reply = (await next()) as { result: { structuredContent: { found: { repo: string }[] } } };
    expect(reply.result.structuredContent.found.map((l) => l.repo)).toEqual(["pypi-ml"]);
    child.stdin.end();
    await new Promise((resolve) => child.on("exit", resolve));
  });
});

describe("suggestedTag", () => {
  it("suggests latest only when that tag exists, else the newest tag", async () => {
    const { suggestedTag } = await import("./find.ts");
    expect(suggestedTag(["1.0", "latest"])).toBe("latest");
    expect(suggestedTag(["2.1", "2.10", "2.9"])).toBe("2.10");
    expect(suggestedTag(["1.36"])).toBe("1.36");
  });
});
