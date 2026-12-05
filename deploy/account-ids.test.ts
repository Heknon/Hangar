import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "bun:test";

/**
 * The leak guard: the repository is public, so no identifier of the owner's accounts is ever committed. The hosted
 * deployment (docs/operations/hosted.md) gets every one of them from the kit's variables at run time; the code,
 * docs and tests name made-up ones (`example-team`, AWS's documented account numbers).
 *
 * What it looks for, in every tracked or new file:
 * - Vercel project and team ids (`prj_…`, `team_…`), and `*.vercel.app` hosts that are not made-up examples;
 * - AWS ARNs and account numbers other than AWS's documentation examples and the public image owners;
 * - Neon endpoint hosts (`ep-…`), Google OAuth client ids (`….apps.googleusercontent.com`), S3 bucket URLs;
 * - and, when ISLET_ACCOUNT_DENYLIST is set (comma-separated, on the owner's machine or as a CI secret), each
 *   of those strings anywhere.
 */
const ROOT = resolve(import.meta.dir, "..");

/** AWS's documentation account numbers, zero-filled test ones, and Canonical's public AMI owner. */
const FAKE_ACCOUNTS = new Set(["123456789012", "111122223333", "444455556666", "000000000000", "000000000001", "000000000002", "099720109477"]);
/** Bucket names the tests and docs use as examples. */
const FAKE_BUCKETS = new Set(["bucket", "examplebucket", "snaps"]);

const files = (): string[] => {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((path) => path && !/(^|\/)bun\.lock$|\.(png|jpe?g|gif|ico|webp|woff2?|ttf|cast|gz|zip)$/.test(path));
};

interface Finding {
  file: string;
  line: number;
  what: string;
  text: string;
}

const RULES: { what: string; pattern: RegExp; allowed?: (match: RegExpExecArray) => boolean }[] = [
  { what: "a Vercel project or team id", pattern: /\b(?:prj|team)_[A-Za-z0-9]{16,}\b/g },
  { what: "a vercel.app host that is not a made-up example", pattern: /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.vercel\.app\b/g, allowed: (m) => /(?:^|[-.])(?:example|other)-team\.vercel\.app$/.test(m[0]) },
  { what: "an AWS account number in an ARN", pattern: /\barn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12}):/g, allowed: (m) => FAKE_ACCOUNTS.has(m[1]!) },
  { what: "a Neon endpoint host", pattern: /\bep-[a-z0-9]+-[a-z0-9-]+\.[a-z0-9.-]*neon\.tech\b/g },
  { what: "a Google OAuth client id", pattern: /\b\d{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com\b/g },
  { what: "an S3 bucket URL", pattern: /\b([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])\.s3[.-](?:[a-z0-9-]+\.)?amazonaws\.com\b/g, allowed: (m) => FAKE_BUCKETS.has(m[1]!) || /example/.test(m[1]!) },
];

export function scan(text: string, file: string, denylist: readonly string[] = []): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const rule of RULES) {
      rule.pattern.lastIndex = 0;
      for (let m = rule.pattern.exec(line); m; m = rule.pattern.exec(line)) {
        if (!rule.allowed?.(m)) findings.push({ file, line: i + 1, what: rule.what, text: m[0] });
      }
    }
    for (const value of denylist) if (line.includes(value)) findings.push({ file, line: i + 1, what: "a value on ISLET_ACCOUNT_DENYLIST", text: "(denylisted)" });
  });
  return findings;
}

describe("the leak guard", () => {
  it("finds no identifier of anyone's accounts in the repository", () => {
    const denylist = (process.env.ISLET_ACCOUNT_DENYLIST ?? "").split(",").map((v) => v.trim()).filter((v) => v.length >= 6);
    const findings: Finding[] = [];
    for (const file of files()) {
      let text: string;
      try {
        text = readFileSync(join(ROOT, file), "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      // This file names the patterns, not values.
      if (file === "deploy/account-ids.test.ts") continue;
      findings.push(...scan(text, file, denylist));
    }
    expect(findings.map((f) => `${f.file}:${f.line}: ${f.what}: ${f.text}`)).toEqual([]);
  });

  it("catches what it is for, and lets the made-up examples through", () => {
    const real = [
      `team_${"A".repeat(24)}`,
      `prj_${"b1".repeat(14)}`,
      "https://islet-git-dev-acme.vercel.app",
      `arn:aws:iam::${"9".repeat(12)}:role/islet`,
      "ep-cool-darkness-123456.eu-central-1.aws.neon.tech",
      `1234567890-${"a".repeat(32)}.apps.googleusercontent.com`,
      "https://acme-islet-snapshots.s3.eu-central-1.amazonaws.com/x",
    ];
    for (const value of real) expect(scan(value, "x")).toHaveLength(1);
    const examples = ["https://islet-git-dev-example-team.vercel.app", "arn:aws:iam::123456789012:role/islet", "https://examplebucket.s3.amazonaws.com/x", "AUTH_GOOGLE_ID"];
    for (const value of examples) expect(scan(value, "x")).toEqual([]);
    expect(scan("owner-secret-host.example", "x", ["owner-secret-host"])).toHaveLength(1);
  });
});
