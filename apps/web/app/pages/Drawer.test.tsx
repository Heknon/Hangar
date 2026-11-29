import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, mock, setSystemTime } from "bun:test";
import type { Environment, PauseState } from "@hangar/protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const snapshots = mock(async () => []);
const zones = mock(async () => []);
const realApi = { ...(await import("../lib/api.ts")) };
mock.module("../lib/api.ts", () => {
  const real = realApi;
  return { ...real, api: { ...real.api, environments: { ...real.api.environments, snapshots: () => snapshots() }, zones: { ...real.api.zones, list: () => zones() } } };
});
const { SnapshotsSection } = await import("../components/Snapshots.tsx");
const { ZonesSection } = await import("../components/Zones.tsx");
const { DeleteConfirmBody, PausedCallout } = await import("./Environments.tsx");

const NOW = Date.parse("2026-11-01T12:00:00Z");
const archive: PauseState = { level: "archive", label: "Archive", billing: "storage", survives: "snapshot", resumeSeconds: { typical: 120 }, notes: [{ severity: "info", text: "The disk and everything else on it is deleted; resuming restores the snapshot." }], since: "2026-11-01T11:00:00Z" };
const stop: PauseState = { level: "stop", label: "Stop", billing: "none", survives: "disk", resumeSeconds: { typical: 20 }, notes: [], since: "2026-11-01T11:00:00Z" };
const env = (extra: Partial<Environment>) => ({ envId: "env-1", name: "my-app", state: "paused", pauseLevels: [], ...extra }) as Environment;
const text = (element: React.ReactElement) => renderToStaticMarkup(element).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the drawer", () => {
  it("loads snapshots and zones again when the environment pauses, archives or resumes", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const render = (state: string, since = "") =>
      act(async () =>
        root.render(
          <>
            <SnapshotsSection envId="env-1" refresh={`${state}|${since}`} />
            <ZonesSection envId="env-1" ceiling={{ kinds: ["namespace"], max: { cpus: 1, memory: "1gb", count: 1 } }} envActive={state === "ready"} refresh={state} />
          </>,
        ),
      );
    await render("ready");
    await render("ready");
    expect([snapshots.mock.calls.length, zones.mock.calls.length]).toEqual([1, 1]);
    await render("paused", stop.since);
    expect([snapshots.mock.calls.length, zones.mock.calls.length]).toEqual([2, 2]);
    await render("paused", "2026-11-01T11:30:00Z");
    expect(snapshots.mock.calls.length).toBe(3);
    await act(async () => root.unmount());
  });

  it("says how a paused or archived environment stands, without repeating what the provider's note says", () => {
    expect(text(<PausedCallout env={env({ pause: stop })} pause={stop} now={NOW} />)).toBe("Paused, stopped 1 hour ago: disk kept, nothing billed. Resuming takes about 20 s.");
    const archived = text(<PausedCallout env={env({ pause: archive })} pause={archive} now={NOW} />);
    expect(archived).toBe(`Archived 1 hour ago: storage billed. Resuming takes about 2 min. ${archive.notes[0]!.text}`);
    expect(archived.match(/deleted/g)).toHaveLength(1);
  });

  it("counts an archive's wait once it is long enough to wonder", () => {
    setSystemTime(Date.parse(archive.since) + 2000);
    const archiving = env({ state: "pausing", phase: "archiving", pause: archive });
    expect(text(<PausedCallout env={archiving} pause={archive} now={NOW} />)).toBe(`Taking a snapshot. The disk is deleted once it is saved. ${archive.notes[0]!.text}`);
    setSystemTime(Date.parse(archive.since) + 42_000);
    expect(text(<PausedCallout env={archiving} pause={archive} now={NOW} />)).toContain("The disk is deleted once it is saved. 42 s so far.");
    setSystemTime();
  });

  it("asks to delete an archived environment in its own terms: no disk, a snapshot that stays", () => {
    expect(text(<DeleteConfirmBody env={env({ pause: archive })} />)).toMatch(/^The environment is removed\. It has no disk any more: what it had is in the snapshot it was archived with, which stays\./);
    expect(text(<DeleteConfirmBody env={env({ state: "ready" })} />)).toMatch(/^The environment and its disk are removed\./);
  });
});
