#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { runCli } from "@hangar/provider-kit";
import { deviceLabZones, fakeLab, httpLab } from "./index.ts";

/**
 * As a CLI zone provider, in broker.yaml:
 *
 *   zoneProviders:
 *     lab:
 *       cli: [hangar-zone-device-lab]
 *       env: { DEVICE_LAB_URL: https://sahara.internal, DEVICE_LAB_TOKEN_FILE: /etc/hangar/lab-token }
 *
 * Without DEVICE_LAB_URL it runs against a pretend lab kept in DEVICE_LAB_FAKE_STATE, for trying it out.
 */
const url = process.env.DEVICE_LAB_URL;
const token = process.env.DEVICE_LAB_TOKEN_FILE ? readFileSync(process.env.DEVICE_LAB_TOKEN_FILE, "utf8").trim() : process.env.DEVICE_LAB_TOKEN;
const lab = url ? httpLab(url, token) : fakeLab({ stateFile: process.env.DEVICE_LAB_FAKE_STATE ?? "/tmp/hangar-device-lab.json", readyAfterMs: Number(process.env.DEVICE_LAB_FAKE_READY_MS ?? 3000) });
await runCli(deviceLabZones(lab, { ...(process.env.DEVICE_LAB_NAME ? { name: process.env.DEVICE_LAB_NAME } : {}) }));
