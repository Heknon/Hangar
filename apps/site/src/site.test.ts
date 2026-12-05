import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { Spec } from "@islet/protocol";
import { BILLING_DEFAULTS } from "../../broker/src/config.ts";
import { fullTree } from "../../cli/src/commands/full.ts";
import { answerText, loadSpec, operationsByTag } from "./api.ts";
import { buildSite, cards, consoleTokens, type BuildResult } from "./build.ts";
import { moveCommandEntry } from "../../cli/src/commands/networks.ts";
import { billed, MOVE, pauseDiagram } from "./diagrams.ts";
import { cardName, checkCards } from "./og.ts";
import { providerRows } from "./providers.ts";
import { CLI_REFERENCE_PATH, cliReference } from "./cli-reference.ts";
import { DEMO_IDS, normalize, readDemo, recordDemo } from "./demo.ts";
import { DOCS_DIR } from "./docs.ts";
import { CONSOLE_SHOTS, consoleShots, CUTS, DEVCONTAINER, HEADLINE, KEEP, SUBHEAD, transcript } from "./landing.ts";
import { NAV } from "./nav.ts";
import { rewriteHref } from "./markdown.ts";
import { FIRST_RUN_COMMAND, INSTALL_COMMAND, LOCAL_CLI, REPO_URL } from "./site-config.ts";

/**
 * The site and the docs (next.md section 15): what they say cannot drift from the code, they link only to what
 * exists, they load nothing from another origin, and their copy keeps to the anti-slop rules' word list.
 */

const ROOT = join(import.meta.dirname, "..", "..", "..");
let out: string;
let built: BuildResult;

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), "islet-site-"));
  built = await buildSite(out);
}, 60_000);
afterAll(() => rmSync(out, { recursive: true, force: true }));

const htmlFiles = () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".html")) files.push(relative(out, path).split(sep).join("/"));
    }
  };
  walk(out);
  return files;
};
const publishedSources = () => NAV.flatMap((s) => s.pages).filter((p) => p.endsWith(".md"));

describe("drift", () => {
  it("shares the console's tokens, its one accent in light and dark included", () => {
    const tokens = consoleTokens();
    expect(tokens).toContain("--accent: #b8400f");
    expect(tokens).toContain("--accent: #ee7a44");
  });

  it("has the CLI reference the CLI's own definitions write (bun run generate)", () => {
    expect(readFileSync(CLI_REFERENCE_PATH, "utf8")).toBe(cliReference());
  });

  it("describes each success answer, never by repeating the operation's summary", () => {
    const echoes: string[] = [];
    for (const { op } of [...operationsByTag(loadSpec()).values()].flat()) {
      for (const [status, r] of Object.entries(op.responses)) {
        if (!/^2\d\d$/.test(status)) continue;
        const text = answerText(status, r.description, op.summary);
        if (!text || text === op.summary) echoes.push(`${op.operationId} ${status}: ${text}`);
      }
    }
    expect(echoes).toEqual([]);
    const page = readFileSync(join(out, "docs", "api", "environments.html"), "utf8");
    expect(page).toContain("<td><code>202</code></td><td>Accepted: the work goes on in the background");
  });

  it("documents every API operation", () => {
    const spec = loadSpec();
    const ids = [...operationsByTag(spec).values()].flat().map((o) => o.op.operationId);
    const api = readdirSync(join(out, "docs", "api"))
      .map((f) => readFileSync(join(out, "docs", "api", f), "utf8"))
      .join("\n");
    expect(ids.length).toBeGreaterThan(50);
    expect(ids.filter((id) => !api.includes(`id="${id}"`) && !api.includes(`id="op-${id}"`) && !api.includes(`>${id}<`))).toEqual([]);
  });

  it("has every landing terminal line in the recording, and the recording is what the CLI prints now", async () => {
    const demo = readDemo();
    expect(Object.keys(demo.demos).sort()).toEqual([...DEMO_IDS].sort());
    // Each cut names a command the recording has (transcript throws otherwise), and shows some output.
    for (const cuts of Object.values(CUTS)) expect(transcript(demo, cuts).some((c) => c.output.length > 0)).toBe(true);
    // Recorded again from the CLI: a change to what the CLI prints must be recorded (bun apps/site/src/demo.ts --write).
    expect(await recordDemo()).toEqual(demo);
  }, 180_000);

  it("folds every time that changes between recordings", () => {
    // Two recordings minutes apart print different times; normalized, they are the same text.
    const status = (created: string, ago: string, active: string, since: string, took: string) =>
      `created    ${created} (${ago} ago)\nactive     ${active} (${since} ago)\nDELETED  ${since} ago\nready ${took}\nbroker http://127.0.0.1:${ago.length}4321\n`;
    const first = normalize(status("2026-12-04T21:06:39.695Z", "1s", "2026-12-04T21:06:40Z", "0s", "(2.4s)"), {});
    const later = normalize(status("2026-12-05T09:12:01Z", "12m", "2026-12-05T09:30:59.1Z", "3h", "(31s)"), {});
    expect(later).toBe(first);
    expect(first).toBe("created    2026-12-01T10:00:00Z (1m ago)\nactive     2026-12-01T10:00:00Z (1m ago)\nDELETED  1m ago\nready (3s)\nbroker http://127.0.0.1:8080\n");
    // Nothing in the committed recording escaped it.
    const recorded = JSON.stringify(readDemo());
    expect(recorded.match(/\b\d+[smhd] ago\b/g)?.filter((ago) => ago !== "1m ago") ?? []).toEqual([]);
  });

  it("prices the plans in the docs as the broker's billing defaults do", () => {
    const pricing = readFileSync(join(DOCS_DIR, "pricing.md"), "utf8");
    const team = BILLING_DEFAULTS.plans.team;
    expect(pricing).toContain(`$${Number(team.monthly).toFixed(0)} per seat per month, or $${Number(team.yearlyPerMonth).toFixed(0)} per seat per month billed yearly`);
    expect(pricing).toContain(`| Hosted snapshot storage | ${BILLING_DEFAULTS.plans.personal.hostedStorageGb} GB | ${team.hostedStorageGbPerSeat} GB per seat`);
  });

  it("shows a devcontainer.json whose command the image has", () => {
    // What each image the example may name ships on its PATH (the devcontainers images' Node toolchain).
    const TOOLS: Record<string, string[]> = { "mcr.microsoft.com/devcontainers/typescript-node:22": ["node", "npm", "npx", "yarn", "git"] };
    const example = JSON.parse(DEVCONTAINER) as { image: string; postCreateCommand: string; customizations: { islet: { agents: string[] } } };
    expect(Spec.safeParse(example).success).toBe(true);
    expect(TOOLS[example.image]).toContain(example.postCreateCommand.split(" ")[0]);
  });

  it("installs with a script the repository has", () => {
    const scripts = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    const script = /bun run ([\w:-]+)$/.exec(INSTALL_COMMAND)?.[1];
    expect(script && scripts[script]).toBeTruthy();
    // The first command after it runs the CLI that script writes for this machine, on any platform.
    expect(scripts[script!]).toContain("bun apps/cli/src/build.ts");
    expect(FIRST_RUN_COMMAND).toBe(`${LOCAL_CLI} server start --local`);
    expect(readFileSync(join(ROOT, "apps/cli/src/build.ts"), "utf8")).toContain("a copy of this machine's as `<out>/islet`");
  });
});

describe("the docs' commands", () => {
  const commands = fullTree.commands.filter((c) => !c.planned);
  /** Every `islet …` line in a shell block of a published page, with its page. */
  const lines = () => {
    const found: { page: string; line: string }[] = [];
    for (const page of publishedSources()) {
      if (page === "reference/cli.md") continue;
      const text = readFileSync(join(DOCS_DIR, page), "utf8");
      for (const block of text.matchAll(/^```(?:sh|bash|console)?\n([\s\S]*?)^```/gm)) {
        const joined = block[1]!.replace(/\\\n\s*/g, " ");
        for (const raw of joined.split("\n")) {
          const line = raw.replace(/^\$ /, "").trim();
          for (const part of line.split(/&&|\|/).map((p) => p.trim())) if (/^islet\s/.test(part)) found.push({ page, line: part });
        }
      }
    }
    return found;
  };

  it("name commands the CLI has, with options their usage lists", () => {
    const found = lines();
    expect(found.length).toBeGreaterThan(30);
    const problems: string[] = [];
    for (const { page, line } of found) {
      // What follows `--` is the command run inside, with its own options.
      const all = line.split(/\s+/).slice(1);
      const words = all.includes("--") ? all.slice(0, all.indexOf("--")) : all;
      if (words[0] === "--version" || words[0] === "version") continue; // main.ts handles these before any command
      const command = commands
        .filter((c) => c.path.every((w, i) => words[i] === w))
        .sort((a, b) => b.path.length - a.path.length)[0];
      if (!command) {
        problems.push(`${page}: ${line}: no such command`);
        continue;
      }
      for (const flag of words.filter((w) => w.startsWith("--")).map((w) => w.replace(/=.*$/, ""))) {
        if (flag === "--" || flag === "--json" || flag === "--help") continue;
        if (!new RegExp(`${flag}(?![\\w-])`).test(command.usage)) problems.push(`${page}: ${line}: ${flag} is not an option of islet ${command.path.join(" ")}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("the built site", () => {
  /** Ids and hrefs of a page, from its markup. */
  const parse = (text: string) => ({
    ids: new Set([...text.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!)),
    links: [...text.matchAll(/<a\s[^>]*href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&")),
    resources: [...text.matchAll(/<(?:link|script|img|source)\s[^>]*(?:href|src|srcset)="([^"]+)"/g)].map((m) => m[1]!),
  });
  /** The file a site path is served from, as the broker resolves it (static.ts); console routes are the console's. */
  const fileOf = (path: string): string | undefined => {
    const clean = path.replace(/^\//, "");
    const candidates = clean.startsWith("docs") ? [clean, `${clean}.html`, `${clean.replace(/\/$/, "")}/index.html`] : [clean];
    return candidates.find((c) => c && existsSync(join(out, c)) && statSync(join(out, c)).isFile());
  };
  const CONSOLE_ROUTES = new Set(["/", "/environments", "/favicon.svg"]);

  it("has the landing page and every docs page", () => {
    expect(existsSync(join(out, "site", "index.html"))).toBe(true);
    expect(built.pages.length).toBeGreaterThanOrEqual(publishedSources().length);
  });

  it("links only to pages and anchors that exist", () => {
    const broken: string[] = [];
    for (const file of htmlFiles()) {
      const page = parse(readFileSync(join(out, file), "utf8"));
      for (const href of page.links) {
        if (/^(https?:|mailto:)/.test(href)) continue;
        const [path, anchor] = href.split("#") as [string, string | undefined];
        if (!path) {
          if (anchor && !page.ids.has(anchor)) broken.push(`${file}: #${anchor}`);
          continue;
        }
        if (CONSOLE_ROUTES.has(path)) continue;
        const target = fileOf(path);
        if (!target) {
          broken.push(`${file}: ${href}`);
          continue;
        }
        if (anchor && !parse(readFileSync(join(out, target), "utf8")).ids.has(anchor)) broken.push(`${file}: ${href} (no such anchor)`);
      }
    }
    expect(broken).toEqual([]);
  });

  it("shows the committed console screenshots, and refuses to build without them", () => {
    for (const name of CONSOLE_SHOTS) expect(statSync(join(out, "_site", name)).size).toBeGreaterThan(10_000);
    expect(readFileSync(join(out, "site", "index.html"), "utf8")).toContain('src="/_site/console-light.png"');
    const empty = mkdtempSync(join(tmpdir(), "islet-no-shots-"));
    try {
      expect(() => consoleShots(empty)).toThrow("console-light.png and console-dark.png missing from");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("marks the docs search up as a combobox over a listbox, with its messages in a status", () => {
    const page = readFileSync(join(out, "docs", "index.html"), "utf8");
    const input = /<input id="search-input"[^>]*>/.exec(page)?.[0] ?? "";
    for (const attr of ['role="combobox"', 'aria-autocomplete="list"', 'aria-expanded="false"', 'aria-controls="search-results"']) expect(input).toContain(attr);
    expect(page).toContain('<ul class="search-results" id="search-results" role="listbox"');
    expect(page).toContain('role="status" data-search-status');
  });

  it("links to the repository only for files it has", () => {
    const prefix = new RegExp(`^${REPO_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(?:blob|tree)/master/([^#?]+)`);
    const missing: string[] = [];
    let checked = 0;
    for (const file of htmlFiles()) {
      for (const href of parse(readFileSync(join(out, file), "utf8")).links) {
        const path = prefix.exec(href)?.[1];
        if (!path) continue;
        checked++;
        if (!existsSync(join(ROOT, decodeURIComponent(path)))) missing.push(`${file}: ${href}`);
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it("refuses a relative link to a file the repository does not have, rather than send it to GitHub", () => {
    const pages = new Set(["index.md", "providers/aws.md"]);
    expect(() => rewriteHref("providers/azure.md", "index.md", pages)).toThrow("docs/index.md links to docs/providers/azure.md, which is not in the repository");
    expect(() => rewriteHref("../../elsewhere.md", "index.md", pages)).toThrow("outside the repository");
    expect(rewriteHref("providers/aws.md#keys", "index.md", pages)).toBe("/docs/providers/aws#keys");
    // Not published, but in the repository: its page on GitHub, a directory as a tree.
    expect(rewriteHref("design/next.md", "index.md", pages)).toBe(`${REPO_URL}/blob/master/docs/design/next.md`);
    expect(rewriteHref("../examples/", "index.md", pages)).toBe(`${REPO_URL}/tree/master/examples`);
  });

  it("loads nothing from another origin", () => {
    const external: string[] = [];
    for (const file of htmlFiles()) for (const src of parse(readFileSync(join(out, file), "utf8")).resources) if (/^(https?:)?\/\//.test(src)) external.push(`${file}: ${src}`);
    const css = readFileSync(join(out, "_site", "site.css"), "utf8");
    for (const url of css.matchAll(/url\(([^)]+)\)/g)) if (/^["']?(https?:)?\/\//.test(url[1]!)) external.push(`site.css: ${url[1]}`);
    expect(css).not.toContain("@import");
    expect(external).toEqual([]);
  });
});

describe("the graphics", () => {
  const svgsOf = (text: string) => [...text.matchAll(/<svg[\s\S]*?<\/svg>/g)].map((m) => m[0]);

  it("gives every SVG a title, loads nothing into one, and colours it only from the page's tokens", () => {
    const problems: string[] = [];
    let count = 0;
    for (const file of htmlFiles()) {
      for (const svg of svgsOf(readFileSync(join(out, file), "utf8"))) {
        count++;
        const head = svg.slice(0, 80);
        if (!/<title[^>]*>[^<]+<\/title>/.test(svg)) problems.push(`${file}: no title: ${head}`);
        if (/(?:href|src)="(?!#)/.test(svg) || /url\((?!#)/.test(svg)) problems.push(`${file}: an outside reference: ${head}`);
        if (/#[0-9a-f]{3,8}\b(?![\w-])/i.test(svg.replace(/href="#[^"]*"|url\(#[^)]*\)/g, ""))) problems.push(`${file}: a colour of its own: ${head}`);
      }
    }
    expect(count).toBeGreaterThan(40);
    expect(problems).toEqual([]);
    // Each diagram says in words what it shows.
    const landing = readFileSync(join(out, "site", "index.html"), "utf8");
    for (const id of ["move-diagram", "keep-diagram", "pause-diagram"]) expect(landing).toContain(`<desc id="${id}-w-desc">`);
    expect(readFileSync(join(out, "docs", "concepts.html"), "utf8")).toContain('<desc id="architecture-diagram-w-desc">');
  });

  it("draws the move as the command does it: what it keeps, carries and leaves behind", () => {
    const usage = moveCommandEntry.usage.replace(/\s+/g, " ");
    for (const kept of ["envId", "name", "shares", "exposed ports", "networks"]) expect(usage).toContain(kept);
    expect(usage).toContain("light snapshot (the repository's files, uncommitted work included, and agent history)");
    expect(usage).toContain("deletes it from the source once the target is ready. If the target fails, it stays where it was");
    expect(usage).toContain("Running programs and anything outside the workspace and the declared state paths are not carried");
    expect(MOVE.kept.join(" ")).toMatch(/envId.*name.*shares, exposed ports.*networks/);
  });

  it("draws each provider's pause levels from what the provider declares", async () => {
    const rows = await providerRows();
    const hetzner = rows.find((r) => r.name === "hetzner")!;
    // Hetzner bills a powered-off server; parking it leaves only the volume.
    expect(billed(hetzner.pauses.find((p) => p.level === "stop")!)).toEqual(["compute", "disk"]);
    expect(billed(hetzner.pauses.find((p) => p.level === "park")!)).toEqual(["disk"]);
    expect(billed(rows.find((r) => r.name === "docker")!.pauses[0]!)).toEqual([]);
    const svg = pauseDiagram(rows);
    for (const r of rows.filter((r) => r.name !== "ssh")) for (const p of r.pauses) expect(svg).toContain(`>${p.label}`);
  });

  it("has a card rendered from each page's current title (bun apps/site/scripts/og.ts), linked from the page", () => {
    const all = cards(built.pages);
    expect(all.length).toBe(built.pages.length); // the landing page's, and every docs page's but the 404
    expect(checkCards(all)).toEqual({ missing: [], stale: [] });
    for (const card of all) expect(statSync(join(out, "_site", "og", cardName(card.url))).size).toBeGreaterThan(5_000);
    expect(readFileSync(join(out, "site", "index.html"), "utf8")).toContain('<meta property="og:image" content="/_site/og/landing.png">');
    expect(readFileSync(join(out, "docs", "providers", "aws.html"), "utf8")).toContain('<meta property="og:image" content="/_site/og/docs-providers-aws.png">');
    // A changed title makes its card stale.
    expect(checkCards([{ ...all[1]!, title: `${all[1]!.title} (renamed)` }]).stale).toEqual([cardName(all[1]!.url)]);
  });

  it("links the favicon set from every page", () => {
    for (const file of htmlFiles()) {
      const page = readFileSync(join(out, file), "utf8");
      for (const href of ["/favicon.ico", "/favicon.svg", "/apple-touch-icon.png"]) expect(page).toContain(`href="${href}"`);
    }
  });
});

describe("the copy", () => {
  /**
   * The anti-slop rules' word list (scratchpad anti-slop.md, "Writing tells to avoid"), plus "modern", "core" and em
   * dashes. A stem ends in `\w*`, so its other forms count too: "seamless" catches "seamlessly", "leverag" catches
   * "leveraging" and "leveraged".
   */
  const BANNED = [
    "supercharg\\w*", "unlock\\w*", "seamless\\w*", "revolutioni[sz]\\w*", "next-gen", "empower\\w*", "effortless\\w*", "elevat\\w*", "streamlin\\w*", "at scale",
    "blazing(?:ly)? fast", "game-changer\\w*", "fast-paced world", "delv\\w*", "tapestr\\w*", "landscape\\w*", "leverag\\w*", "robust\\w*", "harness\\w*", "realms?",
    "journey\\w*", "testament\\w*", "navigat\\w* the complexities", "ever-evolving", "cutting-edge", "holistic\\w*", "synerg\\w*", "pivotal\\w*", "crucial\\w*",
    "vibrant\\w*", "simply", "just", "easily", "it's worth noting", "in order to", "whether you're", "powerful\\w*", "stands as", "serves as", "modern\\w*", "core",
  ];
  const pattern = new RegExp(`\\b(?:${BANNED.join("|")})\\b|—`, "gi");
  /**
   * Uses the rules allow, one per line: `<file>: <word as found>  # why it is not filler`, for a name, a quote or a
   * technical term. An entry without a reason is refused.
   */
  const allowLines = readFileSync(join(import.meta.dirname, "..", "slop-allow.txt"), "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"));
  const allowed = allowLines.map((l) => l.split(" # ")[0]!.trim());

  const prose = (markdown: string) =>
    markdown
      .replace(/^```[\s\S]*?^```/gm, "")
      .replace(/`[^`\n]*`/g, "")
      .replace(/<!--[\s\S]*?-->/g, "");

  /** The banned words in `text`, as `<file>: <word> (<line>)`, less the allowed ones. */
  const slop = (file: string, text: string): string[] => {
    const hits: string[] = [];
    for (const line of text.split("\n")) {
      for (const m of line.matchAll(pattern)) {
        const entry = `${file}: ${m[0].toLowerCase()}`;
        if (!allowed.includes(entry)) hits.push(`${entry} (${line.trim().slice(0, 100)})`);
      }
    }
    return hits;
  };

  const landingText = () =>
    readFileSync(join(out, "site", "index.html"), "utf8")
      .replace(/<pre[\s\S]*?<\/pre>/g, "")
      .replace(/<code>[\s\S]*?<\/code>/g, "")
      .replace(/<[^>]+>/g, " ");

  it("keeps the banned words out of the docs and the landing page", () => {
    const hits: string[] = [];
    for (const page of publishedSources()) if (page !== "reference/cli.md") hits.push(...slop(`docs/${page}`, prose(readFileSync(join(DOCS_DIR, page), "utf8"))));
    hits.push(...slop("landing", landingText()));
    expect(hits).toEqual([]);
  });

  it("gives every allowed use a reason", () => {
    expect(allowLines.filter((l) => !/ # \S/.test(l))).toEqual([]);
  });

  it("catches a banned word in any of its forms, in the landing copy and in a page", () => {
    // Mutations of the real copy: each must be caught.
    const landing = landingText();
    expect(slop("landing", `${landing}\nIt moves seamlessly between clouds.`)).toEqual(["landing: seamlessly (It moves seamlessly between clouds.)"]);
    expect(slop("landing", `${landing}\nLeveraging your own accounts.`)).toEqual(["landing: leveraging (Leveraging your own accounts.)"]);
    const page = prose(readFileSync(join(DOCS_DIR, "concepts.md"), "utf8"));
    expect(slop("docs/concepts.md", `${page}\nA modern way to work, at the core of your team.`)).toEqual([
      "docs/concepts.md: modern (A modern way to work, at the core of your team.)",
      "docs/concepts.md: core (A modern way to work, at the core of your team.)",
    ]);
    // Not inside another word.
    expect(slop("landing", "corepack, scored, unjust")).toEqual([]);
  });

  it("keeps the hero short: a headline of at most 8 words over a subhead of about 25", () => {
    expect(HEADLINE.split(/\s+/).length).toBeLessThanOrEqual(8);
    expect(SUBHEAD.split(/\s+/).length).toBeLessThanOrEqual(30);
    expect(KEEP).toHaveLength(4);
  });
});
