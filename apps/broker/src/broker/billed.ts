import { createHash } from "node:crypto";
import type { BlockList } from "node:net";
import { HangarError } from "@hangar/protocol";
import { checkedRequest, OutboundRefused } from "./outbound.ts";
import { signRequest, type S3Credentials } from "./snapshot-store.ts";

/** One day of what a cloud billed for one environment (by its `hangar-env` tag). */
export interface BilledDay {
  envId: string;
  /** `2026-11-30`. */
  day: string;
  amount: number;
  currency: string;
}

/**
 * A cloud's billing, read back (next.md section 10, "Billed cost"): what it charged per day for resources
 * with Hangar's tags, and its forecast for the month. Only AWS Cost Explorer is built; Azure's Cost
 * Management query and GCP's billing export come with their providers.
 */
export interface BilledSource {
  /** The provider (as broker.yaml names it) whose environments this bills. */
  provider: string;
  /** Shown next to billed amounts: `aws-cost-explorer`. */
  kind: string;
  /** Days from `from` up to (not including) `to`, both `YYYY-MM-DD`; and the forecast for the current month. */
  sync(from: string, to: string): Promise<{ days: BilledDay[]; forecast?: { month: string; amount: number; currency: string } | undefined }>;
}

export interface CostExplorerOptions {
  provider: string;
  /** https://ce.us-east-1.amazonaws.com (Cost Explorer has one endpoint), or a fake's in tests. */
  endpoint: string;
  region: string;
  credentials: () => S3Credentials;
  /** Addresses allowed though not public (a fake on loopback); the real endpoint is public. */
  allow: BlockList;
  timeoutMs?: number;
  now?: () => number;
}

const TAG_ENV = "hangar-env";
const TAG_MANAGED = "hangar-managed";

/**
 * Cost Explorer: `GetCostAndUsage` by day, grouped by the `hangar-env` tag and filtered to `hangar-managed`
 * resources, and `GetCostForecast` for the rest of the month, each signed with SigV4 (service `ce`) and sent
 * through the outbound guard at the address it resolved (no redirects, a size limit). The tags must be
 * activated as cost allocation tags in the account's billing console, or every group comes back untagged.
 */
export function costExplorer(options: CostExplorerOptions): BilledSource {
  const url = new URL(options.endpoint.endsWith("/") ? options.endpoint : `${options.endpoint}/`);
  const call = async <T>(target: string, payload: unknown): Promise<T> => {
    const body = JSON.stringify(payload);
    const headers = signRequest({
      method: "POST",
      url,
      headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `AWSInsightsIndexService.${target}` },
      payloadHash: createHash("sha256").update(body).digest("hex"),
      region: options.region,
      credentials: options.credentials(),
      now: new Date(options.now?.() ?? Date.now()),
      service: "ce",
    });
    let answer: { status: number; body: string };
    try {
      answer = await checkedRequest(url, { method: "POST", headers, body, allow: options.allow, timeoutMs: options.timeoutMs ?? 30_000, maxBytes: 8 * 1024 * 1024 });
    } catch (error) {
      throw new HangarError("backend_unavailable", `Cost Explorer could not be reached (${error instanceof OutboundRefused ? error.message : error instanceof Error ? error.message : String(error)})`, { retryable: true });
    }
    if (answer.status !== 200) {
      // AWS's own error type, not its message: the message can quote the request.
      const type = /"__type"\s*:\s*"(?:[^"#]*#)?([A-Za-z]+)"/.exec(answer.body)?.[1] ?? "unknown";
      throw new HangarError("backend_unavailable", `Cost Explorer answered ${answer.status} (${type})`, { retryable: answer.status >= 500 || answer.status === 429 });
    }
    return JSON.parse(answer.body) as T;
  };
  const filter = { Tags: { Key: TAG_MANAGED, Values: ["true"] } };
  return {
    provider: options.provider,
    kind: "aws-cost-explorer",
    async sync(from, to) {
      const days: BilledDay[] = [];
      let token: string | undefined;
      do {
        const page = await call<{ ResultsByTime?: { TimePeriod: { Start: string }; Groups?: { Keys: string[]; Metrics: { UnblendedCost: { Amount: string; Unit: string } } }[] }[]; NextPageToken?: string }>(
          "GetCostAndUsage",
          { TimePeriod: { Start: from, End: to }, Granularity: "DAILY", Metrics: ["UnblendedCost"], GroupBy: [{ Type: "TAG", Key: TAG_ENV }], Filter: filter, ...(token ? { NextPageToken: token } : {}) },
        );
        for (const result of page.ResultsByTime ?? []) {
          for (const group of result.Groups ?? []) {
            // `hangar-env$env-1a2b3c` for a tagged resource; `hangar-env$` for one without the tag.
            const envId = group.Keys[0]?.split("$")[1];
            if (!envId || !/^env-[a-z0-9-]+$/.test(envId)) continue;
            const cost = group.Metrics.UnblendedCost;
            // One environment's day can come in more than one group or page: added up, not overwritten.
            const same = days.find((each) => each.envId === envId && each.day === result.TimePeriod.Start);
            if (same) same.amount += Number(cost.Amount) || 0;
            else days.push({ envId, day: result.TimePeriod.Start, amount: Number(cost.Amount) || 0, currency: cost.Unit });
          }
        }
        token = page.NextPageToken;
      } while (token);
      // The forecast runs from today to the first of next month (Cost Explorer refuses a past or empty window),
      // and covers the whole month: what was billed so far plus what is still to come.
      const now = new Date(options.now?.() ?? Date.now());
      const today = now.toISOString().slice(0, 10);
      const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
      let forecast: { month: string; amount: number; currency: string } | undefined;
      {
        const answer = await call<{ Total?: { Amount: string; Unit: string } }>("GetCostForecast", { TimePeriod: { Start: today, End: end }, Metric: "UNBLENDED_COST", Granularity: "MONTHLY", Filter: filter });
        if (answer.Total) forecast = { month: today.slice(0, 7), amount: Number(answer.Total.Amount) || 0, currency: answer.Total.Unit };
      }
      return { days, forecast };
    },
  };
}
