import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { silentLogger } from "@islet/telemetry";
import { testDb } from "../testkit.ts";
import { IdleGate, parseMarker, type IdleMarker, type MarkerRead, type MarkerStore } from "./idle.ts";
import { AgentPresence, memoryObjects } from "./presence.ts";

/**
 * How often Postgres is awake with idle agents and after a hot one (second review, S2), in a model of vercel.ts's
 * fetch with the real IdleGate and AgentPresence: Cron ticks every minute (decide; a tick that runs, and is not run
 * for an online agent, recomputes), each agent polls every 30 s (answerIdlePoll with the gate's lastComputedAt; a
 * poll it does not answer goes to Postgres: served(), and nothing else, since a poll marks no work). Neon suspends
 * 5 minutes after the last statement. The gate has the hosted profile's adaptive settings: an agent counts as busy
 * for hotSeconds (120 s), written every 60 s.
 */
class MemoryMarker implements MarkerStore {
  body: string | undefined;
  version = 0;
  async read(): Promise<MarkerRead> {
    if (this.body === undefined) return {};
    const marker = parseMarker(this.body);
    return { etag: `"v${this.version}"`, ...(marker ? { marker } : {}) };
  }
  async write(marker: IdleMarker, etag: string | undefined): Promise<boolean> {
    if (etag !== (this.body === undefined ? undefined : `"v${this.version}"`)) return false;
    this.body = JSON.stringify(marker);
    this.version++;
    return true;
  }
}
const hash = (c: string) => createHash("sha256").update(c).digest("hex");
const MINUTE = 60_000;
const NEON_SUSPEND_MS = 5 * MINUTE;

/** Awake minutes per hour and wakes per hour from a list of times Postgres ran a statement. */
function awake(activity: number[], from: number, to: number): { wakesPerHour: number; awakeMinutesPerHour: number } {
  const acts = [...new Set(activity)].filter((t) => t >= from && t < to).sort((a, b) => a - b);
  let awakeMs = 0;
  let wakes = 0;
  let until = -Infinity;
  for (const t of acts) {
    if (t > until) {
      wakes++;
      awakeMs += NEON_SUSPEND_MS;
    } else awakeMs += t + NEON_SUSPEND_MS - until;
    until = t + NEON_SUSPEND_MS;
  }
  const hours = (to - from) / 3600_000;
  return { wakesPerHour: +(wakes / hours).toFixed(2), awakeMinutesPerHour: +(awakeMs / MINUTE / hours).toFixed(1) };
}

function model() {
  const start = Date.parse("2026-12-05T00:00:00Z");
  let clock = start;
  const now = () => clock;
  const db = testDb();
  const gate = new IdleGate({ store: new MemoryMarker(), logger: silentLogger, offlineAfterMs: 120_000, agentWriteMs: 60_000, now, cacheMs: 30_000 });
  const objects = memoryObjects();
  const presence = new AgentPresence({ object: objects.object, idleSeconds: 30, now });
  const activity: number[] = [];
  const tick = async () => {
    const decision = await gate.decide();
    if (decision.skip) return;
    activity.push(clock);
    if (decision.why !== "agent-online") await gate.recompute(db);
  };
  return { start, now, gate, presence, activity, tick, setClock: (t: number) => (clock = t), db };
}

async function idleAgents(agents: number, hours: number) {
  const m = model();
  const creds: string[] = [];
  for (let i = 0; i < agents; i++) {
    const cred = `isla_${String(i).padStart(43, "x")}`;
    creds.push(cred);
    await m.presence.registered(`ag-${i}`, hash(cred));
  }
  await m.presence.revoked(1);
  // Each agent was last served by Postgres at a different minute of the first hour.
  const servedAt = creds.map((_, i) => m.start + Math.floor((i * 60) / Math.max(agents, 1)) * MINUTE);
  let refreshes = 0;
  for (let t = m.start; t < m.start + hours * 3600_000; t += 30_000) {
    m.setClock(t);
    for (let i = 0; i < agents; i++) if (servedAt[i] === t) await m.presence.served(`ag-${i}`, new Date(t).toISOString());
    if (t % MINUTE === 0) await m.tick();
    if (t < m.start + 3600_000) continue;
    for (let i = 0; i < agents; i++) {
      const answer = await m.presence.answerIdlePoll(creds[i]!, { agentId: `ag-${i}`, working: [], revocations: { after: "1" } }, () => m.gate.lastComputedAt());
      if (!answer) {
        refreshes++;
        m.activity.push(t);
        await m.presence.served(`ag-${i}`, new Date(t).toISOString());
      }
    }
  }
  return { agents, refreshesPerAgentHour: agents ? +(refreshes / agents / (hours - 1)).toFixed(2) : 0, ...awake(m.activity, m.start + 2 * 3600_000, m.start + hours * 3600_000) };
}

describe("Postgres awake time with adaptive polling (second review, S2)", () => {
  it("idle agents' hourly refreshes ride on the hourly tick: awake minutes per hour do not grow with the agents", async () => {
    const results = [];
    for (const n of [0, 1, 4, 12, 100]) results.push(await idleAgents(n, 8));
    console.log(`Neon, idle agents: ${JSON.stringify(results)}`);
    // Before: 5, 5.8, 23 and 60.5 awake minutes an hour for 0, 1, 4 and 12 agents.
    const base = results[0]!.awakeMinutesPerHour;
    for (const r of results) {
      expect(r.awakeMinutesPerHour).toBeLessThanOrEqual(base + 1);
      expect(r.wakesPerHour).toBeLessThanOrEqual(1);
      if (r.agents) expect(r.refreshesPerAgentHour).toBeGreaterThan(0.85);
    }
  }, 120_000);

  it("after a hot agent's last busy poll, ticks use Postgres for 4 minutes and Neon suspends 5 minutes after", async () => {
    const m = model();
    // An hour with the marker computed, then a hot session: busy polls every 25 s for 3 minutes.
    for (let t = m.start; t < m.start + 3600_000; t += MINUTE) (m.setClock(t), await m.tick());
    const hot = m.start + 3600_000;
    let lastBusy = hot;
    for (let t = hot; t < hot + 3 * MINUTE; t += 25_000) {
      m.setClock(t);
      m.activity.push(t);
      await m.gate.agentPolled();
      lastBusy = t;
      if (t % MINUTE === 0) await m.tick();
    }
    const from = m.activity.length;
    for (let t = hot + 3 * MINUTE; t < hot + 60 * MINUTE; t += MINUTE) (m.setClock(t), await m.tick());
    const ticksAfter = m.activity.slice(from);
    const lastStatement = Math.max(lastBusy, ...ticksAfter);
    const tailMinutes = (lastStatement + NEON_SUSPEND_MS - lastBusy) / MINUTE;
    console.log(`Neon after a hot session: ticks used Postgres until ${(Math.max(...ticksAfter, lastBusy) - lastBusy) / MINUTE} min after the last busy poll; awake until ${tailMinutes.toFixed(1)} min after it`);
    // Before: the window was the offline time (5 min) + the write interval (5 min) + 1 min: ticks for 11 minutes.
    expect(tailMinutes).toBeLessThanOrEqual(10);
  }, 60_000);
});
