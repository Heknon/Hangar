import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { currentUser, includeUserProfile, profileScript } from "./bootstrap.ts";
import { bundlePaths } from "./paths.ts";
import { planUser } from "./user.ts";

const passwd = "root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534::/nonexistent:/usr/sbin/nologin\nnode:x:1000:1000::/home/node:/bin/sh\n";
const group = "root:x:0:\nnode:x:1000:\nusers:x:100:\n";

describe("planUser", () => {
  it("uses an existing entry as is", () => {
    expect(planUser("node", passwd, group, "/bin/sh")).toEqual({ user: { name: "node", uid: 1000, gid: 1000, home: "/home/node", shell: "/bin/sh" } });
  });

  it("picks the first free id from 1000 and appends passwd and group lines", () => {
    expect(planUser("dev", passwd, group, "/bin/bash")).toEqual({
      user: { name: "dev", uid: 1001, gid: 1001, home: "/home/dev", shell: "/bin/bash" },
      passwdLine: "dev:x:1001:1001::/home/dev:/bin/bash",
      groupLine: "dev:x:1001:",
    });
  });

  it("reuses a same-named group", () => {
    const plan = planUser("dev", passwd, `${group}dev:x:2000:\n`, "/bin/sh");
    expect(plan.user.gid).toBe(2000);
    expect(plan.groupLine).toBeUndefined();
  });

  it("refuses names that would corrupt /etc/passwd", () => {
    expect(() => planUser("a:b", passwd, group, "/bin/sh")).toThrow(/not a valid user name/);
  });
});

describe("login shells", () => {
  const sh = (script: string, body: string) => spawnSync("/bin/sh", ["-c", `. "$1"; ${body}`, "sh", script], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });

  it("take every value as it is: a $, a backtick and a quote are not expanded", () => {
    const dir = mkdtempSync(join(tmpdir(), "hangar-test-profile-"));
    const nasty = `a $HOME \`touch ${dir}/pwned\` 'b' "c" \\d $(touch ${dir}/pwned2)`;
    const script = join(dir, "profile.sh");
    writeFileSync(script, profileScript(bundlePaths({ HANGAR_HOME: "/opt/it's" }), { head: ["/opt/it's/bin"], tail: [], forge: false, env: { NASTY: nasty, "bad-key": "x", "1X": "y", OK_1: "z" } }));
    const out = sh(script, 'printf "%s\\n%s\\n%s\\n%s" "$NASTY" "$HANGAR_HOME" "$OK_1" "$PATH"');
    expect(out.stderr).toBe("");
    expect(out.stdout.split("\n")).toEqual([nasty, "/opt/it's", "z", "/opt/it's/bin:/usr/bin:/bin"]);
    expect([existsSync(join(dir, "pwned")), existsSync(join(dir, "pwned2"))]).toEqual([false, false]);
    expect(readFileSync(script, "utf8")).not.toMatch(/bad-key|1X=/);
    // Sourced twice, PATH gains the directory once.
    expect(sh(script, `. "$1"; printf %s "$PATH"`).stdout).toBe("/opt/it's/bin:/usr/bin:/bin");
  });

  it("without root, include the profile from the user's own login files, once", () => {
    const home = mkdtempSync(join(tmpdir(), "hangar-test-home-"));
    writeFileSync(join(home, ".bash_profile"), "export FROM_BASH=1");
    includeUserProfile(home, "/run/hangar/profile.sh");
    includeUserProfile(home, "/run/hangar/profile.sh");
    const profile = readFileSync(join(home, ".profile"), "utf8");
    expect(profile.match(/profile\.sh/g)).toHaveLength(2);
    expect(profile).toContain("[ -r '/run/hangar/profile.sh' ] && . '/run/hangar/profile.sh'");
    expect(readFileSync(join(home, ".bash_profile"), "utf8")).toMatch(/^export FROM_BASH=1\n# hangar: .*\n\[ -r /);
    expect(existsSync(join(home, ".bash_login"))).toBe(false);
  });
});

describe("currentUser", () => {
  it("falls back to the uid, $HOME or /tmp, and the spec's name when the uid has no passwd entry", () => {
    const missing = () => {
      throw new Error("ENOENT: no such file or directory, uv_os_get_passwd");
    };
    const uid = process.getuid?.() ?? 0;
    expect(currentUser({ HOME: "/home/dev" }, "dev", missing)).toMatchObject({ name: "dev", uid, home: "/home/dev", shell: "/bin/sh" });
    expect(currentUser({ HOME: "/" }, undefined, missing)).toMatchObject({ name: String(uid), home: "/tmp" });
    expect(currentUser({}, undefined, missing).home).toBe("/tmp");
    expect(currentUser({ HOME: "/h" }).home).toBe("/h");
  });
});
