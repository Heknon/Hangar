import { BRAND } from "./site-config.ts";
import type { ProviderRow } from "./providers.ts";
import { arrowMarker, figure, line, lines, path, rect, responsive, step, text, textWidth } from "./svg.ts";

/**
 * The site's diagrams. Each one says one thing, true to the code it names:
 *
 * - move: what `islet move` does (apps/cli/src/commands/networks.ts's usage, docs/concepts.md "Forks and moves"):
 *   a light snapshot carries the files, the broker keeps the identity, the target rebuilds the machine.
 * - keep: where each part lives: compute and disks in your account, snapshots in your bucket, the control plane
 *   wherever you run it (docs/architecture.md "Snapshots and resume", the landing page's What you keep).
 * - pause: what each provider bills in each state, drawn from the providers' own pause levels (`capabilities.pause`).
 * - architecture: the broker, the gateway, a provider and the bundle in the environment (docs/architecture.md's
 *   first figure and its "Connect, the gateway and tokens").
 */

const S = 18;

/** What `islet move` keeps, carries and rebuilds; the site test checks these against the command's usage. */
export const MOVE = {
  kept: ["envId env-7f3k2q", "name api", "shares, exposed ports", "networks"],
  carried: ["repository files", "uncommitted work", "agent history", "declared state paths"],
  rebuilt: ["the server and its disk", "packages: template commands", "running programs, from fresh"],
  steps: ["take a light snapshot on aws", "start api on hetzner from it", "wait until it is ready there", "delete api from aws"],
  failed: "if 2 or 3 fails, api stays on aws as it was",
} as const;

const PROVIDERS: [string, string][] = [
  ["docker", "your machine"],
  ["kubernetes", "your cluster"],
  ["aws", "your account"],
  ["hetzner", "your project"],
];

function envCard(x: number, y: number, cls: string): string {
  return rect(x, y, 140, 48, `dg-env ${cls}`) + text(x + 12, y + 20, "api", { class: "dg-strong" }) + text(x + 12, y + 38, "env-7f3k2q", { class: "dg-muted" });
}

function listBlock(x: number, y: number, heading: string, items: readonly string[]): string {
  return text(x, y, heading, { class: "dg-strong" }) + items.map((item, i) => text(x + 14, y + 24 + i * S, item) + `<circle cx="${x + 4}" cy="${y + 20 + i * S}" r="2" class="dg-dot"/>`).join("");
}

/** The motion: a token that travels the path once when the page starts it (site's script; never under reduced motion). */
function token(pathId: string): string {
  return `<circle r="5" class="dg-token" opacity="0"><animateMotion dur="2.4s" begin="indefinite" fill="remove" calcMode="spline" keyTimes="0;1" keySplines="0.45 0 0.55 1"><mpath href="#${pathId}"/></animateMotion><animate attributeName="opacity" dur="2.4s" begin="indefinite" values="0;1;1;0" keyTimes="0;0.08;0.92;1" fill="remove"/></circle>`;
}

export function moveDiagram(): string {
  const id = "move-diagram";
  const wideRoute = "M600 172C600 128 650 100 700 84L820 84C832 118 840 140 840 172";
  const wide = {
    title: `${BRAND} moves an environment from AWS to Hetzner`,
    desc: `Four providers stand on a waterline: docker on your machine, kubernetes, aws and hetzner. The environment api, envId env-7f3k2q, is on aws. ${BRAND} takes a light snapshot of it into the snapshot store, starts it on hetzner from that snapshot with the same envId, waits until it is ready, then deletes it from aws; if the start fails it stays on aws. The broker keeps its envId, name, shares, exposed ports and networks. The snapshot carries the repository files, uncommitted work, agent history and declared state paths. Hetzner rebuilds the server and disk, runs the template's commands for packages, and starts programs fresh.`,
    width: 960,
    height: 444,
    body: [
      arrowMarker(`${id}-w-head`),
      text(0, 20, "$ islet move api --provider hetzner", { class: "dg-strong" }),
      ...MOVE.steps.map((s, i) => step(8, 52 + i * 26 - 4, i + 1) + text(26, 52 + i * 26, s)),
      text(0, 160, MOVE.failed, { class: "dg-muted" }),
      rect(640, 24, 240, 56, "dg-box"),
      text(656, 46, "snapshot store", { class: "dg-strong" }),
      text(656, 66, `${BRAND}'s storage or your bucket`, { class: "dg-muted" }),
      ...PROVIDERS.map(([name, where], i) => rect(20 + i * 240, 244, 200, 56, "dg-land", 4) + text(36 + i * 240, 266, name, { class: "dg-strong" }) + text(36 + i * 240, 286, where, { class: "dg-muted" })),
      line(0, 300.5, 960, 300.5, "dg-sea"),
      envCard(530, 176, "dg-env-before"),
      envCard(770, 176, "dg-env-after"),
      path(wideRoute, "dg-route", { id: `${id}-w-route`, "marker-end": `url(#${id}-w-head)` }),
      step(642, 120, 1),
      step(846, 124, 2),
      token(`${id}-w-route`),
      listBlock(0, 340, "kept: the broker's record", MOVE.kept),
      listBlock(330, 340, "carried: a light snapshot", MOVE.carried),
      listBlock(660, 340, "rebuilt on hetzner", MOVE.rebuilt),
    ].join(""),
    className: "dg-move",
  };
  const n = "M274 140V284";
  const box = (y: number, name: string, where: string, cls: string) =>
    rect(0, y, 360, 60, "dg-land", 4) + text(12, y + 24, name, { class: "dg-strong" }) + text(12, y + 44, where, { class: "dg-muted" }) + envCard(204, y + 6, cls) + line(0, y + 60.5, 360, y + 60.5, "dg-sea");
  const narrow = {
    title: wide.title,
    desc: wide.desc,
    width: 360,
    height: 812,
    body: [
      arrowMarker(`${id}-n-head`),
      text(0, 18, "$ islet move api", { class: "dg-strong" }),
      text(0, 36, "    --provider hetzner", { class: "dg-strong" }),
      text(0, 64, "on docker, kubernetes, aws, hetzner", { class: "dg-muted" }),
      box(80, "aws", "your account", "dg-env-before"),
      box(288, "hetzner", "your project", "dg-env-after"),
      path(n, "dg-route", { id: `${id}-n-route`, "marker-end": `url(#${id}-n-head)` }),
      rect(176, 186, 184, 52, "dg-box"),
      text(188, 206, "snapshot store", { class: "dg-strong" }),
      text(188, 226, "storage or bucket", { class: "dg-muted" }),
      step(292, 166, 1),
      step(292, 262, 2),
      token(`${id}-n-route`),
      ...MOVE.steps.map((s, i) => step(8, 384 + i * 24 - 4, i + 1) + text(26, 384 + i * 24, s)),
      text(0, 488, MOVE.failed, { class: "dg-muted" }),
      listBlock(0, 530, "kept: the broker's record", MOVE.kept),
      listBlock(0, 634, "carried: a light snapshot", MOVE.carried),
      listBlock(0, 738, "rebuilt on hetzner", MOVE.rebuilt),
    ].join(""),
    className: "dg-move",
  };
  return responsive(id, wide, narrow, `islet move: the snapshot carries the files, the broker keeps the identity, the target rebuilds the machine. Programs start again; nothing runs in two places.`, "diagram-move");
}

/** Where each part lives, for the landing page's What you keep. */
export function keepDiagram(): string {
  const id = "keep-diagram";
  const cloud = (x: number, y: number, w: number) => {
    const half = (w - 48) / 2;
    return (
      rect(x, y, w, 168, "dg-box") +
      text(x + 16, y + 24, "your cloud account or hosts", { class: "dg-strong" }) +
      text(x + 16, y + 44, "aws, hetzner, a cluster, your machines", { class: "dg-muted" }) +
      rect(x + 16, y + 60, half, 92, "dg-land", 4) +
      lines(x + 28, y + 84, ["compute", "instances, pods,", "containers"]) +
      rect(x + 32 + half, y + 60, half, 92, "dg-land", 4) +
      lines(x + 44 + half, y + 84, ["disks", "volumes, claims"])
    );
  };
  const islet = (x: number, y: number, w: number) =>
    rect(x, y, w, 168, "dg-box dg-accent-box") +
    text(x + 16, y + 24, `${BRAND}: broker and gateway`, { class: "dg-strong" }) +
    text(x + 16, y + 44, "self-hosted (free) or hosted", { class: "dg-muted" }) +
    lines(x + 16, y + 76, ["accounts, templates, policy,", "the cost ledger, your cloud", "keys encrypted with AES-256-GCM"]);
  const bucket = (x: number, y: number, w: number) =>
    rect(x, y, w, 76, "dg-box") + text(x + 16, y + 28, "your bucket (S3-compatible)", { class: "dg-strong" }) + text(x + 16, y + 50, `snapshots; without one, ${BRAND}'s storage`, { class: "dg-muted" });
  const you = (x: number, y: number, w: number) =>
    rect(x, y, w, 76, "dg-box") + text(x + 16, y + 28, "you", { class: "dg-strong" }) + text(x + 16, y + 50, "islet CLI, console, API, SDKs", { class: "dg-muted" });
  const label = (x: number, y: number, value: string, anchor = "middle") => text(x, y, value, { class: "dg-label", "text-anchor": anchor });
  const desc = `Your cloud account or hosts hold the compute and the disks, and your provider bills you for them. ${BRAND}'s broker and gateway, self-hosted or hosted, keep accounts, templates, policy, the cost ledger and your encrypted cloud keys; they create, pause and move environments in your account. Snapshots go to your own S3-compatible bucket when you add one. You reach ${BRAND} with the CLI, the console, the API and the SDKs.`;
  const wide = {
    title: "Where each part of an environment lives",
    desc,
    width: 960,
    height: 336,
    body: [
      arrowMarker(`${id}-w-head`),
      cloud(0, 8, 420),
      bucket(0, 248, 420),
      islet(560, 8, 400),
      you(560, 248, 400),
      path("M556 70H424", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(490, 60, "creates,"),
      label(490, 92, "pauses, moves"),
      path("M556 150C500 150 500 286 424 286", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(488, 232, "snapshots", "end"),
      path("M760 244V180", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(772, 218, "HTTPS", "start"),
    ].join(""),
  };
  const narrow = {
    title: wide.title,
    desc,
    width: 360,
    height: 640,
    body: [
      arrowMarker(`${id}-n-head`),
      you(0, 0, 360),
      path("M180 76V112", "dg-route", { "marker-end": `url(#${id}-n-head)` }),
      label(192, 100, "HTTPS", "start"),
      islet(0, 116, 360),
      path("M120 284V340", "dg-route", { "marker-end": `url(#${id}-n-head)` }),
      label(132, 318, "creates, pauses, moves", "start"),
      cloud(0, 344, 330),
      path("M348 284V548", "dg-route dg-route-side", { "marker-end": `url(#${id}-n-head)` }),
      bucket(0, 552, 360),
      label(338, 300, "snapshots", "end"),
    ].join(""),
  };
  return responsive(id, wide, narrow, `Compute and disks are in your account and on your bill; snapshots can be in your bucket; ${BRAND} is the control plane you run or we host.`, "diagram-keep");
}

const LEVELS = ["suspend", "stop", "park", "archive"] as const;
/** What a paused level bills, in the diagram's words, from the level's `billing` and `survives`. */
export function billed(p: { billing: string; survives: string }): string[] {
  if (p.billing === "none") return [];
  if (p.billing === "compute") return ["compute", "disk"];
  return [p.survives === "snapshot" ? "snapshot" : "disk"];
}

/**
 * What each provider bills while it runs and at each pause level it has, from the providers' own `capabilities.pause`
 * (providers.ts reads them); `archive` is the broker's, on every provider when snapshots are on.
 */
export function pauseDiagram(rows: ProviderRow[]): string {
  const id = "pause-diagram";
  const shown = rows.filter((r) => r.name !== "ssh");
  type Cell = { label: string; items: string[]; isDefault?: boolean } | undefined;
  const cells = (r: ProviderRow): Cell[] => {
    const own = r.addedBy === "operator";
    const running: Cell = { label: "running", items: own ? ["your hardware"] : ["compute", "disk"] };
    const levels = LEVELS.map((level): Cell => {
      if (level === "archive") return { label: "Archive", items: ["snapshot"] };
      const p = r.pauses.find((x) => x.level === level);
      return p ? { label: p.label, items: billed(p).length ? billed(p) : own ? ["nothing billed"] : ["nothing"], isDefault: p.isDefault } : undefined;
    });
    return [running, ...levels];
  };
  const header = ["running", "suspend", "stop", "park", "archive"];
  const chip = (x: number, y: number, item: string) => {
    const w = textWidth(item, 11) + 16;
    const strong = item === "compute";
    return rect(x, y, w, 20, strong ? "dg-chip dg-chip-compute" : item === "nothing" || item === "nothing billed" || item === "your hardware" ? "dg-chip dg-chip-none" : "dg-chip", 10) + text(x + 8, y + 14, item, { class: strong ? "dg-chip-t dg-chip-t-compute" : "dg-chip-t" });
  };
  const cellArt = (x: number, y: number, c: Cell) => {
    if (!c) return text(x, y + 30, "not offered", { class: "dg-faint" });
    let cx = x;
    const chips = c.items
      .map((item) => {
        const out = chip(cx, y + 26, item);
        cx += textWidth(item, 11) + 22;
        return out;
      })
      .join("");
    return (c.label === "running" ? "" : text(x, y + 14, `${c.label}${c.isDefault ? " (default)" : ""}`, { class: "dg-muted" })) + chips;
  };
  const COL = [0, 132, 296, 456, 612, 800];
  const ROW = 64;
  const wideBody = [
    ...header.map((h, i) => text(COL[i + 1]!, 16, h, { class: "dg-strong" })),
    line(0, 28.5, 960, 28.5),
    ...shown.map((r, ri) => {
      const y = 40 + ri * ROW;
      return text(0, y + 26, r.name, { class: "dg-strong" }) + cells(r).map((c, ci) => cellArt(COL[ci + 1]!, y, c)).join("") + line(0, y + ROW - 7.5, 960, y + ROW - 7.5, "dg-line-faint");
    }),
  ].join("");
  const desc = shown
    .map((r) => `${r.name}: ${cells(r)
      .map((c, i) => (c ? `${header[i]}${c.label !== "running" ? ` (${c.label})` : ""} bills ${c.items.join(" and ")}` : `no ${header[i]}`))
      .join("; ")}.`)
    .join(" ");
  const wide = { title: "What each provider bills while running and paused", desc, width: 960, height: 40 + shown.length * ROW, body: wideBody };
  let y = 0;
  const narrowBody: string[] = [];
  for (const r of shown) {
    narrowBody.push(text(0, y + 16, r.name, { class: "dg-strong" }));
    y += 28;
    cells(r).forEach((c, i) => {
      if (!c) return;
      narrowBody.push(text(0, y + 14, `${i === 0 ? "running" : `${header[i]}: ${c.label}`}${c.isDefault ? " (default)" : ""}`, { class: "dg-muted" }));
      let cx = 196;
      for (const item of c.items) {
        narrowBody.push(chip(cx, y, item));
        cx += textWidth(item, 11) + 22;
      }
      y += 28;
    });
    narrowBody.push(line(0, y + 2.5, 360, y + 2.5, "dg-line-faint"));
    y += 14;
  }
  const narrow = { title: wide.title, desc, width: 360, height: y, body: narrowBody.join("") };
  return responsive(id, wide, narrow, "Paused at a level that keeps the disk, an environment bills only storage, except Hetzner's power off, which bills the whole server. Compute is the orange chip; archive is there when snapshots are on.", "diagram-pause");
}

/** The architecture: you, the broker and gateway, a provider and the environment with the bundle in it. */
export function architectureDiagram(): string {
  const id = "architecture-diagram";
  const label = (x: number, y: number, value: string, anchor = "middle") => text(x, y, value, { class: "dg-label", "text-anchor": anchor });
  const desc = `You use the islet CLI, the console, the SDKs or Terraform, all over the broker's HTTPS API. The broker holds accounts, policy, templates, the cost ledger in Postgres, and snapshots on its disk or in a bucket. It drives a provider (docker, ssh, kubernetes, aws or hetzner) with the provider protocol's JSON verbs, and the provider creates, pauses and deletes the environment. In the environment, the bundle's init clones the repository, writes secrets and starts the control runtime on port 7022 and the runtimes you chose. Your connections go through the gateway, which checks a JWT the broker signed and proxies to a runtime's port. The environment sends its snapshots to the broker with its own islv_ credential.`;
  const wide = {
    title: `${BRAND}'s architecture`,
    desc,
    width: 960,
    height: 360,
    body: [
      arrowMarker(`${id}-w-head`),
      rect(264, 4, 332, 348, "dg-frame", 8),
      text(280, 26, "control plane: self-hosted or hosted", { class: "dg-muted" }),
      rect(0, 40, 180, 300, "dg-box"),
      text(16, 64, "you", { class: "dg-strong" }),
      lines(16, 94, ["islet CLI", "console", "SDKs", "Terraform"]),
      rect(280, 40, 300, 168, "dg-box dg-accent-box"),
      text(296, 64, "broker", { class: "dg-strong" }),
      lines(296, 90, ["the API, accounts, policy,", "templates, cost ledger, Postgres"]),
      rect(296, 136, 268, 56, "dg-land", 4),
      lines(308, 158, ["snapshots: its disk", "or an S3-compatible bucket"]),
      rect(280, 256, 300, 80, "dg-box"),
      text(296, 280, "gateway", { class: "dg-strong" }),
      lines(296, 304, ["checks the broker's JWT,", "carries WebSocket connections"]),
      rect(680, 40, 280, 80, "dg-box"),
      text(696, 64, "provider", { class: "dg-strong" }),
      text(696, 88, "docker, ssh, kubernetes,", { class: "dg-muted" }),
      text(696, 106, "aws or hetzner", { class: "dg-muted" }),
      rect(680, 172, 280, 168, "dg-box"),
      text(696, 196, "environment", { class: "dg-strong" }),
      rect(696, 208, 248, 118, "dg-land", 4),
      text(708, 230, "the bundle", { class: "dg-muted" }),
      lines(708, 252, ["init: clone, secrets, runtimes", "control runtime, port 7022", "agents, code-server, sshd", "the workspace disk"]),
      path("M184 100H276", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(230, 92, "HTTPS"),
      path("M584 72H676", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(630, 64, "JSON verbs"),
      path("M820 124V168", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(830, 150, "create, pause", "start"),
      path("M184 296H276", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(230, 288, "WebSocket"),
      path("M584 296H676", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(630, 288, "to a port"),
      path("M676 196H630C612 196 604 192 604 180V176H584", "dg-route", { "marker-end": `url(#${id}-w-head)` }),
      label(630, 218, "snapshots"),
    ].join(""),
  };
  const narrow = {
    title: wide.title,
    desc,
    width: 360,
    height: 520,
    body: [
      arrowMarker(`${id}-n-head`),
      rect(0, 0, 220, 70, "dg-box"),
      text(12, 22, "you", { class: "dg-strong" }),
      lines(12, 42, ["CLI, console,", "SDKs, Terraform"]),
      path("M110 72V106", "dg-route", { "marker-end": `url(#${id}-n-head)` }),
      label(120, 94, "HTTPS", "start"),
      rect(0, 110, 220, 140, "dg-box dg-accent-box"),
      text(12, 132, "broker", { class: "dg-strong" }),
      lines(12, 152, ["API, accounts,", "policy, templates,", "ledger, Postgres"]),
      rect(10, 204, 200, 36, "dg-land", 4),
      text(22, 226, "snapshot store"),
      path("M110 252V286", "dg-route", { "marker-end": `url(#${id}-n-head)` }),
      label(120, 274, "JSON verbs", "start"),
      rect(0, 290, 220, 70, "dg-box"),
      text(12, 312, "provider", { class: "dg-strong" }),
      lines(12, 332, ["docker, ssh, kubernetes,", "aws, hetzner"], { class: "dg-muted" }),
      path("M110 362V396", "dg-route", { "marker-end": `url(#${id}-n-head)` }),
      label(120, 384, "create, pause", "start"),
      rect(0, 400, 220, 112, "dg-box"),
      text(12, 422, "environment", { class: "dg-strong" }),
      lines(12, 446, ["init, control runtime", "on port 7022, agents,", "code-server, sshd"]),
      rect(240, 250, 120, 84, "dg-box"),
      text(252, 272, "gateway", { class: "dg-strong" }),
      lines(252, 292, ["checks the", "broker's JWT"]),
      path("M222 35H300V246", "dg-route", { "marker-end": `url(#${id}-n-head)` }),
      label(228, 28, "WebSocket", "start"),
      path("M300 336V456H224", "dg-route", { "marker-end": `url(#${id}-n-head)` }),
      label(232, 448, "to a port", "start"),
    ].join(""),
  };
  return responsive(id, wide, narrow, `The broker decides and the provider carries it out; your connections reach the environment only through the gateway.`, "diagram-architecture");
}

/** A diagram as a raw HTML block for a docs page's `{{name}}` line. */
export function asMarkdownBlock(svg: string): string {
  return `\n${svg}\n`;
}

export { figure };
