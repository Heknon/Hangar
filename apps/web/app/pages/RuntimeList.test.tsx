import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "bun:test";
import { RuntimeList } from "./Environments.tsx";

const text = (html: string) => html.replace(/&#x27;/g, "'").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("the runtimes an environment lists", () => {
  it("shows each started runtime with a dot and a word, each skipped one with why, and never control", () => {
    const html = renderToStaticMarkup(
      <RuntimeList
        env={{
          state: "ready",
          runtimes: [{ name: "control" }, { name: "t3-server" }, { name: "sshd" }],
          running: [
            { name: "control", kind: "ws", healthy: true },
            { name: "agents", kind: "none", healthy: true },
            { name: "t3-server", kind: "ws", healthy: false, error: "EADDRINUSE" },
          ],
          skipped: [{ name: "sshd", reason: "it needs root, and this environment's entrypoint runs as uid 1000" }],
        }}
      />,
    );
    expect(text(html)).toBe("agents running t3-server down EADDRINUSE sshd skipped It needs root, and this environment's entrypoint runs as uid 1000.");
    expect(html).toContain('class="state tone-bad"');
    expect(html).toContain('class="dot"');
  });

  it("says control alone plainly, and what was asked for before it is ready", () => {
    expect(text(renderToStaticMarkup(<RuntimeList env={{ state: "ready", runtimes: [{ name: "control" }], running: [{ name: "control", kind: "ws", healthy: true }] }} />))).toBe("None besides control: reach it with hangar shell or hangar run");
    expect(text(renderToStaticMarkup(<RuntimeList env={{ state: "bootstrapping", runtimes: [{ name: "control" }, { name: "code-server" }] }} />))).toBe("code-server");
  });
});
