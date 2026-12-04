/**
 * A docker CLI stand-in for the fake AWS's instances, when no Docker daemon is at hand: enough of create, start,
 * stop, rm, ps, inspect, exec and logs for the docker provider to drive an environment through every verb.
 * State is a JSON file in the instance's state directory ($HANGAR_STATE); the fake AWS marks its containers
 * exited when it stops the instance, and drops the file when it terminates it. The inputs written over
 * `exec -i ... cat > /run/hangar/inputs.json` land in $HANGAR_STATE/inputs/<container>.json, for tests to read.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Container {
  id: string;
  name: string;
  labels: Record<string, string>;
  status: string;
  exitCode: number;
  ports: number[];
  startedAt: string;
  finishedAt: string;
  argv: string[];
}

const state = process.env.HANGAR_STATE!;
const file = join(state, "fake-docker.json");
const lock = join(state, "fake-docker.lock");

function withLock<T>(fn: () => T): T {
  for (let i = 0; ; i++) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (i > 2000) throw new Error("fake docker: lock held too long");
      Bun.sleepSync(2);
    }
  }
  try {
    return fn();
  } finally {
    rmdirSync(lock);
  }
}
const load = (): Record<string, Container> => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, Container>) : {});
const save = (containers: Record<string, Container>) => {
  writeFileSync(`${file}.tmp`, JSON.stringify(containers));
  renameSync(`${file}.tmp`, file);
};

const out = (stdout = "", code = 0, stderr = "") => {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(code);
};

const argv = process.argv.slice(2);
const [cmd, ...rest] = argv;
const value = (flag: string) => rest.flatMap((a, i) => (a === flag ? [rest[i + 1]!] : []));
const byRef = (containers: Record<string, Container>, ref: string) => containers[ref] ?? Object.values(containers).find((c) => c.id === ref);
const stdin = async () => (cmd === "exec" && rest[0] === "-i" ? await new Response(Bun.stdin.stream()).text() : "");

const input = await stdin();
const now = new Date().toISOString();
const result = withLock((): [string, number, string] => {
  const containers = load();
  switch (cmd) {
    case "info":
      return ["fake\n", 0, ""];
    case "image":
      return ["sha256:fakeimage0123456789\n", 0, ""];
    case "pull":
    case "network":
    case "volume":
    case "logs":
      return ["", 0, ""];
    case "run":
      // The bundle's runtime manifests are not read: the docker provider falls back to its defaults.
      return ["", 0, ""];
    case "create": {
      const name = value("--name")[0]!;
      if (containers[name]) return ["", 1, "Error: the container name is already in use"];
      const labels = Object.fromEntries(value("--label").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
      const ports = value("-p").map((p) => Number(p.split(":").at(-1)));
      const id = `fake${Math.random().toString(16).slice(2, 14)}`;
      containers[name] = { id, name, labels, status: "created", exitCode: 0, ports, startedAt: "0001-01-01T00:00:00Z", finishedAt: "0001-01-01T00:00:00Z", argv };
      save(containers);
      return [`${id}\n`, 0, ""];
    }
    case "start": {
      const c = byRef(containers, rest[0]!);
      if (!c) return ["", 1, `Error: No such container: ${rest[0]}`];
      Object.assign(c, { status: "running", exitCode: 0, startedAt: now });
      save(containers);
      return ["", 0, ""];
    }
    case "stop": {
      const c = byRef(containers, rest.at(-1)!);
      if (!c) return ["", 1, "Error: No such container"];
      Object.assign(c, { status: "exited", exitCode: 143, finishedAt: now });
      save(containers);
      return ["", 0, ""];
    }
    case "rm": {
      const c = byRef(containers, rest.at(-1)!);
      if (c) delete containers[c.name];
      save(containers);
      return ["", 0, ""];
    }
    case "exec": {
      const c = byRef(containers, rest[0] === "-i" ? rest[1]! : rest[0]!);
      if (!c || c.status !== "running") return ["", 1, "Error: container is not running"];
      if (rest.at(-1) === "/run/hangar/bootstrap.json") {
        const runtimes = [{ name: "control" }, ...(JSON.parse(c.labels["dev.hangar.runtimes"] ?? "[]") as { name: string }[])];
        const ports: Record<string, number> = { control: 7022, echo: 8080, "code-server": 13337, "t3-server": 3773 };
        const report = {
          state: "ready",
          log: [],
          runtimes: [...new Map(runtimes.map((r) => [r.name, r])).values()].map((r) => ({ name: r.name, version: "1", kind: "ws", port: ports[r.name] ?? 8080, healthy: true })),
          updatedAt: now,
        };
        return [JSON.stringify(report), 0, ""];
      }
      if (rest[0] === "-i") {
        mkdirSync(join(state, "inputs"), { recursive: true });
        writeFileSync(join(state, "inputs", `${c.name}.json`), input);
        return ["", 0, ""];
      }
      return ["", 0, ""];
    }
    case "ps": {
      const filters = value("--filter").map((f) => f.replace(/^label=/, ""));
      const match = Object.values(containers).filter((c) => filters.every((f) => (f.includes("=") ? c.labels[f.slice(0, f.indexOf("="))] === f.slice(f.indexOf("=") + 1) : f in c.labels)));
      return [match.map((c) => c.name).join("\n"), 0, ""];
    }
    case "inspect": {
      const found = rest
        .filter((n) => !n.startsWith("--") && n !== "container" && byRef(containers, n))
        .map((n) => {
          const c = byRef(containers, n)!;
          return {
            Id: c.id,
            Name: `/${c.name}`,
            Created: now,
            State: { Status: c.status, ExitCode: c.exitCode, StartedAt: c.startedAt, FinishedAt: c.finishedAt },
            Config: { Labels: c.labels },
            NetworkSettings: { Ports: Object.fromEntries(c.ports.map((p) => [`${p}/tcp`, [{ HostIp: "0.0.0.0", HostPort: String(40000 + (p % 20000)) }]])), Networks: { podman: { IPAddress: "10.88.0.2" } } },
          };
        });
      return found.length ? [JSON.stringify(found), 0, ""] : ["[]", 1, "Error: No such container"];
    }
    default:
      return ["", 1, `fake docker: unhandled ${argv.join(" ")}`];
  }
});
out(...result);
