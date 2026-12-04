import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "bun:test";
import { AwsError, awsClient, filters, items, parseXml, signRequest, tagSpecifications, tags, text, verifySignature } from "./index.ts";

const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const EXAMPLE = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };

describe("sigv4", () => {
  it("matches AWS's documented example and verifies its own signatures", () => {
    const url = new URL("https://examplebucket.s3.amazonaws.com/test.txt");
    const headers = signRequest({ method: "GET", url, headers: { Range: "bytes=0-9" }, payloadHash: EMPTY, region: "us-east-1", credentials: EXAMPLE, now: new Date("2013-05-24T00:00:00Z") });
    expect(headers.authorization).toContain("Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    expect(verifySignature({ method: "GET", url, headers, body: "" }, EXAMPLE.secretAccessKey)).toBe(true);
    expect(verifySignature({ method: "GET", url, headers, body: "" }, "wrong")).toBe(false);
    expect(verifySignature({ method: "GET", url, headers, body: "tampered" }, EXAMPLE.secretAccessKey)).toBe(false);
  });
});

describe("xml", () => {
  it("reads EC2's shapes: sets, tags, entities, CDATA", () => {
    const xml = parseXml(`<?xml version="1.0"?><R xmlns="x"><reservationSet><item><instanceId>i-1</instanceId><tagSet><item><key>a&amp;b</key><value><![CDATA[<v>]]></value></item></tagSet></item></reservationSet><empty/></R>`);
    const [first] = items(xml, "reservationSet");
    expect(text(first, "instanceId")).toBe("i-1");
    expect(tags(first)).toEqual({ "a&b": "<v>" });
    expect(text(xml, "empty")).toBe("");
    expect(() => parseXml("<a><b></a>")).toThrow();
  });
  it("builds EC2's list parameters", () => {
    expect(filters({ "tag:hangar-env": ["e1", "e2"] })).toEqual({ "Filter.1.Name": "tag:hangar-env", "Filter.1.Value.1": "e1", "Filter.1.Value.2": "e2" });
    expect(tagSpecifications(["volume"], { k: "v" })).toEqual({ "TagSpecification.1.ResourceType": "volume", "TagSpecification.1.Tag.1.Key": "k", "TagSpecification.1.Tag.1.Value": "v" });
  });
});

describe("client", () => {
  it("signs, retries throttling, and reports AWS's code without its message", async () => {
    let calls = 0;
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c));
      req.on("end", () => {
        calls++;
        const url = new URL(req.url!, `http://${req.headers.host}`);
        const ok = verifySignature({ method: req.method!, url, headers: req.headers as Record<string, string>, body }, EXAMPLE.secretAccessKey);
        seen.push(`${ok} ${req.headers["x-amz-target"] ?? new URLSearchParams(body).get("Action")}`);
        if (calls === 1) return res.writeHead(400).end(`<Response><Errors><Error><Code>RequestLimitExceeded</Code><Message>secret detail</Message></Error></Errors></Response>`);
        if (req.headers["x-amz-target"]) return res.writeHead(400).end(JSON.stringify({ __type: "com.amazon#ParameterNotFound", message: "/hangar/x" }));
        res.writeHead(200).end(`<DescribeRegionsResponse><regionInfo><item><regionName>eu-central-1</regionName></item></regionInfo></DescribeRegionsResponse>`);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = awsClient({ region: "eu-central-1", credentials: () => EXAMPLE, endpoints: { ec2: base, ssm: base }, backoffMs: [1], sleep: async () => undefined });
    const answer = await client.query("ec2", "DescribeRegions");
    expect(text(items(answer, "regionInfo")[0], "regionName")).toBe("eu-central-1");
    const error = await client.json("ssm", "GetParameter", { Name: "/hangar/x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AwsError);
    expect((error as AwsError).code).toBe("ParameterNotFound");
    expect((error as AwsError).message).not.toContain("/hangar/x");
    expect(seen).toEqual(["true DescribeRegions", "true DescribeRegions", "true AmazonSSM.GetParameter"]);
    expect(client.endpoint("iam").host).toBe("iam.amazonaws.com");
    expect(client.endpoint("ec2").host).toBe(`127.0.0.1:${(server.address() as AddressInfo).port}`);
    server.close();
  });

  it("sends a `once` call once: no retry on throttling, a 5xx or a lost connection", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c));
      req.on("end", () => {
        seen.push(String(req.headers["x-amz-target"] ?? new URLSearchParams(body).get("Action")));
        if (req.headers["x-amz-target"]) return res.writeHead(500).end(JSON.stringify({ __type: "InternalServerError" }));
        res.writeHead(400).end(`<Response><Errors><Error><Code>RequestLimitExceeded</Code></Error></Errors></Response>`);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const client = awsClient({ region: "eu-central-1", credentials: () => EXAMPLE, endpoints: { ec2: base, ssm: base }, backoffMs: [1, 1], sleep: async () => undefined });
    await expect(client.query("ec2", "CreateSnapshot", {}, { once: true })).rejects.toMatchObject({ code: "RequestLimitExceeded" });
    await expect(client.json("ssm", "SendCommand", {}, { once: true })).rejects.toMatchObject({ code: "InternalServerError" });
    expect(seen).toEqual(["CreateSnapshot", "AmazonSSM.SendCommand"]);
    // Without `once`, the same calls are retried.
    await client.query("ec2", "DescribeRegions").catch(() => undefined);
    expect(seen.filter((s) => s === "DescribeRegions")).toHaveLength(3);
    server.close();
    let tries = 0;
    const lost = awsClient({ region: "eu-central-1", credentials: () => EXAMPLE, transport: async () => (tries++, Promise.reject(new Error("reset"))), backoffMs: [1, 1], sleep: async () => undefined });
    await expect(lost.json("ssm", "SendCommand", {}, { once: true })).rejects.toMatchObject({ code: "NetworkError" });
    expect(tries).toBe(1);
  });
});
