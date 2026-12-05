import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BILLING_DEFAULTS } from "../../broker/src/config.ts";
import { VERSION } from "../../cli/src/commands/index.ts";
import { moneyIn } from "../../web/app/lib/format.ts";
import { readDemo, type Demo, type DemoCommand, type DemoId } from "./demo.ts";
import { html, raw, type Raw } from "./html.ts";
import { ASSETS, shell, topbar, LOCKUP } from "./layout.ts";
import { keepDiagram, moveDiagram, pauseDiagram } from "./diagrams.ts";
import { providerRows } from "./providers.ts";
import { month, priceTable, rateKey, SIZES, type PriceTable } from "./prices.ts";
import { BRAND, CLI, FIRST_RUN_COMMAND, INSTALL_COMMAND, INSTALL_NEEDS, LOCAL_CLI, REPO_URL } from "./site-config.ts";

/**
 * The landing page at `/` in cloud mode (next.md section 15). Every claim on it is read from the code or the docs
 * it links to: each terminal from fixtures/demo.json (recorded from the CLI, demo.ts; only the playback timing is
 * the page's own), the calculator from the bundled price sheets, Islet's prices from the broker's billing defaults,
 * and the console screenshot from the console (scripts/console-shot.ts). The install command is site-config.ts's.
 */

const ASSET_DIR = join(import.meta.dirname, "..", "assets");

export const EYEBROW = "Open source · MIT · pre-alpha";
export const HEADLINE = "Dev environments you can move between clouds";
export const SUBHEAD =
  `Run them on your own machines, Kubernetes, AWS or Hetzner, and move one to another with a command. Your cloud bills you directly; ${BRAND} adds nothing to it.`;

/** A recorded command, cut to the lines a demo shows: those `keep` matches, or all but those `drop` matches. */
export interface Cut {
  demo: DemoId;
  command: string;
  keep?: RegExp;
  drop?: RegExp;
}

/** Lines that say what is happening or what to run next: the hero leaves them out to stay short. */
const CHATTER = /^(next: |creating |forking |pausing |resuming |estimate: |would move |  )/;

/** What each terminal on the page shows, in order. */
export const CUTS: Record<"hero" | "carried" | "pause" | "fork", Cut[]> = {
  hero: [
    { demo: "hero", command: "islet new", drop: CHATTER },
    { demo: "hero", command: "islet move", drop: CHATTER },
    { demo: "status", command: "islet status", keep: /^(envId|provider|cost) / },
  ],
  carried: [
    { demo: "carried", command: "islet run api -- sh" },
    { demo: "carried", command: "islet move", drop: CHATTER },
    { demo: "carried", command: "islet run api -- ls" },
  ],
  pause: [
    { demo: "pause", command: "islet pause", drop: /^(next: |pausing )/ },
    { demo: "pause", command: "islet cost" },
  ],
  fork: [
    { demo: "fork", command: "islet fork", drop: /^(next: |forking )/ },
    { demo: "fork", command: "islet port preview" },
  ],
};

export interface TermCommand {
  command: string;
  output: string[];
}

/** The commands a terminal shows and their output lines, cut as `cuts` says, from the recording. */
export function transcript(demo: Demo, cuts: Cut[]): TermCommand[] {
  return cuts.map((cut) => {
    const recorded: DemoCommand | undefined = demo.demos[cut.demo]?.find((c) => c.command.startsWith(cut.command));
    if (!recorded) throw new Error(`the demo recording has no "${cut.command}" in ${cut.demo} (fixtures/demo.json)`);
    const lines = recorded.output.replace(/\n$/, "").split("\n").filter((l) => l !== "");
    const output = lines.filter((l) => (cut.keep ? cut.keep.test(l) : true) && (cut.drop ? !cut.drop.test(l) : true));
    return { command: recorded.command, output };
  });
}

const COST_LINE = /^(estimate|cost): |^cost  |^so far |\$\d/;

/**
 * A terminal frame. The whole transcript is in the markup, so it reads without script and under reduced motion;
 * the script plays it once when it scrolls into view (`data-play`), typing each command and showing its output.
 */
function terminal(lines: TermCommand[], options: { label: string; title: string; caption?: string; hero?: boolean }): Raw {
  const out = (text: string): Raw => html`<span class="t-line ${COST_LINE.test(text) ? "t-cost" : "t-out"}">${text}</span>`;
  return html`<figure class="frame term${options.hero ? " term-hero" : ""}" data-play>
<div class="frame-bar"><span class="frame-title">${options.title}</span><button class="frame-replay" type="button" hidden data-replay>Replay</button></div>
<pre tabindex="0" aria-label="${options.label}">${lines.map(
    (c) => html`<span class="t-line t-cmd"><span class="t-prompt" aria-hidden="true">$ </span><span class="t-typed">${c.command}</span></span>${c.output.map(out)}`,
  )}</pre>
${options.caption ? html`<figcaption>${options.caption}</figcaption>` : ""}
</figure>`;
}

/** A frame around text that is not a recording: a file, or commands to type. Says which it is. */
function codeFrame(title: string, code: string, label: string): Raw {
  return html`<figure class="frame code-frame">
<div class="frame-bar"><span class="frame-title">${title}</span></div>
<pre tabindex="0" aria-label="${label}">${code}</pre>
</figure>`;
}

function installLine(): Raw {
  return html`<div class="install-line" data-copy="${INSTALL_COMMAND}"><code><span class="t-prompt" aria-hidden="true">$ </span>${INSTALL_COMMAND}</code></div>`;
}

const DEFAULTS = { size: "2x4", arch: "amd64", diskGb: 20, hoursPerDay: 8, daysPerMonth: 22, aws: "eu-central-1", hetzner: "fsn1", spot: false };

function calculatorRows(table: PriceTable): Raw {
  const { money, hourly } = moneyIn(undefined);
  const [cpus, memoryGb] = DEFAULTS.size.split("x").map(Number) as [number, number];
  const input = { hoursPerDay: DEFAULTS.hoursPerDay, daysPerMonth: DEFAULTS.daysPerMonth, diskGb: DEFAULTS.diskGb };
  const row = (cloud: "aws" | "hetzner", label: string, region: string) => {
    const rate = table.rates[cloud]?.[region]?.[rateKey(cpus, memoryGb, DEFAULTS.arch, cloud === "aws" && DEFAULTS.spot)];
    if (!rate) return html`<tr data-row="${cloud}"><th scope="row">${label}</th><td colspan="4">No size that fits there</td></tr>`;
    const m = month(rate, input);
    return html`<tr data-row="${cloud}"><th scope="row">${label} <span class="muted">${region}, ${rate.sku}</span></th><td>${hourly(rate.computeHourly, rate.currency)}</td><td>${money(m.compute, rate.currency)}</td><td>${money(m.disk, rate.currency)}</td><td><strong>${money(m.total, rate.currency)}</strong></td></tr>`;
  };
  return html`${row("aws", "AWS", DEFAULTS.aws)}${row("hetzner", "Hetzner Cloud", DEFAULTS.hetzner)}`;
}

/** A number input with its range, and the message the page shows (and names to screen readers) when a value is outside it. */
function numberField(name: string, label: string, min: number, max: number, step: number, value: number): Raw {
  return html`<label class="field"><span>${label}</span><input name="${name}" type="number" min="${min}" max="${max}" step="${step}" value="${value}" inputmode="${step % 1 ? "decimal" : "numeric"}" aria-describedby="calc-${name}-error"><span class="field-error" id="calc-${name}-error" hidden>Enter ${min} to ${max}</span></label>`;
}

function calculator(table: PriceTable): Raw {
  const regions = (cloud: string) => Object.keys(table.rates[cloud] ?? {});
  const option = (value: string, label: string, selected: boolean) => html`<option value="${value}"${selected ? raw(" selected") : ""}>${label}</option>`;
  return html`<form class="calc" data-calc aria-labelledby="cost-title">
<div class="calc-inputs">
<label class="field"><span>Size</span><select name="size">${SIZES.map((s) => option(`${s.cpus}x${s.memoryGb}`, `${s.cpus} CPUs, ${s.memoryGb} GB`, `${s.cpus}x${s.memoryGb}` === DEFAULTS.size))}</select></label>
${numberField("hours", "Hours a day", 0, 24, 0.5, DEFAULTS.hoursPerDay)}
${numberField("days", "Days a month", 0, 31, 1, DEFAULTS.daysPerMonth)}
${numberField("disk", "Disk (GB)", 1, 16384, 1, DEFAULTS.diskGb)}
</div>
<details class="calc-more">
<summary>Region, architecture, spot and currency</summary>
<div class="calc-inputs">
<label class="field"><span>AWS region</span><select name="aws">${regions("aws").map((r) => option(r, r, r === DEFAULTS.aws))}</select></label>
<label class="field"><span>Hetzner location</span><select name="hetzner">${regions("hetzner").map((r) => option(r, r, r === DEFAULTS.hetzner))}</select></label>
<label class="field"><span>Architecture</span><select name="arch">${option("amd64", "amd64", true)}${option("arm64", "arm64", false)}</select></label>
<label class="field field-check"><input name="spot" type="checkbox"><span>AWS spot</span></label>
<label class="field" data-currency hidden><span>Show in</span><select name="currency"><option value="">As priced</option></select></label>
</div>
</details>
<div class="table-wrap">
<table class="grid calc-out">
<thead><tr><th scope="col">Where</th><th scope="col">Compute per hour</th><th scope="col">Compute</th><th scope="col">Disk</th><th scope="col">Month</th></tr></thead>
<tbody aria-live="polite">${calculatorRows(table)}</tbody>
</table>
</div>
<p class="note"><span data-calc-hours>${DEFAULTS.hoursPerDay * DEFAULTS.daysPerMonth} running hours</span>, disk all month. ${table.label[0]!.toUpperCase()}${table.label.slice(1)}, before tax. <span data-rates-note></span></p>
</form>`;
}

/** Islet's own price, in one sentence, from the broker's billing defaults; the full table is the docs' Plans. */
export function priceLine(): string {
  const team = BILLING_DEFAULTS.plans.team;
  const usd = (amount: string) => `$${Number(amount).toFixed(0)}`;
  return `${BRAND}'s hosted service is a free beta. After it, one person stays free and a team pays ${usd(team.monthly)} a seat a month (${usd(team.yearlyPerMonth)} billed yearly). Self-hosting is free.`;
}

/** The trust block: what stays yours, each row with the page that shows it. */
export const KEEP: { term: string; text: string; href: string; link: string }[] = [
  {
    term: "Your machines and accounts",
    text: "Environments run on your Docker or SSH hosts, a Kubernetes namespace, your AWS account or your Hetzner project.",
    href: "/docs/providers/",
    link: "Providers",
  },
  { term: "Your cloud bill", text: `AWS or Hetzner bills you for compute. ${BRAND} adds nothing to it and charges only for team features.`, href: "/docs/pricing#plans", link: "Plans" },
  { term: "Your snapshots", text: `Snapshots can go to an S3-compatible bucket you add, instead of ${BRAND}'s storage.`, href: "/docs/concepts#snapshots", link: "Snapshots" },
  { term: "The code", text: "MIT licensed. A self-hosted server is free and has every feature, with no license key.", href: "/docs/pricing#plans", link: "Self-hosting" },
];

function keep(): Raw {
  return html`<section class="keep" aria-labelledby="keep-title">
<h2 id="keep-title">What you keep</h2>
<dl>${KEEP.map((k) => html`<div><dt>${k.term}</dt><dd>${k.text} <a href="${k.href}">${k.link}</a></dd></div>`)}</dl>
${raw(keepDiagram())}
</section>`;
}

/** Right after the hero: what a move does, drawn from the command's own semantics. */
function moves(): Raw {
  return html`<section class="flow" id="how-a-move-works" aria-labelledby="flow-title">
<h2 id="flow-title">One environment, wherever you run it</h2>
<p>An environment is its identity, its files and its history, not the machine under it. A move takes the files and history in a snapshot, keeps the identity in the broker, and builds a new machine on the other side.</p>
${raw(moveDiagram())}
</section>`;
}

/** A problem, the sentence that answers it, and one demo; sections alternate sides on wide screens. */
function problem(id: string, title: string, text: Raw, demo: Raw, after?: Raw): Raw {
  return html`<section class="problem" id="${id}" aria-labelledby="${id}-title">
<div class="problem-text">
<h2 id="${id}-title">${title}</h2>
<p>${text}</p>
</div>
<div class="problem-demo">${demo}</div>
${after ?? ""}
</section>`;
}

export const DEVCONTAINER = `{
  "image": "mcr.microsoft.com/devcontainers/typescript-node:22",
  "forwardPorts": [3000],
  "postCreateCommand": "npm ci",
  "customizations": {
    "islet": { "agents": ["claude-code"] }
  }
}`;

/** The console screenshots, committed in assets/; the build fails without them. */
export const CONSOLE_SHOTS = ["console-light.png", "console-dark.png"];

/** The screenshots' bytes by name; throws, saying how to make them, when one is missing from `dir`. */
export function consoleShots(dir = ASSET_DIR): Record<string, Uint8Array> {
  const missing = CONSOLE_SHOTS.filter((name) => !existsSync(join(dir, name)));
  if (missing.length) throw new Error(`${missing.join(" and ")} missing from ${dir}: run bun apps/site/scripts/console-shot.ts (it says what it needs) and commit them`);
  return Object.fromEntries(CONSOLE_SHOTS.map((name) => [name, readFileSync(join(dir, name))]));
}

function screenshot(): Raw {
  return problem(
    "console",
    "See every environment in one place",
    html`The console shows the same environments as the CLI, with their state, template, provider and last activity, at the same address as the API. Its Costs page has the month by environment and provider.`,
    html`<figure class="frame browser">
<div class="frame-bar"><span class="frame-url">islet.example.com/environments</span></div>
<picture>
<source srcset="${ASSETS}/console-dark.png" media="(prefers-color-scheme: dark)">
<img src="${ASSETS}/console-light.png" width="1280" height="800" alt="The ${BRAND} console's Environments page, with demo data: environments with their state, template, provider and when each was last active." loading="lazy" decoding="async">
</picture>
</figure>`,
  );
}

const FAQ: { q: string; a: Raw }[] = [
  {
    q: `What happens if ${BRAND} the company goes away?`,
    a: html`The code is MIT licensed, and a self-hosted server has every feature with no license key. Environments on your own providers run in your own accounts and machines. There is no export from the hosted service to a self-hosted server yet: you would add your providers there and publish your templates again.`,
  },
  {
    q: `Does ${BRAND} see my code or my cloud keys?`,
    a: html`The broker keeps snapshots of each workspace, on its own storage or in a bucket you add. The cloud keys and cluster logins it stores are encrypted with AES-256-GCM, and on AWS it can assume a role in your account with no stored key at all. <a href="/docs/providers/aws">AWS setup</a>`,
  },
  {
    q: "What does pre-alpha mean here?",
    a: html`This is version ${VERSION}. Commands, configuration and the API can still change from one version to the next. <a href="/docs/operations/upgrades">Upgrades</a>`,
  },
  {
    q: "Which clouds come next?",
    a: html`Today ${BRAND} runs environments on Docker, SSH hosts, Kubernetes, AWS and Hetzner Cloud. A provider is a program that speaks ${BRAND}'s open provider protocol, so you can write one for another platform. <a href="/docs/providers/">Providers</a>`,
  },
];

export async function buildLanding(): Promise<{ html: string; files: Record<string, Uint8Array | string> }> {
  const demo = readDemo();
  const table = await priceTable();
  const rows = await providerRows();
  const files: Record<string, Uint8Array | string> = { "_site/prices.json": JSON.stringify(table) };
  for (const [name, bytes] of Object.entries(consoleShots())) files[`_site/${name}`] = bytes;

  const body = html`${topbar("landing")}
<main id="main">
<section class="hero" aria-labelledby="hero-title">
<p class="eyebrow">${EYEBROW}</p>
<h1 id="hero-title">${HEADLINE}</h1>
<p class="hero-sub">${SUBHEAD}</p>
${installLine()}
<p class="hero-links"><a href="${REPO_URL}">Source on GitHub</a><a href="/docs/getting-started">Docs</a><span class="muted">Needs ${INSTALL_NEEDS}.</span></p>
${terminal(transcript(demo, CUTS.hero), {
  hero: true,
  title: "~/api",
  label: "Terminal recording: islet new on AWS, islet move to Hetzner, islet status",
  caption: `Recorded from the ${CLI} CLI with two test providers priced from the bundled AWS and Hetzner sheets; some lines left out. Its hourly figures are compute and disk together.`,
})}
</section>

${moves()}

${keep()}

<div class="problems">
${problem(
  "move",
  "Change clouds without rebuilding anything",
  html`<code>islet move</code> starts the environment on the other provider under the same envId, name, shares and ports. The repository's files, uncommitted work and agent history come along; programs start fresh, and the template's commands rebuild packages. <a href="/docs/concepts#forks-and-moves">Forks and moves</a>`,
  terminal(transcript(demo, CUTS.carried), { title: "~/api", label: "Terminal recording: a file written on AWS is there after the move to Hetzner" }),
)}
${problem(
  "pause",
  "Stop paying for machines nobody is using",
  html`A paused environment keeps its disk and bills only for storage. Idle ones pause on their own, and the ledger shows what each state cost. <a href="/docs/pricing#cost-estimates">Cost estimates</a>`,
  terminal(transcript(demo, CUTS.pause), { title: "~/api", label: "Terminal recording: islet pause, then islet cost with the ledger" }),
  html`<div class="flow-pause">
<h3 id="pause-title">What each pause level still bills</h3>
<p>Each provider declares its pause levels and what each keeps billing; this is drawn from those declarations. <a href="/docs/concepts#pause-levels">Pause levels</a></p>
${raw(pauseDiagram(rows))}
</div>`,
)}
${problem(
  "fork",
  "Try the risky change on a copy",
  html`<code>islet fork</code> copies an environment: the whole disk where the provider can clone volumes, the files and history elsewhere. <code>islet port preview</code> gives the copy a URL to share. <a href="/docs/concepts#ports-and-previews">Ports and previews</a>`,
  terminal(transcript(demo, CUTS.fork), { title: "~/api", label: "Terminal recording: islet fork, then a port preview of the copy" }),
)}
${problem(
  "editor",
  "Bring your devcontainer.json and your editor",
  html`${BRAND} reads the repository's <code>.devcontainer/devcontainer.json</code>, with its own settings under <code>customizations.islet</code>. <code>islet ssh setup</code> adds the environment to <code>~/.ssh/config</code> for VS Code and Cursor. <a href="/docs/concepts#specs-and-templates">Specs and templates</a>`,
  codeFrame(".devcontainer/devcontainer.json", DEVCONTAINER, `An example devcontainer.json with ${BRAND} settings`),
)}
${screenshot()}
${problem(
  "self-host",
  "Run all of it yourself, even offline",
  html`One binary holds the broker, the gateway, the console and these docs. A self-hosted server runs with no connection outside your network, and <code>islet airgap</code> carries a release across an air gap, every artifact checked by digest. <a href="/docs/air-gap">Air-gapped installs</a>`,
  codeFrame("Commands", "$ islet server start --local\n$ islet airgap mirror islet-release.yaml --out islet.tar", "Two commands: start a local server, and mirror a release for an air gap"),
)}
</div>

<section class="section" id="cost" aria-labelledby="cost-title">
<h2 id="cost-title">What it would cost on your cloud</h2>
${calculator(table)}
<p class="price-line">${priceLine()} <a href="/docs/pricing#plans">All plans</a></p>
</section>

<section class="section faq" id="faq" aria-labelledby="faq-title">
<h2 id="faq-title">Questions</h2>
${FAQ.map((f) => html`<details><summary>${f.q}</summary><p>${f.a}</p></details>`)}
</section>
</main>

<section class="cta" aria-labelledby="cta-title">
<div class="cta-inner">
<h2 id="cta-title">Start on your own machine</h2>
${installLine()}
<p>Needs ${INSTALL_NEEDS}. Then, in the checkout, run <code>${FIRST_RUN_COMMAND}</code>, and in a second terminal <code>${LOCAL_CLI} new my-app</code>. <a href="/docs/getting-started#install-the-cli">Put it on your PATH</a> to type <code>${CLI}</code> instead.</p>
</div>
</section>
<footer class="footer">
<div class="footer-inner">
<p class="brand">${LOCKUP}</p>
<p class="muted">Version ${VERSION}, protocol <code>islet/1</code>, MIT license.</p>
<nav aria-label="Footer"><a href="/docs/">Docs</a><a href="/docs/pricing#plans">Pricing</a><a href="/docs/api/">API</a><a href="${REPO_URL}">Source</a><a href="/environments">Sign in</a></nav>
</div>
</footer>`;
  return {
    html: shell({ kind: "landing", card: "/_site/og/landing.png", title: `${BRAND}: dev environments you can move between clouds`, description: `${HEADLINE}. ${SUBHEAD}`, body }),
    files,
  };
}
