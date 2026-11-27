#!/usr/bin/env node
// A stand-in for the devpod CLI: records argv to $FAKE_DEVPOD_LOG and keeps workspaces in $FAKE_DEVPOD_STATE.
// "Containers" emulate the bundle: once inputs.json arrives, bootstrap.json reports ready.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_DEVPOD_STATE;
appendFileSync(process.env.FAKE_DEVPOD_LOG, `${JSON.stringify(args)}\n`);
const load = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {});
const save = (s) => writeFileSync(stateFile, JSON.stringify(s));
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const fail = (message) => {
  process.stderr.write(`fatal ${message}\n`);
  process.exit(1);
};
const stdin = () => {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
};
const state = load();
const [verb, target] = args;
switch (verb) {
  case "up": {
    const id = flag("--id") ?? target;
    const existing = state[id];
    if (!existing && !flag("--id")) fail(`workspace ${id} doesn't exist`);
    const devcontainer = existing?.devcontainer ?? JSON.parse(readFileSync(join(target, ".devcontainer", "devcontainer.json"), "utf8"));
    if (process.env.FAKE_DEVPOD_FAIL_UP) fail("simulated up failure");
    state[id] = { id, provider: flag("--provider") ?? existing?.provider, source: existing?.source ?? target, devcontainer, state: "Running", run: {} };
    save(state);
    break;
  }
  case "ssh": {
    const ws = state[target];
    if (!ws) fail(`workspace ${target} doesn't exist`);
    if (ws.state !== "Running") fail("workspace is not running");
    const command = flag("--command");
    if (command.includes("cat > /run/hangar/.inputs.tmp")) ws.run.inputs = JSON.parse(stdin());
    else if (command.includes("cat /run/hangar/bootstrap.json") && ws.run.inputs) {
      process.stdout.write(JSON.stringify({ state: "ready", log: [], runtimes: [{ name: "t3-server", version: "0.0.40", kind: "ws", port: 8080, healthy: true }], updatedAt: "now" }));
    }
    save(state);
    break;
  }
  case "status": {
    if (!state[target]) fail(`workspace ${target} doesn't exist`);
    process.stdout.write(JSON.stringify({ id: target, context: "default", provider: state[target].provider, state: state[target].state }));
    break;
  }
  case "list":
    process.stdout.write(JSON.stringify(Object.values(state).map((w) => ({ id: w.id, source: { localFolder: w.source } }))));
    break;
  case "stop":
    if (!state[target]) fail(`workspace ${target} doesn't exist`);
    state[target].state = "Stopped";
    state[target].run = {};
    save(state);
    break;
  case "delete":
    if (!state[target]) fail(`workspace ${target} doesn't exist`);
    delete state[target];
    save(state);
    break;
  default:
    fail(`unknown command ${verb}`);
}
