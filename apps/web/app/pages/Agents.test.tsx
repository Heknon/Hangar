import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "bun:test";
import type { AgentView } from "@islet/protocol";
import { AgentTable, EnrollmentShown } from "./Agents.tsx";

const NOW = Date.parse("2026-11-01T10:00:00Z");
const agents: AgentView[] = [
  { id: "agent-laptop", name: "laptop", owner: "alice", createdAt: "2026-10-01T00:00:00Z", createdBy: "alice", lastSeenAt: "2026-11-01T09:59:50Z", online: true, version: "0.1.0", providers: [{ name: "docker", kind: "docker", regions: [] }], gatewayUrl: "http://127.0.0.1:7480", queued: 0 },
  { id: "agent-ci", name: "ci-runner", owner: "alice", createdAt: "2026-10-01T00:00:00Z", createdBy: "alice", lastSeenAt: "2026-11-01T08:00:00Z", online: false, providers: [], queued: 3 },
];
const row = (html: string, id: string) => html.split("<tr>").find((each) => each.includes(`${id}`)) ?? "";

describe("agents page", () => {
  it("lists each agent with whether it polls, its providers, gateway and queue", () => {
    const html = renderToStaticMarkup(<AgentTable agents={agents} now={NOW} onRevoke={() => {}} />);
    const laptop = row(html, "agent-laptop");
    expect(laptop).toContain("Online");
    expect(laptop).toContain("docker (docker)");
    expect(laptop).toContain("http://127.0.0.1:7480");
    expect(laptop).toContain("0.1.0");
    const ci = row(html, "agent-ci");
    expect(ci).toContain("Offline");
    expect(ci).toContain("seen 2 hours ago");
    expect(ci).toContain(">3<");
    expect(html).not.toContain("isla_");
  });

  it("shows the command that starts an agent and nothing to type a credential into", () => {
    const html = renderToStaticMarkup(<EnrollmentShown enrollment={{ token: "isle_abc", expiresAt: "2026-11-01T10:15:00Z", owner: "alice", command: "islet agent start --control-plane https://islet.example.com --enroll isle_abc" }} />);
    expect(html).toContain("islet agent start --control-plane https://islet.example.com --enroll isle_abc");
    expect(html).toContain("works once");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<textarea");
  });
});
