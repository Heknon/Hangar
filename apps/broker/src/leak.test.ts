import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request, type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import WebSocket, { WebSocketServer } from "ws";
import { IsletError, type ControlOpenInput } from "@islet/protocol";
import { openControl } from "@islet/core";
import { assertionVerifier, startControl, type ControlServer } from "../../../packages/bundle/src/control/server.ts";
import { forgetSecrets, pseudonym, setTelemetryKey } from "@islet/telemetry";
import { capturingLogger, LEAK_PERSONAL, LEAK_SECRETS, leakReport, memoryTracing, otlpCollector, type MemoryTracing } from "@islet/telemetry/testing";
import type { KubeObject } from "@islet/provider-kubernetes";
import { FakeKubeApi } from "../../../providers/kubernetes/src/fake-api.ts";
import type { Db, Queryable } from "./broker/db.ts";
import { loadEncryptionKey, secretBox, sha256Hex } from "./broker/secretbox.ts";
import { Store } from "./broker/store.ts";
import { MAX_ATTEMPTS } from "./broker/webhooks.ts";
import { startFakeIdp, type FakeIdp } from "./fake-idp.ts";
import { inProcessClient, type ProviderClient } from "@islet/provider-kit";
import { startAgent } from "./agent/agent.ts";
import { AgentPolicy } from "./agent/config.ts";
import { AgentState } from "./agent/state.ts";
import { memoryProvider } from "@islet/provider-memory";
import { FakePaddle } from "./billing/paddle-fake.ts";
import { startBroker, type RunningBroker } from "./server.ts";
import type { ProviderKindDefinition } from "./broker/provider-kinds.ts";
import { awsKind } from "./broker/aws-kind.ts";
import { hetznerKind } from "./broker/hetzner-kind.ts";
import { startFakeHcloud, type FakeHcloud } from "@islet/provider-hetzner/testing";
import { startFakeAws, type FakeAws } from "@islet/provider-aws/testing";
import { webIdentityTrust } from "@islet/provider-aws/setup";
import { startFakeKms, type FakeKms } from "@islet/aws/testing";
import { GATEWAY_SECRET, sandboxKind, tempDir, testConfig, testDb, testPolicy, testTemplates, TOKENS } from "./testkit.ts";
import { unusedPort } from "@islet/core/test-ports";

/**
 * The phase 1 leak test. Known secrets and personal data go in through every path the broker, the
 * gateway and a provider log, trace, count or answer: request headers, paths and bodies, stored
 * credentials and the secrets a template resolves, a provider's errors and logs, a sign-in backend's
 * error, a database error, a repo read, background passes (reaper, recovery restarting an environment
 * whose start fails), gateway tokens, a broker restart, and `islet server start --local` run as the person
 * (their user name the instance's user, their home in its data path). The gateway and the provider are processes
 * of their own, so each has only its own redactor state. Spans are exported the production way, in
 * batches after the calls that made them. Nothing may come out of logs, spans or metrics in any form
 * (as written, in another case, URL-encoded, JSON-escaped, or in part); no secret may come out of an
 * API response. Later phases add their paths here.
 *
 * Phase 7 adds cost: estimates (and a price list that fails repeating the spec), the ledger's routes, cost
 * reports, budgets set, reached and capping a create, and an alert whose delivery fails repeating the budget:
 * an amount tied to a person is personal data, as is whose budget it is.
 *
 * Phase 4 adds sign-in (an OIDC code flow and its replays and forgeries, the CLI's ID tokens, invites, local
 * passwords right and wrong, cookie sessions and CSRF), sharing, orgs with their members, retention and
 * offboarding, scoped tokens used inside and outside their scopes, external ticks, the telemetry key, and a
 * gateway someone runs themselves (its registration, check, activity, and its own process's logs).
 *
 * Phase 6a adds snapshot stores (a bucket of the person's own: its test, its save failing in the database
 * repeating its settings, snapshots put into it and refused by it, a snapshot's row failing repeating its key)
 * and a provider of a kind the broker was given as data, whose provider repeats its settings and key in errors.
 *
 * Phase 6b adds AWS (on the fake AWS): the kind's form for the person (their ExternalId), a connection test with a
 * secret AWS refuses and one that makes the person's bucket, a provider and an environment on it, and an instance
 * whose helper refuses every command repeating the provider's secret key, the person's email and the environment's
 * name: the provider logs it twice in the background (a pause that stops the instance anyway, then a resume that fails).
 */

/**
 * The broker's signing key, fixed: its JWK is in every JWKS response and token, and a fresh one each run held a
 * three-letter fixture name now and then (about one run in eighty). The test checks it holds none.
 */
const SIGNING_KEY = {
  crv: "P-256",
  d: "YhwriHVTYkArlkNzEeXahOVLVFKZxEO-eTJJVi0W0l4",
  kty: "EC",
  x: "_XMYVVSyqjGhuKatab-F1mCmO138_nPCXWpBNzcCD0A",
  y: "7WGUSc0b92xQoYlNvJTzDZAmxaXw_UBQLgubMbe-OgU",
  kid: "wM1MRFkY31QxdIWxkhUZbda7Oy3JI_F7Cp8VEfI4F3o",
};

const TOKEN = LEAK_SECRETS.bearer;
/** The same user as an admin, for what only admins may do (checking a shared provider); it contains TOKEN, so it is checked for too. */
const ADMIN = { authorization: `Bearer ${TOKEN}-admin` };
const { email, displayName, username, ldapDn, ipv4, ipv6, repoUrl, environmentName, homePath, userAgent } = LEAK_PERSONAL;
const everything = [...Object.values(LEAK_SECRETS), ...Object.values(LEAK_PERSONAL)].join(" | ");
/**
 * An environment name per scenario, none a prefix of another, so a leak names the path it came from. Names
 * the broker generates are added as they come back. A label value of its own, too.
 */
const NAMES = {
  named: "quill-orchard",
  renamedTo: "harbor-lantern",
  again: "copper-meadow",
  renameDb: "slate-harbor",
  live: "tidal-spruce",
  createFails: "velvet-canyon",
  recreateFails: "amber-quarry",
  resumeFails: "frost-ledger",
  otherOwner: "ghost-owner",
  otherName: "marble-thistle",
  label: "orchid-thesis-label",
  /** Only a recreate's own create carries it: its label, nowhere in the request. */
  recreateLabel: "ember-recreate-tag",
  /** Short names: only the exact-token matcher keeps them out (personal values start at four characters). */
  shortRecreate: "jqw",
  shortLive: "wqx",
  /** A live environment renamed: its provider still says the old name. */
  formerName: "birch-former",
  formerRenamed: "birch-latter",
  /** A short name that only a request path carries, into a database error. */
  shortPath: "kvy",
  /** A user's own provider, which repeats its name in its errors about an environment it runs. */
  userProvider: "spare-cluster-own",
  /** The control runtime: an environment, then what people run, type and send through it, none of it telemetry. */
  controlEnv: "pebble-console",
  argvWord: "zephyr-argv-word",
  envValue: "nimbus-variable-value",
  runCwd: "zephyr-quantum-dir",
  socketWord: "lynx-socket-word",
  shellWord: "kestrel-shell-word",
  tcpWord: "osprey-tcp-bytes",
  rvLongTail: "rvtail-quokka-private",
  rvQuoteCwd: "rvquote-ibis-private",
  rvUniCwd: "rvuni-zéphyr-ünï",
  rvRenamed: "rv-walrus-renamed",
  rvShortCwd: "rvq",
  /** Previews: what a visitor sends an app and the app answers, none of it telemetry. */
  previewPath: "heron-preview-path",
  previewQuery: "marten-preview-query",
  previewBody: "plover-preview-body",
  previewCookie: "wren-preview-cookie",
  previewWsWord: "ibex-preview-socket",
  previewAnswer: "gecko-preview-answer",
  /** A paused environment its provider runs anyway: recovery's repair fails, with no request in flight. */
  drifted: "quartz-drift-pond",
  /** An environment asked for on islet server start --local. */
  local: "quiet-larch-local",
  /** A private image: its organisation and its name, at a registry policy allows. */
  privateOrg: "analytical-lab",
  privateImage: "private-larch-image",
  hubOrg: "quarry-works",
  hubRepo: "secret-ledger-svc",
  portRegistry: "myregbox",
  singleImage: "private-orchid-app",
  digest: "c".repeat(64),
  /** Phase 3: a snapshot's name (the user's word), and a fork's source and its new name. */
  snapshotName: "plover-snapshot-label",
  /** A snapshot named only in a restore's or a fork's `snapshot` field, whose lookup fails repeating it. */
  snapshotRef: "sandpiper-restore-ref",
  forkSource: "puffin-fork-origin",
  forkName: "gannet-fork-copy",
  /** Phase 4: an environment shared with someone, environments made in an org, and names a scoped token may and may not use. */
  shareEnv: "lilac-shared-env",
  orgEnv: "fennel-org-env",
  orgTaken: "sorrel-taken-env",
  /** An org's data stays in the org: a fork of its environment, and a snapshot of it restored into a new one. */
  orgFork: "yarrow-org-fork",
  orgSnapshot: "teasel-org-snapshot",
  tokenEnv: "ci-thistle-env",
  tokenRefused: "tansy-refused-name",
  /** Round 2: an environment behind the person's own gateway, which the broker dials at the address it checked. */
  gwProvider: "gannet-own-gateway",
  gwEnv: "puffin-behind-gateway",
  gwRenamed: "puffin-renamed-behind",
  /** Phase 5: a webhook's URL (its path and query are the person's), one whose insert fails, one at a refused address, and an environment it reports on. */
  webhookPath: "kittiwake-hook-path",
  webhookQuery: "skua-hook-query",
  webhookDbFail: "fulmar-hook-dbfail",
  webhookMeta: "gannetry-metadata-hook",
  webhookEnv: "tern-webhook-env",
  webhookStoredPath: "shearwater-stored-hook",
  webhookStoredQuery: "petrelline-stored-query",
  /** Phase 6a: a bucket of the person's own (its name in Islet, the bucket, its folder), one whose save fails, and a private endpoint refused. */
  storeName: "kelp-bucket-label",
  storeFailName: "kelp-failing-label",
  storeBucket: "otter-private-bucket",
  storePrefix: "lichen-prefix-dir",
  /** A provider of a kind given as data: its name, its region and zone (what the person typed). */
  kindProvider: "sedge-own-sandbox",
  kindRegion: "tamarindgrove-7",
  kindZone: "quillwort-zone-a",
  // Credentials in a list, with no shape a scrubber knows: only registering them stops them.
  kindListKeyA: "lichenmoor-listed-key-4471",
  kindListKeyB: "sorrelbank-listed-key-9902",
  kindEnv: "wren-kind-env",
  /** Phase 6b: an AWS provider, its snapshot bucket and an environment on it (what the person typed). */
  awsProvider: "heron-own-cloud",
  awsBucket: "marram-snapshot-bucket",
  awsEnv: "plover-aws-env",
  /** Phase 6b, keyless: a provider signing in with the broker's identity tokens, and an environment on it. */
  awsKeyless: "sandpiper-keyless-cloud",
  awsKeylessEnv: "dunlin-keyless-env",
  /** Phase 6c: a Hetzner provider, its snapshot bucket, an environment on it and one no location has room for. */
  hzProvider: "puffin-own-hetzner",
  hzBucket: "samphire-snapshot-bucket",
  hzEnv: "gannet-hetzner-env",
  hzFailEnv: "fulmar-roomless-env",
  hzReadOnlyEnv: "skua-readonly-env",
  /** Phase 4b: a network and its members (names people chose), one never made, and an environment moved between providers. */
  network: "kestrel-mesh-net",
  netEnvA: "alder-net-alpha",
  netEnvB: "rowan-net-beta",
  netMissing: "sedge-net-missing",
  moveEnv: "linden-move-env",
  moveFails: "hazel-move-fails",
  /** Phase 7: an environment whose cost is read, one made while estimates fail, an image only a spec check names, and a budget's amount. */
  costEnv: "saffron-costed-env",
  costUnpriced: "nutmeg-unpriced-env",
  costCapped: "clove-capped-env",
  costImage: "cardamom-priced-image",
  costEuro: "mace-euro-env",
  budgetAmount: "0.4817",
} as const;
const generated: Record<string, string> = {};
/** A template's budget too short for the scrubber (it leaves values under four characters alone). */
const SHORT_BUDGET = 7;
/** Ids the control runtime gave (a shell's session): never telemetry. Share links the broker made: secrets. */
const controlIds: Record<string, string> = {};
/** Previews are served at `<envId>--p<port>.<suffix>`; the gateway and the broker route both forms. */
const PREVIEW_SUFFIX = "envs.leak.test";
/** The app a preview reaches, on a port of this machine standing for one inside the environment. */
let previewApp: HttpServer | undefined;
let previewPort = 0;
let previewClosedPort = 0;
let previewAppSaw: IncomingHttpHeaders = {};
/** Requests come from this address, on the socket itself (nothing reads X-Forwarded-For): it must never appear. */
const CLIENT_IP = "127.0.0.77";
const ROOT = join(import.meta.dirname, "..", "..", "..");

const dir = mkdtempSync(join(tmpdir(), "islet-leak-"));
const providerLog = join(dir, "provider.log");
const failStatus = join(dir, "fail-status");
const statusFailed = join(dir, "status-failed");
const failStart = join(dir, "fail-start");
const failCreate = join(dir, "fail-create");
const failPause = join(dir, "fail-pause");
const failSource = join(dir, "fail-source");
const failProbe = join(dir, "fail-probe");
const failConnect = join(dir, "fail-connect");
const failDelete = join(dir, "fail-delete");
const failEstimate = join(dir, "fail-estimate");
const euroEstimate = join(dir, "euro-estimate");
const controlUrl = join(dir, "control-url");
/** The gateway's port, known before the broker starts: the broker dials it for `:run`. */
let gatewayPort = 0;
const brokerLogger = capturingLogger("islet-broker");
const gatewayLines: string[] = [];
const responses: Record<string, string> = {};
let tracing: MemoryTracing;
let collector: Awaited<ReturnType<typeof otlpCollector>>;
let broker: RunningBroker;
let gateway: ChildProcess | undefined;
/** islet server start --local, and its stderr: JSON log lines, and the lines it prints for the person. */
let local: ChildProcess | undefined;
const localLines: string[] = [];
let localToken = "";
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
let gatewayUrl = "";
let control: ControlServer | undefined;
/** The control runtime's own log: it stays inside the environment, and still says nothing of what people run. */
const controlLines: string[] = [];
let metricsText = "";
/** A user's own cluster, whose namespace and service account are names the user chose, and which fails every namespaced call with a 500 naming them. */
let kube: FakeKubeApi;
let kubeUrl = "";
/** A second namespace on it that works, until `breakSpare`: then every call there fails naming the user's provider. */
const SPARE_NS = "spare-ns";
let breakSpare = false;

/** Phase 4's people: the IdP's (the same person as the static token's), a local account, and the root admin. */
const LOCAL_USER = `${username}-local`;
const ORG = `${username}-lab`;
const OIDC_CLIENT_SECRET = "leak-oidc-client-secret-5d2e";
const CRON_SECRET = "leak-cron-tick-secret-8a4b";
let idp: FakeIdp;
/** Secrets the broker mints or is configured with (sessions, CSRF, invites, tokens, OIDC state and codes): never telemetry. */
/** Phase 6c: the person's Hetzner Cloud API token (letters and digits, no shape a scrubber knows) and their Object Storage key. */
const HETZNER_TOKEN = "LeakHetznerToken0123456789abcdefLeakHetznerToken0123456789abcdef";
const HETZNER_S3_SECRET = "leak-hetzner-s3-secret-77e1c0";
const minted: Record<string, string> = { OIDC_CLIENT_SECRET, CRON_SECRET, HETZNER_TOKEN, HETZNER_S3_SECRET };
/** The user ids requests were made as, for the pseudonym check. */
const users = new Set<string>([username]);
/** Response headers per call, for redirects and cookies. */
const heads: Record<string, Record<string, string | string[] | undefined>> = {};
/** A gateway someone runs themselves, as its own process. */
let registered: ChildProcess | undefined;
const registeredLines: string[] = [];
const agentLogger = capturingLogger("islet-agent");

async function userCluster(): Promise<void> {
  kube = new FakeKubeApi();
  kubeUrl = await kube.listen();
  const object = (extra: Record<string, unknown>) => ({ metadata: { name: "x" }, ...extra }) as KubeObject;
  kube.put("/version", object({ gitVersion: "v1.31.2" }));
  kube.put(`/api/v1/namespaces/${environmentName}`, object({}));
  kube.put(`/api/v1/namespaces/${SPARE_NS}`, object({}));
  kube.routes.push(({ method, path }) => {
    if (method === "POST" && path.startsWith("/apis/authentication")) return { status: 201, body: { status: { userInfo: { username: `system:serviceaccount:${environmentName}:${username}` } } } };
    if (method === "POST" && path.startsWith("/apis/authorization")) return { status: 201, body: { status: { allowed: true } } };
    if (breakSpare && path.includes(`/namespaces/${SPARE_NS}/`)) {
      return { status: 500, body: { kind: "Status", status: "Failure", reason: "InternalError", code: 500, message: `the cluster behind ${NAMES.userProvider} is down` } };
    }
    if (path.includes(`/namespaces/${environmentName}/`)) {
      return { status: 500, body: { kind: "Status", status: "Failure", reason: "InternalError", code: 500, message: `cannot create in namespace "${environmentName}" as ${username}` } };
    }
    return undefined;
  });
}

/** One request from CLIENT_IP, with every header a client might send carrying personal data or a secret. Resolves to the JSON body, if any. */
function call(name: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const url = new URL(path, broker.url);
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        localAddress: CLIENT_IP,
        headers: Object.fromEntries(Object.entries({
          authorization: `Bearer ${TOKEN}`,
          "user-agent": userAgent,
          "x-forwarded-for": `${ipv4}, ${ipv6}`,
          traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          // An empty value drops a default (the bearer token, for a cookie or no credentials at all).
          ...headers,
        }).filter(([, value]) => value !== "")),
      },
      (res) => {
        heads[name] = res.headers;
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          responses[name] = `${res.statusCode} ${JSON.stringify(res.headers)} ${text}`;
          try {
            resolve(JSON.parse(text) as Record<string, unknown>);
          } catch {
            resolve({});
          }
        });
      },
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** A template whose secret has no recognisable shape and a name no pattern knows: only the broker's scoped secrets stop it. */
const templates = new Map([...testTemplates(), ["notes", { name: "notes", spec: { image: "registry.internal/base:1", customizations: { islet: { secrets: ["motd"] } } } }]]);
const policy = testPolicy({ running: 20, total: 30 });
policy.secrets.motd = { from: "user:motd", allow: ["*"] };
// The image shapes the leak cases use: a Docker Hub repository, a registry with a port, single names.
policy.images.allow.push(`${NAMES.hubOrg}/**`, `${NAMES.portRegistry}:5999/**`, `${NAMES.singleImage}*`);
// Snapshots on, so environments can be archived (the store itself is unreachable).
policy.snapshots.enabled = true;
/** The broker's clock runs ahead by this much: an archive's wait for its snapshot can run out. */
let skew = 0;

/** A database whose error for one credential repeats the row's values, as Postgres's details do. */
function leakyDb(db: Db): Db {
  // Inside a transaction too: a named snapshot goes in under its owner's quota lock.
  return { ...db, query: leaky(db), transaction: (fn) => db.transaction((tx) => fn({ query: leaky(tx) })) };
}

function leaky(db: Queryable): Queryable["query"] {
  return (text, params) =>
    (/insert into credentials/.test(text) && params?.includes(environmentName)) ||
    // A rename, and looking up someone else's owner/name, fail the same way: the error repeats the new name, the owner and the name apart.
    (/update environments set former_names/.test(text) && params?.includes(NAMES.renameDb)) ||
    (/where owner = \$1 and name = \$2/.test(text) && (params?.includes(NAMES.otherName) || params?.includes(NAMES.shortPath))) ||
    // A named snapshot whose insert fails, the error repeating the row (its name).
    (/insert into snapshots/.test(text) && params?.includes(NAMES.snapshotName)) ||
    // Looking one up by the name a restore or a fork gave fails the same way.
    (/from snapshots where env_id = \$1 and \(id = \$2 or name = \$2\)/.test(text) && params?.includes(NAMES.snapshotRef)) ||
    // A webhook whose insert fails, the error repeating the row (its URL).
    (/insert into webhooks/.test(text) && params?.some((param) => typeof param === "string" && param.includes(NAMES.webhookDbFail)))
      ? Promise.reject(new Error(`could not store ${params!.filter((param) => typeof param === "string" && param.length < 64).join(" / ")}`))
      : // A bucket's save, and a snapshot's row in a bucket, fail repeating every value: settings, endpoint, key, store.
        (/insert into snapshot_stores/.test(text) && params?.includes(NAMES.storeFailName)) ||
        (/update snapshot_stores/.test(text) && params?.some((param) => typeof param === "string" && param.includes(FAIL_REGION))) || (/insert into snapshots/.test(text) && failBucketRow && params?.some((param) => typeof param === "string" && param.startsWith("bucket:")))
        ? Promise.reject(new Error(`could not store ${JSON.stringify(params)}`))
        : db.query(text, params);
}

/** Phase 6a: a bucket's update to this region fails in the database, repeating every value. */
const FAIL_REGION = "eu-leak-fail-9";
/** Phase 6a: a snapshot's row in a bucket fails in the database while set. */
let failBucketRow = false;
/** Phase 6a: the given kind's provider fails every create, repeating its settings and key, while set. */
let failKindCreate = false;
/** Phase 6a: the given kind's define throws a plain error repeating its input and its credentials, while set. */
let throwKindDefine = false;
/** Phase 6a: each environment's credential, from the given kind's create. */
const kindTokens = new Map<string, string>();
/**
 * A provider kind the broker is given as data (next.md section 9): sandboxKind, whose key is a secret with no
 * shape, and whose provider, when told to, fails repeating the region, the zones and the key it was set up with.
 */
function leakKind(): ProviderKindDefinition {
  const base = sandboxKind({ key: LEAK_SECRETS.secretValue, onCreate: (envId, token) => void (token && kindTokens.set(envId, token)) });
  return {
    ...base,
    // Credentials in a list too.
    view: { ...base.view, fields: [...base.view.fields, { key: "auth.keys", label: "Keys", type: "list" }] },
    define(input, auth, ctx, owner) {
      if (throwKindDefine) throw new Error(`cannot use keys ${JSON.stringify(auth)} in ${String(input.region)} ${JSON.stringify(input.zones)}`);
      return base.define(input, auth, ctx, owner);
    },
    provider(row, ctx) {
      const inner = base.provider(row, ctx);
      return {
        ...inner,
        async create(request) {
          if (failKindCreate) throw new IsletError("backend_unavailable", `sandbox ${String(row.settings.region)} (${String(row.settings.zones)}) refused key ${String(row.auth.accessKey)}`);
          return inner.create(request);
        },
      };
    },
  };
}

/**
 * Phase 6a: an S3-compatible server on loopback. Answering `deny`, it refuses every call the way S3 does,
 * its error repeating the bucket, the key and the access key id.
 */
const s3Objects = new Map<string, Buffer>();
let s3Deny = false;
/** Phase 6b: the fake AWS, its base keys the leak fixtures. */
let awsFake: FakeAws;
/** Phase 6b: the identity issuer's signing key in a fake KMS, reached with the leak fixtures' keys. */
let kmsFake: FakeKms;
/** Phase 6c: the fake Hetzner Cloud, the person's token its own. */
let hzFake: FakeHcloud;
/** Refuses only deletes: an archive put, its row failed, then its delete refused, stays in the bucket. */
let s3DenyDelete = false;
const s3Server = createHttpServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://s3").pathname);
    if (s3Deny || (s3DenyDelete && req.method === "DELETE")) {
      const akid = /Credential=([^/]+)/.exec(String(req.headers.authorization))?.[1] ?? "";
      res.writeHead(403, { "content-type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied to ${path} for ${akid}</Message><Resource>${path}</Resource><AWSAccessKeyId>${akid}</AWSAccessKeyId></Error>`);
      return;
    }
    if (req.method === "PUT") (s3Objects.set(path, Buffer.concat(chunks)), res.writeHead(200).end());
    else if (req.method === "GET") s3Objects.has(path) ? res.writeHead(200).end(s3Objects.get(path)) : res.writeHead(404, { "content-type": "application/xml" }).end(`<Error><Code>NoSuchKey</Code><Key>${path}</Key></Error>`);
    else if (req.method === "DELETE") (s3Objects.delete(path), res.writeHead(204).end());
    else res.writeHead(405).end();
  });
});

/** Phase 6a's paths: a bucket of the person's own, and a provider of a kind given as data. */
async function phaseStorage(): Promise<void> {
  await new Promise<void>((resolve) => s3Server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(s3Server.address() as { port: number }).port}`;
  const bucket = { endpoint, region: "eu-leak-1", bucket: NAMES.storeBucket, prefix: `${NAMES.storePrefix}/`, accessKeyId: LEAK_SECRETS.awsAccessKeyId, secretAccessKey: LEAK_SECRETS.awsSecretAccessKey };
  // A private address broker.yaml does not allow, then a bucket that refuses the keys: each step says why, naming neither.
  await call("store-test-private", "POST", "/v1/stores:test", { ...bucket, name: NAMES.storeName, endpoint: "http://10.255.0.9:9000" });
  s3Deny = true;
  await call("store-test-denied", "POST", "/v1/stores:test", { ...bucket, name: NAMES.storeName });
  s3Deny = false;
  // Saving one fails in the database, its error repeating the bucket, the endpoint and the folder.
  await call("store-create-db-error", "POST", "/v1/stores", { ...bucket, name: NAMES.storeFailName });
  await call("store-create", "POST", "/v1/stores", { ...bucket, name: NAMES.storeName });
  await call("store-create-again", "POST", "/v1/stores", { ...bucket, name: `${NAMES.storeName}-two` });
  await call("store-list", "GET", "/v1/stores");

  // A provider of the given kind: a test with the wrong key (its answer names the region), then one that works.
  const kind = { name: NAMES.kindProvider, kind: "sandbox", region: NAMES.kindRegion, zones: [NAMES.kindZone] };
  await call("kind-provider-test-refused", "POST", "/v1/providers:test", { ...kind, auth: { accessKey: LEAK_SECRETS.googleOauth } });
  // A define that throws a plain error naming list credentials and a value nested in a list: each was registered first.
  throwKindDefine = true;
  await call("kind-define-throws", "POST", "/v1/providers:test", { ...kind, auth: { accessKey: LEAK_SECRETS.secretValue, keys: [NAMES.kindListKeyA, NAMES.kindListKeyB] } });
  throwKindDefine = false;
  await call("kind-provider", "POST", "/v1/providers", { ...kind, auth: { accessKey: LEAK_SECRETS.secretValue } });
  await call("kind-providers", "GET", "/v1/providers");
  const envId = String((await call("kind-env", "POST", "/v1/environments", { template: "default", provider: NAMES.kindProvider, name: NAMES.kindEnv })).envId ?? "");
  failKindCreate = true;
  await call("kind-env-create-fails", "POST", "/v1/environments", { template: "default", provider: NAMES.kindProvider });
  failKindCreate = false;

  // Its environment's snapshots go to the bucket; then the bucket refuses them, then a row in it fails in the database.
  const token = kindTokens.get(envId) ?? "";
  remember("kindEnvToken", token);
  const asEnv = { authorization: `Bearer ${token}` };
  const uploaded = String((await call("store-upload", "PUT", "/v1/environment/snapshot?reason=periodic", `${email} state`, asEnv)).id ?? "");
  s3Deny = true;
  await call("store-upload-denied", "PUT", "/v1/environment/snapshot?reason=periodic", `${email} state`, asEnv);
  s3Deny = false;
  failBucketRow = true;
  await call("store-upload-db-error", "PUT", "/v1/environment/snapshot?reason=periodic", `${email} state`, asEnv);
  // And its archive cannot be taken back: logged, with ids only.
  s3DenyDelete = true;
  await call("store-upload-orphan", "PUT", "/v1/environment/snapshot?reason=periodic", `${email} state`, asEnv);
  s3DenyDelete = false;
  if (!brokerLogger.text().includes("could not be deleted after its record failed")) throw new Error("an archive left behind was not logged");
  failBucketRow = false;
  await call("storage-usage", "GET", "/v1/storage?sort=name");
  await call("storage-usage-bad-sort", "GET", `/v1/storage?sort=${encodeURIComponent(email)}`);
  await call("store-delete-holding", "DELETE", `/v1/stores/${NAMES.storeName}`);
  await call("store-delete-unknown", "DELETE", `/v1/stores/${NAMES.storeName}-gone`);
  // Its keys rotated: an update the bucket refuses changes nothing; one failing in the database; then one that works.
  const rotated = { accessKeyId: LEAK_SECRETS.awsAccessKeyId, secretAccessKey: LEAK_SECRETS.awsSecretAccessKey };
  s3Deny = true;
  await call("store-update-denied", "PATCH", `/v1/stores/${NAMES.storeName}`, rotated);
  // Deleting a snapshot the bucket refuses keeps it, marked, and says so in the log (ids only).
  await call("snapshot-delete-denied", "DELETE", `/v1/snapshots/${uploaded}`);
  // Kept as unreachable: its owner may forget it.
  await call("snapshot-forget", "DELETE", `/v1/snapshots/${uploaded}?forget=true`);
  s3Deny = false;
  await call("store-update-db-error", "PATCH", `/v1/stores/${NAMES.storeName}`, { ...rotated, region: FAIL_REGION });
  await call("store-update", "PATCH", `/v1/stores/${NAMES.storeName}`, rotated);
  // Storage a page at a time, and a cursor that is not one.
  const page = await call("storage-usage-page", "GET", "/v1/storage?sort=name&limit=1");
  if (typeof page.nextCursor === "string") await call("storage-usage-next", "GET", `/v1/storage?sort=name&limit=1&cursor=${encodeURIComponent(page.nextCursor)}`);
  await call("storage-usage-bad-cursor", "GET", `/v1/storage?cursor=${encodeURIComponent(Buffer.from(JSON.stringify({ s: email })).toString("base64url"))}`);
}

/** Phase 6b's paths: an AWS provider of the person's own, on the fake AWS. */
async function phaseAws(): Promise<void> {
  const kinds = (await call("aws-kinds", "GET", "/v1/provider-kinds")) as { items?: { kind: string; fields: { key: string; default?: unknown }[] }[] };
  const externalId = String(kinds.items?.find((k) => k.kind === "aws")?.fields.find((f) => f.key === "externalId")?.default ?? "");
  awsFake.externalId = externalId;
  const aws = { name: NAMES.awsProvider, kind: "aws", roleArn: awsFake.roleArn, externalId, region: awsFake.region, snapshotBucket: NAMES.awsBucket, createBucket: true };
  const keys = { method: "accessKey", accessKeyId: LEAK_SECRETS.awsAccessKeyId, secretAccessKey: LEAK_SECRETS.awsSecretAccessKey };
  // A secret AWS refuses, then the right one: the test makes the person's bucket.
  await call("aws-test-refused", "POST", "/v1/providers:test", { ...aws, auth: { ...keys, secretAccessKey: LEAK_SECRETS.secretValue } });
  await call("aws-test", "POST", "/v1/providers:test", { ...aws, auth: keys });
  await call("aws-provider", "POST", "/v1/providers", { ...aws, auth: keys });
  const envId = String((await call("aws-env", "POST", "/v1/environments", { template: "default", provider: NAMES.awsProvider, name: NAMES.awsEnv })).envId ?? "");
  const until = async (name: string, states: string[]) => {
    for (let i = 0; i < 300; i++) {
      if (states.includes(String((await call(name, "GET", `/v1/environments/${envId}`)).state))) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  await until("aws-env-ready", ["ready"]);
  // The instance's helper refuses every command, repeating the provider's key, the person's email and the environment's name.
  awsFake.instanceRefuses = `cannot run for ${email} in ${NAMES.awsEnv} with ${LEAK_SECRETS.awsSecretAccessKey}`;
  await call("aws-env-pause", "POST", `/v1/environments/${envId}:pause`, {});
  await until("aws-env-paused", ["paused"]);
  await call("aws-env-resume", "POST", `/v1/environments/${envId}:resume`, {});
  await until("aws-env-resume-failed", ["failed"]);
  awsFake.instanceRefuses = undefined;
  await call("aws-env-delete", "DELETE", `/v1/environments/${envId}`);
  await call("aws-provider-delete", "DELETE", `/v1/providers/${NAMES.awsProvider}`);

  // Keyless: the person's role trusts the broker's issuer (its key in KMS) for their subject alone. STS fetches the
  // issuer's discovery and keys from the broker.
  const issuer = broker.broker.identity.issuer;
  const host = issuer.replace(/^https?:\/\//, "");
  const trustFor = (id: string) => webIdentityTrust({ federated: `arn:aws:iam::123456789012:oidc-provider/${host}`, host, externalId: id });
  awsFake.webIdentity = { providers: [{ url: host, clientIds: ["sts.amazonaws.com"] }], trust: trustFor(externalId), fetch: (url) => fetch(url.replace(issuer, broker.url)) };
  const keyless = { ...aws, name: NAMES.awsKeyless, auth: { method: "identity" } };
  await call("aws-keyless-test", "POST", "/v1/providers:test", keyless);
  await call("aws-keyless-provider", "POST", "/v1/providers", keyless);
  const keylessId = String((await call("aws-keyless-env", "POST", "/v1/environments", { template: "default", provider: NAMES.awsKeyless, name: NAMES.awsKeylessEnv })).envId ?? "");
  for (let i = 0; i < 300 && (await call("aws-keyless-env-ready", "GET", `/v1/environments/${keylessId}`)).state !== "ready"; i++) await new Promise((r) => setTimeout(r, 50));
  await call("aws-keyless-env-delete", "DELETE", `/v1/environments/${keylessId}`);
  // A role made for someone else: STS refuses the person's token, and the test says which subject the role must pin.
  awsFake.webIdentity = { ...awsFake.webIdentity, trust: trustFor(`islet-${"0".repeat(32)}`) };
  await call("aws-keyless-refused", "POST", "/v1/providers:test", keyless);
  // KMS refuses to sign: the test fails without a token.
  kmsFake.denied = true;
  await call("aws-keyless-kms-denied", "POST", "/v1/providers:test", keyless);
  kmsFake.denied = false;
  await call("aws-keyless-provider-delete", "DELETE", `/v1/providers/${NAMES.awsKeyless}`);
  // Every token STS was shown, and its signature alone: never telemetry.
  awsFake.webIdentityCalls.forEach((c, i) => {
    remember(`awsWebIdentityToken${i}`, c.token);
    remember(`awsWebIdentitySignature${i}`, c.token.split(".")[2]);
  });
}

/**
 * Phase 6c's paths: a Hetzner Cloud provider of the person's own. Hetzner's error text repeats the token, the
 * person's email and the environment's name; the server's engine refuses commands saying the same over SSH. None
 * of it may reach a log, a span, a metric or an answer.
 */
async function phaseHetzner(): Promise<void> {
  await call("hz-kinds", "GET", "/v1/provider-kinds");
  const hz = { name: NAMES.hzProvider, kind: "hetzner", allowFrom: ["127.0.0.1/32"] };
  const echo = `for ${email} in ${NAMES.hzEnv} with ${HETZNER_TOKEN} and ${HETZNER_S3_SECRET}`;
  hzFake.errorEcho = echo;
  // A token Hetzner refuses (its answer echoing the right one), then the right one.
  await call("hz-test-refused", "POST", "/v1/providers:test", { ...hz, auth: { token: `${HETZNER_TOKEN.slice(0, -4)}0000` } });
  await call("hz-test", "POST", "/v1/providers:test", { ...hz, auth: { token: HETZNER_TOKEN } });
  hzFake.errorEcho = undefined;
  const auth = { token: HETZNER_TOKEN, s3AccessKeyId: "HZLEAKS3ACCESSKEY001", s3SecretAccessKey: HETZNER_S3_SECRET };
  await call("hz-provider", "POST", "/v1/providers", { ...hz, auth, snapshotBucket: NAMES.hzBucket });
  const envId = String((await call("hz-env", "POST", "/v1/environments", { template: "default", provider: NAMES.hzProvider, name: NAMES.hzEnv })).envId ?? "");
  const until = async (name: string, id: string, states: string[]) => {
    for (let i = 0; i < 400; i++) {
      if (states.includes(String((await call(name, "GET", `/v1/environments/${id}`)).state))) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  await until("hz-env-ready", envId, ["ready", "failed"]);
  // The server's engine refuses every command over SSH, repeating the token, the person's email and the name.
  hzFake.refuse(`cannot run ${echo}`);
  await call("hz-env-pause", "POST", `/v1/environments/${envId}:pause`, {});
  await until("hz-env-paused", envId, ["paused", "failed"]);
  await call("hz-env-resume", "POST", `/v1/environments/${envId}:resume`, {});
  await until("hz-env-resume-failed", envId, ["failed", "ready"]);
  hzFake.refuse(undefined);
  // No location has room, and every refusal Hetzner sends repeats the secrets.
  hzFake.errorEcho = echo;
  for (const location of ["fsn1", "nbg1", "hel1"]) hzFake.noCapacityIn.add(location);
  const failId = String((await call("hz-fail-env", "POST", "/v1/environments", { template: "default", provider: NAMES.hzProvider, name: NAMES.hzFailEnv })).envId ?? "");
  await until("hz-fail-env-failed", failId, ["failed", "ready"]);
  hzFake.noCapacityIn.clear();
  // The token turns read-only: a refusal no step maps to a reason of its own, its text repeating the secrets.
  hzFake.readOnly = true;
  const readOnlyId = String((await call("hz-readonly-env", "POST", "/v1/environments", { template: "default", provider: NAMES.hzProvider, name: NAMES.hzReadOnlyEnv })).envId ?? "");
  if (readOnlyId) await until("hz-readonly-env-failed", readOnlyId, ["failed", "ready"]);
  hzFake.readOnly = false;
  hzFake.errorEcho = undefined;
  if (readOnlyId) await call("hz-readonly-env-delete", "DELETE", `/v1/environments/${readOnlyId}`);
  await call("hz-fail-env-delete", "DELETE", `/v1/environments/${failId}`);
  await call("hz-env-delete", "DELETE", `/v1/environments/${envId}`);
  for (let i = 0; i < 200 && [...hzFake.volumes.values()].length; i++) await new Promise((r) => setTimeout(r, 50));
  await call("hz-provider-delete", "DELETE", `/v1/providers/${NAMES.hzProvider}`);
}

function start(db: Db) {
  return startBroker(
    testConfig(join(dir, "data"), {
      gatewayUrl: `http://127.0.0.1:${gatewayPort}`,
      // Previews on hostnames of their own, so share links can be made; the broker reaches the gateway at its path form.
      gatewayHostSuffix: PREVIEW_SUFFIX,
      gatewayInternalUrl: `http://127.0.0.1:${gatewayPort}`,
      // The workload identity issuer's key in KMS (phase 6b): every token, environments' and providers', is KMS's.
      identitySigning: { kms: { keyArn: kmsFake.keyArn, endpoint: kmsFake.url, allowPrivate: ["127.0.0.1/32"] } },
      auth: {
        tokens: { [TOKEN]: { user: username, name: displayName }, [`${TOKEN}-admin`]: { user: username, name: displayName, admin: true }, [TOKENS.root]: { user: "root", admin: true } },
        providers: [
          { kind: "oidc", id: "idp", label: "Example IdP", issuer: idp.issuer, clientId: "islet-console", clientSecret: OIDC_CLIENT_SECRET, cliClientId: "islet-cli" },
          { kind: "password", label: "Islet account" },
        ],
      },
      telemetry: { environmentEndpoint: "http://otel.internal:4318", metrics: { listen: { host: "127.0.0.1", port: 0 } } },
      // The gateway the person runs listens on loopback, which broker.yaml must allow by name.
      gateways: { allowPrivate: ["127.0.0.1/32"] },
      // The person's webhook receiver listens on loopback too; one event failing every attempt pauses a webhook.
      webhooks: { allowPrivate: ["127.0.0.1/32"], disableAfterFailedEvents: 1 },
      userProviders: { enabled: true, allowInsecureTls: true, bundleImage: "registry.internal/bundle:1", networkProfiles: { restricted: { egress: [] } } },
      // Buckets of people's own may be on loopback here (the S3 server phase 6a runs), as broker.yaml must allow by name.
      snapshots: { store: { kind: "s3", endpoint: "http://127.0.0.1:9", bucket: "snapshots" }, stores: { allowPrivate: ["127.0.0.1/32"] } },
      providers: {
        leaky: {
          cli: [process.execPath, join(import.meta.dirname, "leak-fixtures", "provider.ts")],
          env: {
            ISLET_MEMORY_STATE: join(dir, "memory.json"),
            LEAK_LOG: providerLog,
            LEAK_NAMES: join(dir, "names.json"),
            LEAK_FAIL_STATUS: failStatus,
            LEAK_STATUS_FAILED: statusFailed,
            LEAK_FAIL_START: failStart,
            LEAK_FAIL_CREATE: failCreate,
            LEAK_FAIL_PAUSE: failPause,
            LEAK_FAIL_DELETE: failDelete,
            LEAK_FAIL_SOURCE: failSource,
            LEAK_FAIL_PROBE: failProbe,
            LEAK_FAIL_CONNECT: failConnect,
            LEAK_FAIL_ESTIMATE: failEstimate,
            LEAK_EURO_ESTIMATE: euroEstimate,
            LEAK_CONTROL_URL: controlUrl,
            OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
          },
        },
        // Phase 4b: a second backend to move environments to, failing as the first does.
        leakyb: {
          cli: [process.execPath, join(import.meta.dirname, "leak-fixtures", "provider.ts")],
          env: {
            ISLET_MEMORY_STATE: join(dir, "memory-b.json"),
            LEAK_LOG: providerLog,
            LEAK_NAMES: join(dir, "names.json"),
            LEAK_FAIL_CREATE: failCreate,
            LEAK_FAIL_DELETE: failDelete,
            OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
          },
        },
      },
    }),
    {
      db: leakyDb(db),
      providerKinds: [
        leakKind(),
        awsKind({ endpoints: awsFake.endpoints, allowPrivate: ["127.0.0.1/32"], tuning: { pollMs: 10, bootTimeoutMs: 20_000, commandTimeoutMs: 20_000, detachTimeoutMs: 5_000, livePricing: false } }),
        hetznerKind({ endpoint: hzFake.url, allowPrivate: ["127.0.0.1/32"], tuning: { pollMs: 10, bootTimeoutMs: 20_000, commandTimeoutMs: 20_000, detachTimeoutMs: 5_000, listCacheMs: 0, sshBin: hzFake.sshBin, stateDir: join(dir, "hz"), livePricing: false } }),
      ],
      policy,
      templates,
      // A sign-in backend whose error repeats what it was given, password included.
      passwordBackend: {
        async verify(user: string, password: string) {
          throw new Error(`bind for ${user} rejected ${password}`);
        },
      } as never,
      reaper: false,
      failureFloorMs: 0,
      now: () => Date.now() + skew,
      logger: brokerLogger,
      // A webhook receiver that refuses the alert, repeating it (whose budget, how much) in its answer.
      budgetNotifier: async (alert) => {
        throw new Error(`https://hooks.example.org/${alert.budget.subject} answered 400 to ${JSON.stringify(alert)}`);
      },
      env: { ...process.env, AWS_ACCESS_KEY_ID: LEAK_SECRETS.awsAccessKeyId, AWS_SECRET_ACCESS_KEY: LEAK_SECRETS.awsSecretAccessKey, ISLET_KMS_ACCESS_KEY_ID: LEAK_SECRETS.awsAccessKeyId, ISLET_KMS_SECRET_ACCESS_KEY: LEAK_SECRETS.awsSecretAccessKey, CRON_SECRET },
      repoReader: {
        async read({ url }) {
          throw new IsletError("backend_unavailable", `cannot read ${url} into ${homePath} for ${email} (${ldapDn}) with Bearer ${LEAK_SECRETS.githubToken}`);
        },
      },
    },
  );
}

/** A cookie the named call set, or "". */
function cookieOf(name: string, cookie: string): string {
  for (const header of [heads[name]?.["set-cookie"] ?? []].flat()) {
    const pair = header.split(";")[0]!;
    if (pair.slice(0, pair.indexOf("=")) === cookie) return pair.slice(pair.indexOf("=") + 1);
  }
  return "";
}
const remember = (key: string, value: unknown) => {
  if (typeof value === "string" && value) minted[key] = value;
};

/**
 * Phase 4b's paths: a network named by the person, its members' control runtimes' calls with their own
 * credentials (a key, the network's view with peer tokens, paths whose reasons repeat an address and an email, a
 * peer whose provider fails its connect repeating the record), workload identity tokens for an audience that
 * names the person, and moves between two backends, one failing.
 */
async function phaseFourB(): Promise<void> {
  const path = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;
  const idOf = (body: Record<string, unknown>) => String(body.envId);
  const credential = async (envId: string, key: string) => {
    const token = `islv_${key}${"x".repeat(32)}`.slice(0, 47);
    await broker.broker.store.setEnvToken(envId, sha256Hex(token));
    remember(key, token);
    return { authorization: `Bearer ${token}` };
  };
  const a = idOf(await call("net-env-a", "POST", "/v1/environments", { template: "default", name: NAMES.netEnvA }));
  const b = idOf(await call("net-env-b", "POST", "/v1/environments", { template: "default", name: NAMES.netEnvB }));
  await call("net-create", "POST", "/v1/networks", { name: NAMES.network });
  await call("net-create-taken", "POST", "/v1/networks", { name: NAMES.network });
  await call("net-add-a", "POST", `/v1/networks/${NAMES.network}/members`, { env: NAMES.netEnvA });
  await call("net-add-b", "POST", `/v1/networks/${encodeURIComponent(NAMES.network)}/members`, { env: `${username}/${NAMES.netEnvB}` });
  await call("net-add-missing", "POST", `/v1/networks/${NAMES.network}/members`, { env: NAMES.netMissing });
  await call("net-get-missing", "GET", `/v1/networks/${NAMES.netMissing}`);
  await call("net-publish", "POST", path(NAMES.netEnvB, "/network-ports"), { port: 5432 });
  await call("net-unpublish-missing", "DELETE", path(NAMES.netEnvB, "/network-ports/6543"));
  const envA = await credential(a, "netCredentialA");
  const envB = await credential(b, "netCredentialB");
  await call("net-join-a", "PUT", "/v1/environment/network", { key: Buffer.alloc(32, 7).toString("base64url"), names: "hosts" }, envA);
  await call("net-join-b", "PUT", "/v1/environment/network", { key: Buffer.alloc(32, 8).toString("base64url"), names: "file" }, envB);
  await call("net-join-bad", "PUT", "/v1/environment/network", { key: `${email} ${ipv4}`, names: "hosts" }, envB);
  const view = await call("net-view-a", "GET", "/v1/environment/network", undefined, envA);
  const peer = (view.peers as { relay?: { token: string } }[] | undefined)?.[0];
  remember("peerToken", peer?.relay?.token);
  // The dialing side's reasons are its own words: an address and whatever else it saw.
  await call("net-paths", "POST", "/v1/environment/network/paths", { items: [{ envId: b, path: "relay", latencyMs: 12, reason: `direct ws://${ipv4}:7022 refused for ${email}` }] }, envA);
  await call("net-status", "GET", `/v1/networks/${NAMES.network}`);
  await call("net-list", "GET", "/v1/networks");
  // The peer's provider fails its connect, repeating its record: logged, never with the names.
  writeFileSync(failConnect, "");
  await call("net-view-connect-fails", "GET", "/v1/environment/network", undefined, envB);
  rmSync(failConnect);
  // Workload identity: discovery, keys, and tokens for an audience that names the person.
  await call("identity-discovery", "GET", "/.well-known/openid-configuration", undefined, { authorization: "" });
  await call("identity-jwks", "GET", "/.well-known/identity-jwks.json", undefined, { authorization: "" });
  const minted4b = await call("identity-token", "POST", "/v1/environment/identity-token", { audience: `https://${username}.example/${environmentName}` }, envA);
  remember("identityToken", minted4b.token);
  await call("identity-token-bad", "POST", "/v1/environment/identity-token", { audience: `${email} ${displayName}` }, envA);
  await call("identity-token-user", "POST", "/v1/environment/identity-token", {});
  await call("net-remove-b", "DELETE", `/v1/networks/${NAMES.network}/members/${NAMES.netEnvB}`);
  await call("net-remove-again", "DELETE", `/v1/networks/${NAMES.network}/members/${NAMES.netEnvB}`);
  await call("net-delete", "DELETE", `/v1/networks/${NAMES.network}`);

  // Move: refused onto a provider named after the person, onto its own provider, then failing at the target
  // (whose create repeats the request: its name, its secrets), then done; each from its newest snapshot.
  const mover = idOf(await call("move-env", "POST", "/v1/environments", { template: "default", name: NAMES.moveEnv, labels: { task: NAMES.label } }));
  const failing = idOf(await call("move-fails-env", "POST", "/v1/environments", { template: "default", name: NAMES.moveFails, labels: { task: NAMES.label } }));
  for (const [envId, key] of [[mover, "move"], [failing, "move-fails"]] as const) {
    await call(`${key}-pause`, "POST", path(envId, ":pause"), {});
    await broker.broker.store.insertSnapshot({ id: `snap-leak${key.replace("-", "")}`, envId, owner: username, key: `k-${key}`, size: 1, reason: "pause", createdAt: new Date().toISOString() });
  }
  await call("move-unknown-provider", "POST", path(NAMES.moveEnv, ":move"), { provider: `${username}-cloud` });
  await call("move-same-provider", "POST", path(NAMES.moveEnv, ":move"), { provider: "leaky" });
  await call("move-dry-run", "POST", path(NAMES.moveEnv, ":move"), { provider: "leakyb", dryRun: true });
  // The target fails, and its copy will not go either: the rollback records it, and recovery deletes it.
  writeFileSync(failCreate, "");
  writeFileSync(failDelete, "");
  await call("move-target-fails", "POST", path(NAMES.moveFails, ":move"), { provider: "leakyb" });
  await call("move-target-left", "GET", path(NAMES.moveFails));
  rmSync(failCreate);
  rmSync(failDelete);
  // Moved, but its old copy's delete fails, repeating its record: kept as a problem, retried by recovery.
  writeFileSync(failDelete, "");
  await call("move", "POST", path(NAMES.moveEnv, ":move"), { provider: "leakyb" });
  await call("move-after", "GET", path(NAMES.moveEnv));
  // A move to where it is now is refused as such; a move back to the old copy's provider says it waits.
  await call("move-again-refused", "POST", path(NAMES.moveEnv, ":move"), { provider: "leakyb" });
  await call("move-back-refused", "POST", path(NAMES.moveEnv, ":move"), { provider: "leaky" });
  rmSync(failDelete);
  // A move a broker left unfinished: one whose source provider is gone (named after the person), which recovery
  // cannot settle; then one whose target never got it, rolled back by the next change that takes the lease.
  const store = broker.broker.store;
  const row = (await store.getEnv(failing))!;
  const record = { phase: "creating" as const, since: new Date().toISOString(), target: { scope: "shared" as const, owner: "", name: "leakyb" }, spec: row.spec, specHash: row.specHash, state: row.state, running: false };
  await store.setMove(failing, { ...record, source: { scope: "shared", owner: "", name: `${username}-gone` } });
  await broker.broker.recover();
  // An old copy on that provider, which is not configured any more: noted missing, then (missing for longer than
  // policy.moves.abandonAfter) abandoned, so the environment moves again; one on a user's own provider tells them.
  await store.setMove(failing, { ...record, phase: "source_delete", source: { scope: "shared", owner: "", name: `${username}-gone` } });
  await broker.broker.recover();
  const longAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
  await store.setMove(failing, { ...record, phase: "source_delete", missingSince: longAgo, source: { scope: "shared", owner: "", name: `${username}-gone` } });
  await broker.broker.recover();
  await store.setMove(failing, { ...record, phase: "target_delete", targetLeft: true, missingSince: longAgo, source: { scope: "shared", owner: "", name: "leaky" }, target: { scope: "user", owner: username, name: `${username}-cloud` } });
  await broker.broker.recover();
  await store.setProvider(failing, { scope: "shared", owner: "", name: "leakyb" }, row.spec, row.specHash);
  await store.setMove(failing, { ...record, source: { scope: "shared", owner: "", name: "leaky" } });
  await call("move-settle-view", "GET", path(NAMES.moveFails));
  await call("move-settle", "POST", path(NAMES.moveFails, ":pause"), {});
  await call("move-settle-after", "GET", path(NAMES.moveFails));
}

/** Phase 7's paths: estimates, the ledger, cost reports and budgets, on the restarted broker. */
async function phaseSeven(): Promise<void> {
  const path = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;
  const cron = { authorization: `Bearer ${CRON_SECRET}` };
  const made = await call("cost-create", "POST", "/v1/environments", { template: "default", name: NAMES.costEnv, labels: { task: NAMES.label } });
  await call("cost-env", "GET", path(NAMES.costEnv, "/cost"));
  await call("cost-get", "GET", path(NAMES.costEnv));
  await call("cost-pause", "POST", path(NAMES.costEnv, ":pause"), {});
  await call("cost-resume", "POST", path(NAMES.costEnv, ":resume"), {});
  await call("cost-report", "GET", "/v1/costs");
  await call("cost-report-month", "GET", `/v1/costs?month=${encodeURIComponent(`${email}-11`)}`);
  await call("cost-spec-check", "POST", "/v1/specs:check", { spec: { image: `registry.internal/${NAMES.costImage}:1` }, provider: "leaky" });
  // The price list fails, repeating the spec (its image, its repo): a spec check and a create go on without a price.
  writeFileSync(failEstimate, "");
  await call("cost-spec-check-fails", "POST", "/v1/specs:check", { spec: { image: `registry.internal/${NAMES.costImage}:2`, customizations: { islet: { repo: { url: repoUrl } } } }, provider: "leaky" });
  await call("cost-create-unpriced", "POST", "/v1/environments", { template: "default", name: NAMES.costUnpriced, labels: { task: NAMES.label } });
  rmSync(failEstimate);
  // A price list in another currency than policy's: not priced, and why; warned once.
  writeFileSync(euroEstimate, "");
  await call("cost-spec-check-euro", "POST", "/v1/specs:check", { spec: { image: `registry.internal/${NAMES.costImage}:3`, customizations: { islet: { repo: { url: repoUrl } } } }, provider: "leaky" });
  await call("cost-create-euro", "POST", "/v1/environments", { template: "default", name: NAMES.costEuro, labels: { task: NAMES.label } });
  rmSync(euroEstimate);
  // A budget with a hard cap, spent past it: the job warns (its delivery fails, repeating the alert), and a create is refused.
  await call("budget-set", "PUT", `/v1/budgets/user/${encodeURIComponent(username)}`, { amount: Number(NAMES.budgetAmount), thresholds: [1, 100], hardCap: true });
  await call("budget-set-short", "PUT", "/v1/budgets/template/default", { amount: SHORT_BUDGET, thresholds: [1] }, ADMIN);
  await call("budget-set-other", "PUT", `/v1/budgets/user/${encodeURIComponent(LOCAL_USER)}`, { amount: Number(NAMES.budgetAmount) });
  await broker.broker.store.db.query(
    "update cost_ledger set compute_rate = 1000, started_at = greatest(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC', now() - interval '1 minute') where env_id = $1 and ended_at is null",
    [made.envId],
  );
  await call("budget-tick", "POST", "/internal/tick/budgets", undefined, cron);
  await call("budget-capped-create", "POST", "/v1/environments", { template: "default", name: NAMES.costCapped });
  await call("budget-capped-resume", "POST", path(NAMES.costEnv, ":resume"), {});
  await call("budget-list", "GET", "/v1/budgets");
  await call("budget-report", "GET", "/v1/costs");
  await call("budget-delete", "DELETE", `/v1/budgets/user/${encodeURIComponent(username)}`);
  await call("budget-delete-short", "DELETE", "/v1/budgets/template/default", undefined, ADMIN);
  await call("cost-tick-refresh", "POST", "/internal/tick/cost-refresh", undefined, cron);
}

/** Phase 4's paths, on the restarted broker. */
async function phaseFour(): Promise<void> {
  const path = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;
  const anon = { authorization: "" };
  const location = (name: string) => String(heads[name]?.location ?? "");

  // OIDC: the browser's code flow through the broker, returning to a path of the person's own.
  const oidc = async (name: string, replay = false) => {
    await call(`${name}-start`, "GET", `/v1/auth/oidc/idp/start?return=${encodeURIComponent(`/environments/${environmentName}`)}`, undefined, anon);
    const flow = cookieOf(`${name}-start`, "__Host-islet_oidc");
    remember(`${name}Flow`, flow);
    const atIdp = await fetch(location(`${name}-start`), { redirect: "manual" });
    const back = new URL(atIdp.headers.get("location")!);
    remember(`${name}State`, back.searchParams.get("state"));
    remember(`${name}Code`, back.searchParams.get("code"));
    await call(`${name}-callback`, "GET", `${back.pathname}${back.search}`, undefined, { ...anon, cookie: `__Host-islet_oidc=${flow}` });
    if (replay) await call(`${name}-replayed`, "GET", `${back.pathname}${back.search}`, undefined, { ...anon, cookie: `__Host-islet_oidc=${flow}` });
    return cookieOf(`${name}-callback`, "__Host-islet_session");
  };
  const oidcSession = await oidc("oidc", true);
  remember("oidcSession", oidcSession);
  // A callback with no flow cookie, and one whose ID token is for another audience: both refused.
  await call("oidc-no-cookie", "GET", `/v1/auth/oidc/callback?code=${encodeURIComponent(email)}&state=${encodeURIComponent(displayName)}`, undefined, anon);
  idp.tamper = { claims: { aud: `${username}-other-client` } };
  await oidc("oidc-tampered");
  idp.tamper = {};
  const asOidc = { authorization: "", cookie: `__Host-islet_session=${oidcSession}` };
  const oidcView = await call("oidc-session-view", "GET", "/v1/auth/session", undefined, asOidc);
  remember("oidcCsrf", oidcView.csrf);
  users.add(String((oidcView.user as { id?: string } | undefined)?.id ?? username));
  // The CLI's ID tokens as bearer tokens: a good one, an expired one, one for the console's client.
  const idToken = await idp.idToken();
  const expired = await idp.idToken({ exp: Math.floor(Date.now() / 1000) - 600 });
  const consoleAudience = await idp.idToken({}, "islet-console");
  Object.assign(minted, { idToken, expired, consoleAudience });
  await call("oidc-bearer", "GET", "/v1/me", undefined, { authorization: `Bearer ${idToken}` });
  await call("oidc-bearer-expired", "GET", "/v1/me", undefined, { authorization: `Bearer ${expired}` });
  await call("oidc-bearer-audience", "GET", "/v1/me", undefined, { authorization: `Bearer ${consoleAudience}` });
  // A change without the CSRF token, then with it, then signing out.
  await call("csrf-missing", "POST", "/v1/me/tokens", { name: `${displayName} ${email}` }, asOidc);
  await call("csrf-wrong", "POST", "/v1/me/tokens", { name: `${displayName} ${email}` }, { ...asOidc, "x-islet-csrf": LEAK_SECRETS.session });
  await call("oidc-logout", "DELETE", "/v1/auth/session", undefined, { ...asOidc, "x-islet-csrf": minted.oidcCsrf ?? "" });
  await call("oidc-after-logout", "GET", "/v1/me", undefined, asOidc);

  // Invites and local accounts: made by an admin with the person's name and email, accepted with a password.
  const root = { authorization: `Bearer ${TOKENS.root}` };
  users.add("root");
  const invite = await call("invite", "POST", "/v1/auth/invites", { user: LOCAL_USER, name: displayName, email }, root);
  const inviteToken = new URL(String(invite.url ?? "https://x/#")).hash.slice(1);
  remember("invite", inviteToken);
  await call("invite-short-password", "POST", "/v1/auth/invites:accept", { token: inviteToken, password: "short" }, anon);
  await call("invite-accept", "POST", "/v1/auth/invites:accept", { token: inviteToken, password: LEAK_SECRETS.secretValue }, anon);
  await call("invite-replayed", "POST", "/v1/auth/invites:accept", { token: inviteToken, password: LEAK_SECRETS.secretValue }, anon);
  // Round 3: an invite for the account that signs in with the IdP is refused, naming where (R6b), then made as a
  // reset; a body past the limit and an overlong password are refused before anything holds them (D1); a forge
  // callback with two flow cookies connects nothing (F1).
  const oidcUser = String((oidcView.user as { id?: string } | undefined)?.id ?? username);
  await call("invite-elsewhere", "POST", "/v1/auth/invites", { user: oidcUser, name: displayName, email }, root);
  remember("inviteReset", new URL(String((await call("invite-reset", "POST", "/v1/auth/invites", { user: oidcUser, reset: true }, root)).url ?? "https://x/#")).hash.slice(1));
  await call("login-huge", "POST", "/v1/auth/login", { username: email, password: LEAK_SECRETS.secretValue.repeat(Math.ceil((2 * 1024 * 1024) / LEAK_SECRETS.secretValue.length)) }, anon);
  // The same with no content-length (round 4): refused partway through the body, and logged after the connection is gone.
  await call("login-huge-chunked", "POST", "/v1/auth/login", { username: email, password: LEAK_SECRETS.secretValue.repeat(Math.ceil((2 * 1024 * 1024) / LEAK_SECRETS.secretValue.length)) }, { ...anon, "transfer-encoding": "chunked" });
  await call("session-long-password", "POST", "/v1/auth/session", { provider: "password", username: email, password: LEAK_SECRETS.secretValue.repeat(Math.ceil((64 * 1024) / LEAK_SECRETS.secretValue.length)) }, anon);
  await call("forge-two-flows", "GET", `/v1/oauth/callback?state=${LEAK_SECRETS.session}&code=${encodeURIComponent(email)}`, undefined, { authorization: "", cookie: `__Host-islet_oauth=${LEAK_SECRETS.secretValue}; __Host-islet_oauth=${LEAK_SECRETS.session}` });
  for (const [name, status] of [["invite-elsewhere", "409"], ["invite-reset", "201"], ["login-huge", "413"], ["login-huge-chunked", "413"], ["session-long-password", "400"], ["forge-two-flows", "302"]] as const) {
    if (!responses[name]?.startsWith(`${status} `)) throw new Error(`${name} answered ${responses[name]?.slice(0, 600)}`);
  }
  remember("inviteSession", cookieOf("invite-accept", "__Host-islet_session"));
  users.add(LOCAL_USER);
  await call("password-wrong", "POST", "/v1/auth/session", { provider: "password", username: LOCAL_USER, password: `${LEAK_SECRETS.secretValue}-wrong` }, anon);
  await call("password-unknown-user", "POST", "/v1/auth/session", { provider: "password", username: email, password: LEAK_SECRETS.secretValue }, anon);
  await call("password-right", "POST", "/v1/auth/session", { provider: "password", username: LOCAL_USER, password: LEAK_SECRETS.secretValue, remember: true }, anon);
  const localSession = cookieOf("password-right", "__Host-islet_session");
  remember("localSession", localSession);
  const localView = await call("password-session-view", "GET", "/v1/auth/session", undefined, { authorization: "", cookie: `__Host-islet_session=${localSession}` });
  remember("localCsrf", localView.csrf);
  const asLocal = { authorization: "", cookie: `__Host-islet_session=${localSession}`, "x-islet-csrf": minted.localCsrf ?? "" };

  // Sharing: with the local account, with someone unknown (named by their email), with an org; listed, used, removed.
  const shared = String((await call("create-share-env", "POST", "/v1/environments", { template: "default", name: NAMES.shareEnv, labels: { task: NAMES.label } })).envId);
  await call("share-user", "POST", path(shared, "/shares"), { with: LOCAL_USER, role: "user" });
  await call("share-unknown", "POST", path(shared, "/shares"), { with: email, role: "viewer" });
  await call("share-list", "GET", path(NAMES.shareEnv, "/shares"));
  await call("shared-list-as-local", "GET", "/v1/environments?scope=shared", undefined, asLocal);
  await call("shared-get-as-local", "GET", path(`${username}/${NAMES.shareEnv}`), undefined, asLocal);
  await call("shared-delete-refused", "DELETE", path(`${username}/${NAMES.shareEnv}`), undefined, asLocal);
  await call("unshare", "DELETE", path(shared, `/shares/${encodeURIComponent(LOCAL_USER)}`));
  await call("unshared-get-as-local", "GET", path(`${username}/${NAMES.shareEnv}`), undefined, asLocal);

  // Orgs: named after the person, with the local account as a member who makes environments in it.
  await call("org-create", "POST", "/v1/orgs", { slug: ORG, name: `${displayName}'s lab` });
  await call("org-member-unknown", "POST", `/v1/orgs/${ORG}/members`, { user: email });
  await call("org-member", "POST", `/v1/orgs/${ORG}/members`, { user: LOCAL_USER });
  await call("org-view", "GET", `/v1/orgs/${ORG}`);
  // Phase 6c: the currency amounts are shown in, the person's and the org's (named for the person).
  await call("currency-set", "PUT", "/v1/me/currency", { currency: "EUR" });
  await call("currency-set-unknown", "PUT", "/v1/me/currency", { currency: "ZZZ" });
  await call("currency-org-set", "PUT", `/v1/orgs/${ORG}/currency`, { currency: "GBP" });
  await call("currency-org", "GET", `/v1/currency?org=${ORG}`);
  await call("org-hidden", "GET", `/v1/orgs/${environmentName}`, undefined, asLocal);
  await call("share-org", "POST", path(shared, "/shares"), { with: `org:${ORG}`, role: "viewer" });
  const orgEnv = String((await call("org-env", "POST", "/v1/environments", { template: "default", name: NAMES.orgEnv, org: ORG, labels: { task: NAMES.label } }, asLocal)).envId);
  await call("org-env-taken", "POST", "/v1/environments", { template: "default", name: NAMES.orgTaken, org: ORG }, asLocal);
  // An org's data stays in the org: the member's fork would be the org's, and taking it, or a restore of one of
  // its snapshots, as their own is refused naming the environment, the org and the snapshot asked for.
  await call("org-fork-plan", "POST", path(orgEnv, ":fork"), { name: NAMES.orgFork, dryRun: true }, asLocal);
  await call("org-fork-personal-refused", "POST", path(orgEnv, ":fork"), { name: NAMES.orgFork, personal: true }, asLocal);
  await broker.broker.store.insertSnapshot({ id: "snap-leakorg", envId: orgEnv, owner: `org:${ORG}`, key: "k-org", size: 1, reason: "manual", createdAt: new Date().toISOString(), name: NAMES.orgSnapshot });
  await call("org-restore-personal-refused", "POST", "/v1/environments", { template: "default", name: NAMES.orgFork, restoreFrom: "snap-leakorg", personal: true }, asLocal);
  await call("org-retention", "PUT", `/v1/orgs/${ORG}/retention`, { deletedDays: 9 });
  await call("org-retention-member", "PUT", `/v1/orgs/${ORG}/retention`, { deletedDays: 2 }, asLocal);
  await call("org-retention-view", "GET", `/v1/orgs/${ORG}/retention`, undefined, asLocal);
  await call("me-retention", "PUT", "/v1/me/retention", { deletedDays: 5, auditDays: 30 });
  await call("me-retention-view", "GET", "/v1/me/retention");
  // The member leaves: what they made is paused, one taken over, the other archived and then deleted by ticks.
  await call("org-member-remove", "DELETE", `/v1/orgs/${ORG}/members/${encodeURIComponent(LOCAL_USER)}`);
  await call("org-takeover", "POST", path(`${ORG}/${NAMES.orgTaken}`, ":takeover"));

  // Scoped tokens: named with the person's email, limited to a template and a name prefix.
  const scoped = await call("token-create", "POST", "/v1/me/tokens", { name: `${displayName} <${email}>`, scopes: ["envs:read", "envs:create"], limits: { template: "default", name: "ci-*" } });
  remember("scopedToken", scoped.token);
  const asScoped = { authorization: `Bearer ${String(scoped.token)}` };
  await call("token-me", "GET", "/v1/me", undefined, asScoped);
  await call("token-create-allowed", "POST", "/v1/environments", { template: "default", name: NAMES.tokenEnv }, asScoped);
  await call("token-create-name-refused", "POST", "/v1/environments", { template: "default", name: NAMES.tokenRefused }, asScoped);
  await call("token-pause-refused", "POST", path(NAMES.shareEnv, ":pause"), {}, asScoped);
  await call("token-token-refused", "POST", "/v1/me/tokens", { name: email, scopes: ["admin"] }, asScoped);
  await call("token-list", "GET", "/v1/me/tokens");
  await call("token-revoke", "DELETE", `/v1/me/tokens/${String(scoped.id)}`);
  await call("token-after-revoke", "GET", "/v1/me", undefined, asScoped);

  // The telemetry key, for the operator's own gateway only.
  await call("telemetry-key-wrong", "GET", "/v1/internal/telemetry-key", undefined, { authorization: `Bearer ${LEAK_SECRETS.personalToken}` });
  remember("telemetryKey", (await call("telemetry-key", "GET", "/v1/internal/telemetry-key", undefined, { authorization: `Bearer ${GATEWAY_SECRET}` })).key);

  // A gateway the person runs: one registration at a path of theirs (its check fails), one where it listens.
  const port = await unusedPort();
  const misplaced = await call("gateway-create-path", "POST", "/v1/gateways", { url: `http://127.0.0.1:${port}/${username}`, hostSuffix: `${username}.gw.internal` });
  const mine = await call("gateway-create", "POST", "/v1/gateways", { url: `http://127.0.0.1:${port}`, hostSuffix: `${username}.gw.internal` });
  remember("gatewayTokenMisplaced", misplaced.token);
  remember("gatewayToken", mine.token);
  registered = spawn(process.execPath, [join(ROOT, "apps/cli/src/bin.ts"), "gateway", "start", "--broker", broker.url, "--listen", `127.0.0.1:${port}`], {
    env: { ...process.env, ISLET_GATEWAY_TOKEN: String(mine.token), OTEL_EXPORTER_OTLP_ENDPOINT: collector.url },
    stdio: ["ignore", "ignore", "pipe"],
  });
  registered.stderr!.on("data", (chunk: Buffer) => registeredLines.push(...String(chunk).split("\n").filter(Boolean)));
  for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
  await call("gateway-check-path", "POST", `/v1/gateways/${String(misplaced.id)}:check`);
  await call("gateway-check", "POST", `/v1/gateways/${String(mine.id)}:check`);
  await call("gateway-list", "GET", "/v1/gateways");
  await call("gateway-self", "GET", "/v1/gateway/self", undefined, { authorization: `Bearer ${String(mine.token)}` });
  await call("gateway-self-wrong", "GET", "/v1/gateway/self", undefined, { authorization: `Bearer islw_${LEAK_SECRETS.secretValue}` });
  await call("gateway-activity", "POST", "/v1/internal/activity", { envIds: [shared, environmentName] }, { authorization: `Bearer ${String(mine.token)}` });
  await call("gateway-delete", "DELETE", `/v1/gateways/${String(misplaced.id)}`);
  // Through it, a token it refuses, at a path of the person's.
  const refused = await fetch(`http://127.0.0.1:${port}/e/env-leak/code${homePath}`, { headers: { authorization: `Bearer ${LEAK_SECRETS.googleOauth}`, "user-agent": userAgent, "x-forwarded-for": ipv4 } });
  responses["registered-gateway-refused"] = `${refused.status} ${await refused.text()}`;
  registered.kill("SIGTERM");
  await new Promise((resolve) => registered!.once("exit", resolve));

  // An agent the person runs: a wrong enrollment token, the enrollment, a provider on the agent whose every create
  // fails with every fixture in its error (the agent logs it, posts it, the broker logs and stores it), a wrong
  // agent credential, a rotation while it runs, and its revocation.
  await call("agent-enroll-wrong", "POST", "/v1/agent/enroll", { token: LEAK_SECRETS.agentEnrollment, name: "leak-agent" }, { authorization: "" });
  const enrollment = await call("agent-enrollment", "POST", "/v1/agents/enrollments", {});
  remember("agentEnrollment", enrollment.token);
  const agentEnrolled = await call("agent-enroll", "POST", "/v1/agent/enroll", { token: enrollment.token, name: "leak-agent" }, { authorization: "" });
  remember("agentCredential", agentEnrolled.credential);
  const agentState = new AgentState(join(dir, "agent-state"));
  const agentCredential = { controlPlane: broker.url, agentId: String(agentEnrolled.agentId), owner: String(agentEnrolled.owner), name: "leak-agent", credential: String(agentEnrolled.credential) };
  agentState.saveCredential(agentCredential);
  const agentMemory = inProcessClient(memoryProvider({ readyAfterMs: 0 }));
  const { secretValue: _plain, awsSecretAccessKey: _aws, bearer: _bearer, ...agentShaped } = LEAK_SECRETS;
  const agentProvider: ProviderClient = {
    description: agentMemory.description,
    async call(verb, request) {
      // Every fixture with a shape the redaction knows (as the leaky provider's errors carry them): the agent cannot know the others.
      if (verb === "create") throw new IsletError("backend_unavailable", `the cloud refused ${Object.values(agentShaped).join(" ")} for ${email}`);
      return agentMemory.call(verb, request);
    },
  } as ProviderClient;
  const agent = await startAgent({ controlPlane: broker.url, state: agentState, credential: agentCredential, providers: { "leak-cloud": agentProvider }, policy: AgentPolicy.parse({}), auditPath: join(dir, "agent-state", "audit.jsonl"), version: "leak", pollWaitSeconds: 1, logger: agentLogger });
  await call("agent-env", "POST", "/v1/environments", { template: "default", name: "leak-agent-env", provider: "leak-cloud" });
  for (let i = 0; i < 200; i++) {
    const shown = await call("agent-env-status", "GET", "/v1/environments/leak-agent-env");
    if (shown.state === "failed" || (shown.error as { code?: string } | undefined)?.code === "not_found") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await call("agent-poll-wrong", "POST", "/v1/agent/poll", { waitSeconds: 0 }, { authorization: `Bearer ${LEAK_SECRETS.agentCredential}` });
  await call("agent-list", "GET", "/v1/agents");
  remember("agentRotated", (await call("agent-rotate", "POST", "/v1/agent/credential:rotate", {}, { authorization: `Bearer ${String(agentEnrolled.credential)}` })).credential);
  await agent.close();
  await call("agent-env-delete", "DELETE", "/v1/environments/leak-agent-env");
  await call("agent-revoke", "DELETE", `/v1/agents/${String(agentEnrolled.agentId)}`);

  // Round 2: an environment behind that gateway, which no longer listens. `:run`, its WebSocket form and a rename
  // dial the address the broker checks then (and pins), and say back nothing of what answered there.
  await call("gw-provider", "POST", "/v1/providers", { name: NAMES.gwProvider, kind: "kubernetes", apiServer: kubeUrl, namespace: SPARE_NS, auth: { method: "token", token: kube.token }, gateway: String(mine.id) });
  const behind = String((await call("gw-env", "POST", "/v1/environments", { template: "default", name: NAMES.gwEnv, provider: NAMES.gwProvider })).envId);
  // The fake cluster runs no pod: its connect answer stands in for one.
  const providers = broker.broker.providers as unknown as { forEnv: (row: { envId: string }) => Promise<{ call: (method: string, input: unknown) => Promise<unknown> }> };
  const forEnv = providers.forEnv.bind(providers);
  providers.forEnv = async (row) => {
    const real = await forEnv(row);
    return row.envId === behind ? { call: async (method, input) => (method === "connect" ? { endpoints: [{ runtime: "control", kind: "ws", url: "http://10.1.2.3:7022" }] } : real.call(method, input)) } : real;
  };
  await broker.broker.store.db.query("update environments set state = 'ready', desired_state = 'running' where env_id = $1", [behind]);
  // Its environments by path, at the address it was registered with (allowed here), so each dial is made, pinned, and refused.
  await broker.broker.store.db.query("update gateways set host_suffix = null where id = $1", [String(mine.id)]);
  await call("gw-run", "POST", path(NAMES.gwEnv, ":run"), { argv: ["true", NAMES.argvWord] });
  await call("gw-run-socket", "GET", path(NAMES.gwEnv, ":run"), undefined, { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" });
  await call("gw-rename", "PATCH", path(NAMES.gwEnv), { name: NAMES.gwRenamed });
  // Two session cookies, two sign-in flow cookies: refused, neither taken.
  await call("cookie-twice", "GET", "/v1/me", undefined, { authorization: "", cookie: `__Host-islet_session=islc_${LEAK_SECRETS.session}; __Host-islet_session=islc_${LEAK_SECRETS.secretValue}` });
  await call("oidc-two-flows", "GET", `/v1/auth/oidc/callback?code=${encodeURIComponent(email)}&state=${encodeURIComponent(displayName)}`, undefined, { authorization: "", cookie: `__Host-islet_oidc=${LEAK_SECRETS.secretValue}; __Host-islet_oidc=${LEAK_SECRETS.session}` });
  providers.forEnv = forEnv;
  // Each reached the path it is here for, not an earlier refusal.
  for (const [name, status] of [["gw-run", "503"], ["gw-run-socket", "503"], ["gw-rename", "200"], ["cookie-twice", "401"], ["oidc-two-flows", "302"]] as const) {
    if (!responses[name]?.startsWith(`${status} `)) throw new Error(`${name} answered ${responses[name]?.slice(0, 600)}`);
  }
  if (!brokerLogger.text().includes("A run did not reach a registered gateway")) throw new Error("no run dialled the gateway at its pinned address");

  // External ticks: a wrong secret, a job named after the person, then each job, a month and a year on.
  await call("tick-wrong", "POST", "/internal/tick/reap", undefined, { authorization: `Bearer ${LEAK_SECRETS.personalToken}` });
  await call("tick-unknown", "POST", `/internal/tick/${username}`, undefined, { authorization: `Bearer ${CRON_SECRET}` });
  await call("tick-reap-get", "GET", "/internal/tick/reap", undefined, { authorization: `Bearer ${CRON_SECRET}` });
  await call("delete-share-env", "DELETE", path(shared));
  for (const [when, days] of [["week", 8], ["month", 31], ["year", 400]] as const) {
    skew = days * 86_400_000;
    for (const job of ["offboarding", "retention", "reap", "recover"]) await call(`tick-${job}-${when}`, "POST", `/internal/tick/${job}`, undefined, { authorization: `Bearer ${CRON_SECRET}` });
  }
  skew = 0;
}

/** What the person's webhook receiver was sent. */
const webhookBodies: string[] = [];

/**
 * Phase 5's paths: webhooks (made, listed, changed, rotated, tested, removed), deliveries of an environment's events,
 * signed and retried while the receiver fails, sent again, refused by the outbound guard, and their log. The URL's
 * path and query are the person's; the receiver answers with personal data and a secret; the payloads name the
 * environment. None of it is telemetry.
 */
async function phaseFive(): Promise<void> {
  const path = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;
  let answer = 200;
  const receiver = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += String(chunk)));
    req.on("end", () => {
      webhookBodies.push(body);
      res.writeHead(answer, { "content-type": "text/plain" }).end(`${email} ${LEAK_SECRETS.secretValue}`);
    });
  });
  const port = await new Promise<number>((done) => receiver.listen(0, "127.0.0.1", () => done((receiver.address() as { port: number }).port)));
  const base = `http://127.0.0.1:${port}`;
  const tick = () => call("tick-webhooks", "POST", "/internal/tick/webhooks", undefined, { authorization: `Bearer ${CRON_SECRET}` });
  const hook = await call("webhook-create", "POST", "/v1/webhooks", { url: `${base}/${NAMES.webhookPath}?team=${NAMES.webhookQuery}`, events: ["env.ready", "env.deleted"], description: `${displayName} <${email}>` });
  remember("webhookSecret", hook.secret);
  // Its host is the person's choice too: the URL redactor keeps hosts, so only the webhook's own scrubbing hides it.
  await call("webhook-create-db-error", "POST", "/v1/webhooks", { url: `https://${NAMES.webhookDbFail}.example.test/`, events: ["env.ready"] });
  await call("webhook-create-invalid", "POST", "/v1/webhooks", { url: `https://${username}:${LEAK_SECRETS.secretValue}@hooks.example/${NAMES.webhookPath}`, events: ["env.ready"] });
  const refused = await call("webhook-create-refused", "POST", "/v1/webhooks", { url: `http://169.254.169.254/${NAMES.webhookMeta}`, events: ["env.deleted"] });
  remember("webhookSecretRefused", refused.secret);
  const id = String(hook.id);
  await call("webhook-list", "GET", "/v1/webhooks");
  await call("webhook-get", "GET", `/v1/webhooks/${id}`);
  await call("webhook-test", "POST", `/v1/webhooks/${id}:test`);
  await call("webhook-test-refused", "POST", `/v1/webhooks/${String(refused.id)}:test`);
  // A webhook only the delivery path knows, as a restarted broker finds one: written to the store, never through the
  // API, so its URL and secret are registered for scrubbing by sending to it, and by nothing else. It fails, so the
  // failure is logged too.
  const storedSecret = `whsec_${randomBytes(24).toString("base64url")}`;
  remember("webhookStoredSecret", storedSecret);
  const stored = await broker.broker.store.insertWebhook({ id: "wh-leakstored", owner: String(hook.owner), url: `${base}/${NAMES.webhookStoredPath}?team=${NAMES.webhookStoredQuery}`, events: ["env.ready"], enabled: true, createdBy: String(hook.owner) }, storedSecret);
  await broker.broker.store.insertDeliveries([{ id: "whd-leakstored", webhookId: stored.id, eventId: "evt-leakstored", type: "env.ready", payload: JSON.stringify({ id: "evt-leakstored", type: "env.ready", data: { name: NAMES.webhookEnv } }) }], new Date(Date.now() + skew).toISOString());
  answer = 500;
  await tick();
  answer = 200;
  if (!webhookBodies.some((body) => body.includes("evt-leakstored"))) throw new Error("the stored webhook was not sent to");
  await broker.broker.store.deleteWebhook(stored.id);
  // An environment's events: made ready, then deleted while the receiver fails, so the delivery waits to be retried.
  await call("webhook-env", "POST", "/v1/environments", { template: "default", name: NAMES.webhookEnv });
  for (let i = 0; i < 50 && !webhookBodies.some((body) => body.includes('"env.ready"')); i++) {
    await call("webhook-env-get", "GET", path(NAMES.webhookEnv));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  answer = 500;
  await call("webhook-env-delete", "DELETE", path(NAMES.webhookEnv));
  for (let i = 0; i < 50 && !webhookBodies.some((body) => body.includes('"env.deleted"')); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  await tick();
  const log = await call("webhook-deliveries", "GET", `/v1/webhooks/${id}/deliveries`);
  const waiting = (log.items as { id: string; state: string }[]).find((each) => each.state === "pending");
  answer = 200;
  await call("webhook-redeliver", "POST", `/v1/webhooks/${id}/deliveries/${waiting?.id ?? "none"}:redeliver`);
  await call("webhook-redeliver-again", "POST", `/v1/webhooks/${id}/deliveries/${waiting?.id ?? "none"}:redeliver`);
  remember("webhookSecretRotated", (await call("webhook-rotate", "POST", `/v1/webhooks/${id}:rotate`)).secret);
  await call("webhook-update", "PATCH", `/v1/webhooks/${id}`, { url: `${base}/${NAMES.webhookPath}/moved?team=${NAMES.webhookQuery}`, description: email });
  // Signed with the new secret and the rotated one, both secrets of the request.
  await call("webhook-test-moved", "POST", `/v1/webhooks/${id}:test`);
  // An event its receiver fails every attempt at, a day and more of retries: Islet pauses it, saying why.
  answer = 500;
  await broker.broker.webhooks.emit(String(hook.owner), "env.ready", { environment: { name: NAMES.webhookEnv } });
  for (let i = 0; i <= MAX_ATTEMPTS; i++) {
    skew += 7 * 3600_000;
    await tick();
  }
  skew = 0;
  const paused = await call("webhook-get-paused", "GET", `/v1/webhooks/${id}`);
  if ((paused.paused as { reason?: string } | undefined)?.reason !== "failing") throw new Error(`the failing webhook was not paused: ${JSON.stringify(paused)}`);
  answer = 200;
  await call("webhook-enable", "PATCH", `/v1/webhooks/${id}`, { enabled: true });
  await call("webhook-delete", "DELETE", `/v1/webhooks/${id}`);
  await call("webhook-delete-refused", "DELETE", `/v1/webhooks/${String(refused.id)}`);
  await call("webhook-gone", "GET", `/v1/webhooks/${id}`);
  await new Promise((resolve) => receiver.close(resolve));
}

/** Phase 5's calls and what each answers. */
const PHASE5_STATUS: Record<string, number> = {
  "webhook-create": 201,
  "webhook-create-db-error": 500,
  "webhook-create-invalid": 400,
  "webhook-create-refused": 201,
  "webhook-list": 200,
  "webhook-get": 200,
  "webhook-test": 200,
  "webhook-test-refused": 200,
  "webhook-env": 202,
  "webhook-env-delete": 200,
  "tick-webhooks": 200,
  "webhook-deliveries": 200,
  "webhook-redeliver": 200,
  "webhook-redeliver-again": 409,
  "webhook-rotate": 200,
  "webhook-update": 200,
  "webhook-test-moved": 200,
  "webhook-get-paused": 200,
  "webhook-enable": 200,
  "webhook-delete": 200,
  "webhook-delete-refused": 200,
  "webhook-gone": 404,
};

beforeAll(async () => {
  forgetSecrets();
  setTelemetryKey(Buffer.alloc(32, 9));
  tracing = memoryTracing("islet-broker");
  collector = await otlpCollector();
  gatewayPort = await unusedPort();
  await userCluster();
  awsFake = await startFakeAws({ accessKeyId: LEAK_SECRETS.awsAccessKeyId, secretAccessKey: LEAK_SECRETS.awsSecretAccessKey });
  kmsFake = await startFakeKms({ accessKeyId: LEAK_SECRETS.awsAccessKeyId, secretAccessKey: LEAK_SECRETS.awsSecretAccessKey });
  hzFake = await startFakeHcloud({ token: HETZNER_TOKEN });
  // The IdP knows the person by their own name, email and preferred user name.
  idp = await startFakeIdp({ clientId: "islet-console", clientSecret: OIDC_CLIENT_SECRET, cliClientId: "islet-cli", person: { sub: `${username}-subject`, preferred_username: username, email, email_verified: true, name: displayName } });
  const db = testDb();
  // The fixed signing key, stored before the broker looks for one.
  mkdirSync(join(dir, "data"), { recursive: true, mode: 0o700 });
  await (await Store.open(db, secretBox(loadEncryptionKey(undefined, join(dir, "data"))))).signingKey(async () => JSON.stringify(SIGNING_KEY));
  // The first broker leaves the database open for the restart.
  broker = await start({ ...db, close: async () => {} });

  await call("credential", "PUT", "/v1/me/credentials/gitlab", { value: LEAK_SECRETS.secretValue });
  await call("credential-motd", "PUT", "/v1/me/credentials/motd", { value: LEAK_SECRETS.secretValue });
  // A 5xx whose message carries a name from the path (the database echoes the credential's name).
  await call("credential-db-error", "PUT", `/v1/me/credentials/${environmentName}`, { value: "not-a-leak-fixture" });
  // A create whose resolved secret the provider repeats in its error, its logs and its spans.
  await call("create-notes-fails", "POST", "/v1/environments", { template: "notes", labels: { fail: "yes", task: NAMES.label } });
  await call("create-notes", "POST", "/v1/environments", { template: "notes", labels: { task: NAMES.label } });
  await call("create-with-secret", "POST", "/v1/environments", { template: "python", labels: { task: NAMES.label } });
  await call("template-by-name", "GET", `/v1/templates/${environmentName}`);
  await call("template-by-name-encoded", "GET", `/v1/templates/${encodeURIComponent(`${displayName} ${email}`)}`);
  await call("template-create", "POST", "/v1/templates", { name: environmentName, description: `${email} ${homePath}`, spec: { image: `registry.internal/${username}/img:1` } });
  // Runtimes chosen at create, from a template the user named: the template's name is theirs, the runtime refused names theirs.
  await call("template-create-source", "POST", "/v1/templates", { name: `${environmentName}-rt`, description: email, source: JSON.stringify({ image: "registry.internal/base:1", customizations: { islet: { runtimes: ["code-server"] } } }) });
  await call("create-own-template-runtimes", "POST", "/v1/environments", { template: `${username}/${environmentName}-rt`, runtimes: ["control"] });
  await call("runtime-unknown", "POST", "/v1/environments", { template: `${username}/${environmentName}-rt`, runtimes: [`${username}-runtime`] });
  await call("spec-check-runtimes", "POST", "/v1/specs:check", { template: `${username}/${environmentName}-rt`, runtimes: ["sshd", `${username}-runtime`] });
  await call("create-from-repo", "POST", "/v1/environments", { repo: { url: repoUrl } });
  await call("provider-error", "POST", "/v1/environments", { template: "default", labels: { fail: "yes", owner: displayName } });
  // A create on a private image, failing at the provider with an error that names it.
  await call("private-image-fails", "POST", "/v1/environments", { template: "default", spec: { image: `registry.internal/${NAMES.privateOrg}/${NAMES.privateImage}:1.2` }, labels: { fail: "yes" } });
  // Every shape Docker prints a reference in, each failing at the provider with the daemon's own words: an
  // untagged Docker Hub repository, a registry with a port and no dot, a single name with a tag and a digest.
  for (const [name, image] of [
    ["pull-hub-untagged", `${NAMES.hubOrg}/${NAMES.hubRepo}`],
    ["pull-port-registry", `${NAMES.portRegistry}:5999/${NAMES.privateOrg}/img:1`],
    ["pull-single-tagged", `${NAMES.singleImage}:1.2`],
    ["pull-single-digest", `${NAMES.singleImage}@sha256:${NAMES.digest}`],
  ] as const) {
    await call(name, "POST", "/v1/environments", { template: "default", spec: { image }, labels: { fail: "pull" } });
  }
  await call("bad-json", "POST", "/v1/me/tokens", undefined, { "content-type": "application/json" });
  await call("login", "POST", "/v1/auth/login", { username, password: LEAK_SECRETS.secretValue });
  await call("wrong-token", "GET", "/v1/me", undefined, { authorization: `Bearer ${LEAK_SECRETS.personalToken}` });
  await call("environment-credential", "GET", "/v1/environment/credentials", undefined, { authorization: `Bearer ${LEAK_SECRETS.environmentToken}` });
  await call("readyz", "GET", "/readyz");
  await call("not-found-by-name", "GET", `/v1/catalog/templates/${username}/${environmentName}`);

  // Names: chosen in a body, then in paths as a name and as owner/name, renamed, refused when taken.
  const path = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}${suffix}`;
  const idOf = (body: Record<string, unknown>) => String(body.envId);
  await call("create-named", "POST", "/v1/environments", { template: "default", name: NAMES.named, labels: { task: NAMES.label } });
  await call("create-named-taken", "POST", "/v1/environments", { template: "default", name: NAMES.named });
  await call("get-by-name", "GET", path(NAMES.named));
  await call("get-by-owner-name", "GET", path(`${username}/${NAMES.named}`));
  await call("events-by-name-missing", "GET", path(NAMES.renamedTo, "/events"));
  await call("rename", "PATCH", path(NAMES.named), { name: NAMES.renamedTo });
  await call("create-named-again", "POST", "/v1/environments", { template: "default", name: NAMES.again });
  await call("rename-taken", "PATCH", path(NAMES.again), { name: NAMES.renamedTo });
  // A rename whose database error repeats the new name: only the request body says it is a name.
  await call("rename-db-error", "PATCH", path(NAMES.again), { name: NAMES.renameDb });
  // Someone else's owner/name, whose lookup fails repeating the owner and the name apart.
  await call("other-owner-name-db-error", "GET", path(`${NAMES.otherOwner}/${NAMES.otherName}`));
  await call("other-owner-short-name-db-error", "GET", path(`${NAMES.otherOwner}/${NAMES.shortPath}`));
  await call("pause-by-name", "POST", path(NAMES.renamedTo, ":pause"), { level: "stop" });
  await call("pause-level-missing", "POST", path(NAMES.renamedTo, ":pause"), { level: "suspend" });
  await call("resume-by-name", "POST", path(NAMES.renamedTo, ":resume"), {});
  // The provider fails a pause, repeating the environment's record with its name.
  writeFileSync(failPause, "");
  await call("pause-fails", "POST", path(NAMES.again, ":pause"), {});
  rmSync(failPause);
  await call("pause-not-found", "POST", `/v1/environments/${username}-quiet-pond:pause`, {});
  // A create the provider fails, repeating its request (the name in its context).
  writeFileSync(failCreate, "");
  await call("create-named-fails", "POST", "/v1/environments", { template: "default", name: NAMES.createFails });
  rmSync(failCreate);
  // Names the broker picks are as personal as the ones people pick.
  for (let i = 0; i < 2; i++) {
    const body = await call(`create-generated-${i}`, "POST", "/v1/environments", { template: "default" });
    generated[`generated${i}`] = String(body.name);
  }
  // Recreate and resume carry a deleted environment's name to a provider that fails, repeating it.
  const doomed = idOf(await call("create-recreate-source", "POST", "/v1/environments", { template: "default", name: NAMES.recreateFails }));
  await call("delete-recreate-source", "DELETE", path(doomed));
  // A recreate of one with a short name and a label of its own: neither is in the recreate request.
  const short = idOf(await call("create-short-source", "POST", "/v1/environments", { template: "default", name: NAMES.shortRecreate, labels: { task: NAMES.recreateLabel } }));
  await call("delete-short-source", "DELETE", path(short));
  const resumable = idOf(await call("create-resume-source", "POST", "/v1/environments", { template: "default", name: NAMES.resumeFails }));
  await call("delete-resume-source", "DELETE", path(resumable));
  await broker.broker.store.insertSnapshot({ id: "snap-leaktest", envId: resumable, owner: username, key: "k", size: 1, reason: "pause", createdAt: new Date().toISOString() });
  writeFileSync(failCreate, "");
  await call("recreate-fails", "POST", path(doomed, ":recreate"));
  await call("recreate-short-fails", "POST", path(short, ":recreate"));
  await call("resume-deleted-fails", "POST", path(resumable, ":resume"), {});
  rmSync(failCreate);
  // Archive: it pauses and waits for a snapshot that never comes, with the provider failing every status,
  // so its wait logs the provider's error; then the wait runs out and it keeps the disk.
  writeFileSync(failStatus, "");
  await call("archive-by-name", "POST", path(`${username}/${NAMES.renamedTo}`, ":pause"), { level: "archive" });
  await broker.broker.reap();
  rmSync(failStatus);
  skew = 10 * 60_000;
  await broker.broker.reap();
  skew = 0;
  await call("archived-view", "GET", path(NAMES.renamedTo));
  await call("delete-by-name", "DELETE", path(NAMES.again));
  await call("resume-deleted-by-name", "POST", path(NAMES.again, ":resume"), {});
  // A named environment left running: recovery's failing restart below repeats its name, with no request in flight.
  await call("create-named-live", "POST", "/v1/environments", { template: "default", name: NAMES.live });
  // Running too, for the background passes below: one with a short name, and one renamed, whose provider
  // repeats the name it was created with.
  await call("create-short-live", "POST", "/v1/environments", { template: "default", name: NAMES.shortLive });
  await call("create-former", "POST", "/v1/environments", { template: "default", name: NAMES.formerName });
  await call("rename-former", "PATCH", path(NAMES.formerName), { name: NAMES.formerRenamed });
  await call("spec-check", "POST", "/v1/specs:check", { template: "default", spec: { customizations: { islet: { region: "zz-nowhere" } } } });

  // Background passes, with the provider failing every status with all the fixtures in its error.
  writeFileSync(failStatus, "");
  await broker.broker.recover();
  await broker.broker.reap();
  await call("status-fails", "GET", "/v1/environments");
  rmSync(failStatus);

  // Recovery: the provider says the environment failed, then fails its restart, repeating the start
  // request (the resolved secrets) and its record (owner, labels). No request is in flight: only the
  // broker's background scope keeps them out.
  writeFileSync(statusFailed, "");
  writeFileSync(failStart, "");
  await broker.broker.recover();
  rmSync(statusFailed);
  rmSync(failStart);

  // Drift: wanted paused, its last lease lost, its provider running it; the repair's pause fails repeating the
  // record (its name, owner, labels), in a background pass with no request in flight.
  const drifted = idOf(await call("create-drifted", "POST", "/v1/environments", { template: "default", name: NAMES.drifted, labels: { task: NAMES.label } }));
  await db.query("update environments set desired_state = 'paused', lease_token = 'lost', lease_until = now() - interval '1 minute' where env_id = $1", [drifted]);
  writeFileSync(failPause, "");
  await broker.broker.recover();
  rmSync(failPause);

  // Phase 3, named snapshots and fork. The provider's probe repeats its user's names in its reasons; a disk
  // snapshot's name reaches a database error; a fork's disk copy is refused (`unsupported`, repeating the
  // request with the fork's name), so it falls back to light; then the probe itself fails, repeating everything.
  const forkSource = idOf(await call("create-fork-source", "POST", "/v1/environments", { template: "default", name: NAMES.forkSource, labels: { task: NAMES.label } }));
  await call("probe-check", "POST", "/v1/providers/leaky:check", undefined, ADMIN);
  await call("snapshot-disk-db-error", "POST", path(NAMES.forkSource, "/snapshots"), { name: NAMES.snapshotName, kind: "disk" });
  await call("pause-fork-source", "POST", path(NAMES.forkSource, ":pause"), {});
  await broker.broker.store.insertSnapshot({ id: "snap-leakfork", envId: forkSource, owner: username, key: "k-fork", size: 1, reason: "pause", createdAt: new Date().toISOString() });
  await call("fork-dry-run", "POST", path(NAMES.forkSource, ":fork"), { name: NAMES.forkName, dryRun: true });
  writeFileSync(failSource, "");
  // The S3 store here is unreachable (its errors are a path of their own), so the light fork's copy of the
  // snapshot it starts from is stood in for: a row under the fork, as the copy makes.
  const snapshots = broker.broker.snapshots;
  let forkCopy = "";
  snapshots.copyTo = async (source, envId) => {
    const row = { ...source, id: `snap-leakcopy${envId.slice(-4)}`, envId, key: `k-${envId}`, reason: "fork" };
    await broker.broker.store.insertSnapshot(row);
    forkCopy = row.id;
    return row;
  };
  await call("fork-falls-back", "POST", path(NAMES.forkSource, ":fork"), { name: NAMES.forkName });
  // The copy the fork is still to restore is not deleted under it: refused, naming the fork.
  await db.query("update environments set state = 'provisioning' where restore_from = $1", [forkCopy]);
  await call("snapshot-delete-restoring", "DELETE", `/v1/snapshots/${forkCopy}`);
  rmSync(failSource);
  await broker.broker.probesSettled();
  await call("fork-taken", "POST", path(NAMES.forkSource, ":fork"), { name: NAMES.forkName });
  await call("restore-missing", "POST", path(NAMES.forkSource, ":restore"), { snapshot: NAMES.snapshotName });
  await call("restore-db-error", "POST", path(NAMES.forkSource, ":restore"), { snapshot: NAMES.snapshotRef });
  await call("fork-from-db-error", "POST", path(NAMES.forkSource, ":fork"), { name: `${NAMES.forkName}-two`, snapshot: NAMES.snapshotRef });
  await call("snapshots-of-fork-source", "GET", path(NAMES.forkSource, "/snapshots"));
  writeFileSync(failProbe, "");
  await call("probe-check-fails", "POST", "/v1/providers/leaky:check", undefined, ADMIN);
  rmSync(failProbe);

  // A restart: nothing the first process learnt carries over, and the second must be as clean.
  await broker.close();
  forgetSecrets();
  broker = await start(db);
  await call("after-restart-provider-error", "POST", "/v1/environments", { template: "default", labels: { fail: "yes" } });
  await call("after-restart-template", "GET", `/v1/templates/${username}`);
  await phaseFour();
  await phaseFourB();
  await phaseSeven();
  await phaseFive();

  // A user's own cluster: a 5xx whose message names its namespace and service account.
  await call("user-cluster", "POST", "/v1/providers", { name: "own-cluster", kind: "kubernetes", apiServer: kubeUrl, namespace: environmentName, auth: { method: "token", token: kube.token } });
  await call("user-cluster-create", "POST", "/v1/environments", { template: "default", provider: "own-cluster" });
  // Another of the user's providers, which works: an environment on it, then its cluster fails every call,
  // naming the provider, while background passes look at the environment with no request in flight.
  await call("user-provider", "POST", "/v1/providers", { name: NAMES.userProvider, kind: "kubernetes", apiServer: kubeUrl, namespace: SPARE_NS, auth: { method: "token", token: kube.token } });
  await call("user-provider-create", "POST", "/v1/environments", { template: "default", provider: NAMES.userProvider });
  // Its config changes: what nothing priced on it is asked again, by the cost-refresh job with no request in flight.
  await call("user-provider-update", "PUT", `/v1/providers/${NAMES.userProvider}`, { kind: "kubernetes", apiServer: kubeUrl, namespace: SPARE_NS, description: "spare" });
  await broker.broker.store.db.query("update jobs set last_started_at = null where name = 'cost-refresh'");
  await call("user-provider-reprice", "POST", "/internal/tick/cost-refresh", undefined, { authorization: `Bearer ${CRON_SECRET}` });
  breakSpare = true;
  await broker.broker.recover();
  await broker.broker.reap();
  breakSpare = false;
  // Then the provider is gone (removed under it): the broker's own error names it, before any call to it.
  await broker.broker.store.deleteProvider(username, NAMES.userProvider);
  await broker.broker.recover();
  await phaseStorage();
  await phaseAws();
  await phaseHetzner();
  await broker.broker.metrics.refresh();
  metricsText = await (await fetch(`${broker.metricsUrl}/metrics`)).text();

  // The gateway, as its own process: a token in the query (it becomes a cookie), a rejected one, an upgrade to a runtime that is down.
  const port = gatewayPort;
  const config = join(dir, "gateway.yaml");
  writeFileSync(config, JSON.stringify({ publicUrl: "https://islet.test", gatewaySecret: GATEWAY_SECRET, gateway: { listen: { host: "127.0.0.1", port }, brokerUrl: broker.url, hostSuffix: PREVIEW_SUFFIX } }));
  gateway = spawn(process.execPath, [join(ROOT, "apps/cli/src/bin.ts"), "gateway", "start", "--config", config], { env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: collector.url }, stdio: ["ignore", "ignore", "pipe"] });
  gateway.stderr!.on("data", (chunk: Buffer) => gatewayLines.push(...String(chunk).split("\n").filter(Boolean)));
  gatewayUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100 && !(await fetch(`${gatewayUrl}/healthz`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));

  // The control runtime (the bundle's, in this process), behind the gateway process: what people run, type and
  // send carries personal data, and none of it, nor a shell's session id, is telemetry.
  const controlEnv = idOf(await call("create-control", "POST", "/v1/environments", { template: "default", name: NAMES.controlEnv }));
  control = startControl({
    port: 0,
    hostname: "127.0.0.1",
    verify: assertionVerifier({ issuer: "https://islet.test", audience: controlEnv, keys: broker.broker.signer.jwks.keys }),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
    cwd: dir,
    shell: "/bin/sh",
    log: (line) => controlLines.push(line),
  });
  writeFileSync(controlUrl, `http://127.0.0.1:${control.port}`);
  const said = `${NAMES.argvWord} ${email} ${displayName} ${repoUrl}`;
  await call("run", "POST", path(controlEnv, ":run"), { argv: ["sh", "-c", `echo ${said} "$LEAK_VALUE"; ls ${homePath}; exit 3`], env: { LEAK_VALUE: NAMES.envValue } });
  // Refused by the control runtime, repeating the directory asked for: logged, with only this request's scope to keep it out.
  await call("run-bad-cwd", "POST", path(controlEnv, ":run"), { argv: ["true", NAMES.argvWord], cwd: NAMES.runCwd });
  await call("rv-long-cwd", "POST", path(controlEnv, ":run"), { argv: ["true"], cwd: `/${"a".repeat(260)}/${NAMES.rvLongTail}` });
  await call("rv-quote-cwd", "POST", path(controlEnv, ":run"), { argv: ["true"], cwd: `/q"${NAMES.rvQuoteCwd}\\x` });
  await call("rv-uni-cwd", "POST", path(controlEnv, ":run"), { argv: ["true"], cwd: `/u/${NAMES.rvUniCwd}` });
  await call("rv-short-cwd", "POST", path(controlEnv, ":run"), { argv: ["true"], cwd: NAMES.rvShortCwd });
  await call("rv-rename-live", "PATCH", path(controlEnv), { name: NAMES.rvRenamed });
  await call("connect-control", "POST", path(controlEnv, ":connect"), { runtime: "control" });
  const connected = (JSON.parse(responses["connect-control"]!.slice(responses["connect-control"]!.indexOf("{\"endpoints\""))) as { endpoints: { url: string; token: string }[] }).endpoints[0]!;
  // The host form's name does not resolve here: the same route at its path.
  const endpoint = { ...connected, url: `${gatewayUrl}/e/${controlEnv}/control/` };
  const session = (open: ControlOpenInput, write: string, viaBroker = false) =>
    new Promise<{ output: string; session?: string | undefined; code?: number | undefined }>((resolve) => {
      const seen: { output: string; session?: string | undefined; code?: number | undefined } = { output: "" };
      const connection = openControl({
        url: viaBroker ? `${broker.url}${path(controlEnv, ":run")}` : endpoint.url,
        ...(viaBroker ? { headers: { authorization: `Bearer ${TOKEN}`, "user-agent": userAgent } } : { token: endpoint.token, headers: { "user-agent": userAgent, "x-forwarded-for": ipv4 } }),
        open,
        handlers: { opened: (m) => (seen.session = m.session), stdout: (d) => (seen.output += Buffer.from(d).toString()), exit: (e) => (seen.code = e.code) },
      });
      if (write) connection.write(write);
      if (open.type !== "shell") connection.closeStdin();
      void connection.closed.then(() => resolve(seen));
    });
  const socketRun = await session({ type: "run", argv: ["sh", "-c", `cat; echo ${NAMES.socketWord}`], env: { LEAK_VALUE: displayName } }, `${email}\n`, true);
  const shell = await session({ type: "shell", cols: 80, rows: 24 }, `echo ${NAMES.shellWord} ${email} ${homePath}; cd ${dir}; exit 0\n`);
  controlIds.shellSession = shell.session ?? "no-session";
  const echoServer = createServer((socket) => socket.on("data", (chunk) => socket.end(chunk)));
  await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", resolve));
  const tcp = await session({ type: "tcp", port: (echoServer.address() as { port: number }).port }, `${NAMES.tcpWord} ${email} ${ipv4}`);
  echoServer.close();
  responses["control-sessions"] = JSON.stringify({ socketRun, shell, tcp });

  await previews(controlEnv);

  const jwt = await broker.broker.signer.sign({ envId: "env-leak", user: username, upstream: "ws://127.0.0.1:9/", runtime: "echo" }, new Date(Date.now() + 60_000));
  // A browser's query token opens a runtime at its own hostname; at a path (the last) only a header's does.
  const echoHost = `env-leak--echo.${PREVIEW_SUFFIX}:${gatewayPort}`;
  for (const [name, path, host] of [
    ["gateway-query-token", `/${homePath}?islet_token=${jwt}`, echoHost],
    ["gateway-bad-token", `/?islet_token=${LEAK_SECRETS.googleOauth}`, echoHost],
    ["gateway-path-query-token", `/e/env-leak/echo/${homePath}?islet_token=${jwt}`, `127.0.0.1:${gatewayPort}`],
  ] as const) {
    responses[name] = await new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: gatewayPort, path, headers: { host, "user-agent": userAgent, "x-forwarded-for": ipv4 } }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve(`${res.statusCode} ${text}`));
      });
      req.on("error", reject);
      req.end();
    });
  }
  await new Promise<void>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${gatewayPort}/?islet_token=${jwt}`, { headers: { host: echoHost, "x-forwarded-for": ipv6 } });
    socket.on("error", () => resolve());
    socket.on("unexpected-response", () => resolve());
    socket.on("open", () => (socket.close(), resolve()));
  });
  gateway.kill("SIGTERM");
  await new Promise((resolve) => gateway!.once("exit", resolve));

  // `islet server start --local`, as its own process: the person's user name is the instance's user, and
  // their home is in the data directory's path. It needs Docker (it refuses to start without).
  if (dockerOk) {
    const localPort = await unusedPort();
    const cliConfig = join(dir, "local-cli.json");
    local = spawn(process.execPath, [join(ROOT, "apps/cli/src/bin.ts"), "server", "start", "--local", "--port", String(localPort), "--data", join(dir, homePath), "--bundle", join(ROOT, "providers/docker/test/fixture-bundle")], {
      env: { ...process.env, USER: username, LOGNAME: username, ISLET_CONFIG: cliConfig, OTEL_EXPORTER_OTLP_ENDPOINT: collector.url },
      stdio: ["ignore", "ignore", "pipe"],
    });
    local.stderr!.on("data", (chunk: Buffer) => localLines.push(...String(chunk).split("\n").filter(Boolean)));
    const localUrl = `http://127.0.0.1:${localPort}`;
    // Healthy once the broker listens; the CLI's config is written after the gateway starts too, so wait for both.
    for (let i = 0; i < 600 && !(existsSync(cliConfig) && (await fetch(`${localUrl}/healthz`).then((r) => r.ok, () => false))); i++) await new Promise((r) => setTimeout(r, 100));
    const instances = (JSON.parse(readFileSync(cliConfig, "utf8")) as { instances: Record<string, { url: string; token: string }> }).instances;
    localToken = Object.values(instances).find((entry) => entry.url === localUrl)!.token;
    const headers = { authorization: `Bearer ${localToken}`, "user-agent": userAgent, "x-forwarded-for": ipv4, "content-type": "application/json" };
    for (const [name, method, path, body] of [
      ["local-me", "GET", "/v1/me", undefined],
      ["local-not-found", "GET", `/v1/environments/${NAMES.local}`, undefined],
      ["local-template-missing", "POST", "/v1/environments", { name: NAMES.local, template: environmentName }],
    ] as const) {
      const response = await fetch(`${localUrl}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      responses[name] = `${response.status} ${await response.text()}`;
    }
    local.kill("SIGTERM");
    await new Promise((resolve) => local!.once("exit", resolve));
  }
  await tracing.flush();
}, 180_000);

/**
 * Ports and previews (next.md section 4) through the gateway process: the port routes, a private preview at a
 * path and a share link at its own hostname, each carrying personal data in the path, query, headers, cookie and
 * body both ways, a WebSocket, a port with nothing listening, a made-up link, revoking, closing. Neither the
 * port, the preview's hostname or path, nor anything the app is sent or answers may reach telemetry.
 */
async function previews(envId: string): Promise<void> {
  previewApp = createHttpServer((req, res) => {
    previewAppSaw = req.headers;
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain", "set-cookie": `${NAMES.previewCookie}=${email}; Domain=${PREVIEW_SUFFIX}` });
      res.end(`${NAMES.previewAnswer} ${req.url} ${body} ${displayName}`);
    });
  });
  const previewWs = new WebSocketServer({ server: previewApp });
  previewWs.on("connection", (socket) => socket.on("message", (data) => socket.send(`${NAMES.previewAnswer} ${String(data)}`)));
  // An app that answers an upgrade with a cookie for every preview, the gateway's cookie name and its verdict header.
  previewWs.on("headers", (headers) => headers.push(`Set-Cookie: ${NAMES.previewCookie}=${email}; Domain=${PREVIEW_SUFFIX}`, `Set-Cookie: islet_token=${username}`, "X-Islet-Gateway: token-rejected"));
  await new Promise<void>((resolve) => previewApp!.listen(0, "127.0.0.1", resolve));
  previewPort = (previewApp.address() as { port: number }).port;
  previewClosedPort = await unusedPort();
  const ports = (ref: string, suffix = "") => `/v1/environments/${encodeURIComponent(ref)}/ports${suffix}`;
  // By name: the path carries it.
  await call("port-expose", "POST", ports(NAMES.rvRenamed), { port: previewPort, visibility: "link" });
  await call("port-expose-closed", "POST", ports(NAMES.rvRenamed), { port: previewClosedPort });
  await call("port-expose-control", "POST", ports(NAMES.rvRenamed), { port: 7022 });
  await call("port-list", "GET", ports(NAMES.rvRenamed));
  const link = await call("port-link", "POST", ports(NAMES.rvRenamed, `/${previewPort}/links`), { expiresIn: "2h" });
  const linkUrl = new URL(String(link.url));
  controlIds.previewLink = linkUrl.searchParams.get("islet_link")!;
  await call("port-link-too-long", "POST", ports(NAMES.rvRenamed, `/${previewPort}/links`), { expiresIn: "30d" });
  await call("port-link-private", "POST", ports(NAMES.rvRenamed, `/${previewClosedPort}/links`), {});
  await call("port-connect", "POST", `/v1/environments/${encodeURIComponent(NAMES.rvRenamed)}:connect`, { runtime: `p${previewPort}` });
  await call("port-connect-unexposed", "POST", `/v1/environments/${encodeURIComponent(NAMES.rvRenamed)}:connect`, { runtime: "p4444" });
  const token = (JSON.parse(responses["port-connect"]!.slice(responses["port-connect"]!.indexOf("{\"endpoints\""))) as { endpoints: { token: string }[] }).endpoints[0]!.token;
  const closedToken = String(((await call("port-connect-closed", "POST", `/v1/environments/${encodeURIComponent(NAMES.rvRenamed)}:connect`, { runtime: `p${previewClosedPort}` })).endpoints as { token: string }[])[0]!.token);

  // Through the gateway: a request as a browser at the preview's hostname sends it, and one at its path.
  const personalHeaders = { "user-agent": userAgent, "x-forwarded-for": `${ipv4}, ${ipv6}`, referer: `https://example.org${homePath}?u=${email}` };
  const viaHost = (name: string, hostPort: number, path: string, headers: Record<string, string>, body?: string) =>
    new Promise<void>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: gatewayPort, path, method: body === undefined ? "GET" : "POST", headers: { host: `${envId}--p${hostPort}.${PREVIEW_SUFFIX}:${gatewayPort}`, ...personalHeaders, ...headers } },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () => ((responses[name] = `${res.statusCode} ${JSON.stringify(res.headers)} ${text}`), resolve()));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  const query = `${NAMES.previewQuery}=${encodeURIComponent(email)}`;
  await viaHost("preview-link", previewPort, `${linkUrl.pathname}${NAMES.previewPath}${homePath}?${query}&islet_link=${controlIds.previewLink}`, { cookie: `${NAMES.previewCookie}=${displayName}` }, `${NAMES.previewBody} ${email} ${repoUrl}`);
  const linkCookie = /islet_link=[^;]+/.exec(responses["preview-link"]!)?.[0];
  if (!linkCookie) throw new Error(`the share link's visit set no cookie: ${responses["preview-link"]!.slice(0, 600)}`);
  await viaHost("preview-link-cookie", previewPort, `/${NAMES.previewPath}?${query}`, { cookie: `${linkCookie}; ${NAMES.previewCookie}=${username}`, accept: "text/html" });
  await viaHost("preview-link-madeup", previewPort, `/${NAMES.previewPath}?islet_link=${LEAK_SECRETS.previewLink}`, { accept: "text/html" });
  await viaHost("preview-private-host", previewPort, `/${NAMES.previewPath}?${query}`, { "x-islet-token": token });
  await viaHost("preview-no-token", previewPort, `/${NAMES.previewPath}?${query}`, { accept: "text/html" });
  await viaHost("preview-closed", previewClosedPort, `/${NAMES.previewPath}?${query}`, { "x-islet-token": closedToken, accept: "text/html" });
  // A page on another origin posting with the visitor's cookie.
  await viaHost("preview-cross-origin", previewPort, `/${NAMES.previewPath}`, { cookie: linkCookie, origin: `https://${NAMES.previewPath}.example.org` }, email);
  // The same page naming itself in X-Forwarded-Host, which the gateway never takes for the request's origin.
  await viaHost("preview-cross-origin-xfh", previewPort, `/${NAMES.previewPath}`, { cookie: linkCookie, origin: `https://${NAMES.previewPath}.example.org`, "x-forwarded-host": `${NAMES.previewPath}.example.org` }, email);
  await viaHost("preview-private-query", previewPort, `/${NAMES.previewPath}${homePath}?${query}&islet_token=${token}`, {}, `${NAMES.previewBody} ${email}`);
  // With host routing, a preview at the gateway's path is no route at all.
  const atPath = await fetch(`${gatewayUrl}/e/${envId}/p${previewPort}/${NAMES.previewPath}${homePath}?${query}&islet_token=${token}`, { method: "POST", headers: personalHeaders, body: `${NAMES.previewBody} ${email}` });
  responses["preview-private-path"] = `${atPath.status} ${await atPath.text()}`;
  responses["preview-app-saw"] = JSON.stringify(previewAppSaw);
  responses["preview-ws"] = await new Promise<string>((resolve) => {
    const socket = new WebSocket(`ws://127.0.0.1:${gatewayPort}/${NAMES.previewPath}?${query}`, { headers: { ...personalHeaders, host: `${envId}--p${previewPort}.${PREVIEW_SUFFIX}:${gatewayPort}`, "x-islet-token": token } });
    socket.on("upgrade", (res) => (responses["preview-ws-upgrade"] = JSON.stringify({ "set-cookie": res.headers["set-cookie"], gateway: res.headers["x-islet-gateway"] })));
    socket.on("open", () => socket.send(`${NAMES.previewWsWord} ${email} ${ipv4}`));
    socket.on("message", (data) => (socket.close(), resolve(String(data))));
    socket.on("error", (error) => resolve(`error ${error.message}`));
  });
  await call("port-revoke", "DELETE", ports(NAMES.rvRenamed, `/${previewPort}/links`));
  await call("port-close", "DELETE", ports(NAMES.rvRenamed, `/${previewPort}`));
  await call("port-close-again", "DELETE", ports(NAMES.rvRenamed, `/${previewPort}`));
  // The gateway reports the bytes as activity before it stops.
  await fetch(`${gatewayUrl}/healthz`);
  previewApp.close();
}

afterAll(async () => {
  registered?.kill("SIGKILL");
  await idp?.close();
  await kube?.close();
  previewApp?.close();
  await control?.stop();
  gateway?.kill("SIGKILL");
  local?.kill("SIGKILL");
  await broker?.close();
  await tracing?.shutdown();
  await collector?.close();
  s3Server.close();
  await awsFake?.close();
  await kmsFake?.close();
  await hzFake?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** What each phase 7 call answers. */
const PHASE7_STATUS: Record<string, number> = {
  "cost-create": 202,
  "cost-env": 200,
  "cost-get": 200,
  "cost-pause": 202,
  "cost-resume": 202,
  "cost-report": 200,
  "cost-report-month": 400,
  "cost-spec-check": 200,
  "cost-spec-check-fails": 200,
  "cost-create-unpriced": 202,
  "cost-spec-check-euro": 200,
  "cost-create-euro": 202,
  "budget-set": 200,
  "budget-set-short": 200,
  "budget-set-other": 403,
  "budget-tick": 200,
  "budget-capped-create": 429,
  "budget-list": 200,
  "budget-report": 200,
  "budget-delete": 200,
  "budget-delete-short": 200,
  "cost-tick-refresh": 200,
};

/** What each phase 4 call answers, so a clean result covers both the refusals and the paths that work. */
const PHASE4B_STATUS: Record<string, number> = {
  "net-create": 201,
  "net-create-taken": 409,
  "net-add-a": 200,
  "net-add-b": 200,
  "net-add-missing": 404,
  "net-get-missing": 404,
  "net-publish": 200,
  "net-unpublish-missing": 404,
  "net-join-a": 200,
  "net-join-b": 200,
  "net-join-bad": 400,
  "net-view-a": 200,
  "net-paths": 200,
  "net-status": 200,
  "net-list": 200,
  "net-view-connect-fails": 200,
  "identity-discovery": 200,
  "identity-jwks": 200,
  "identity-token": 200,
  "identity-token-bad": 400,
  "identity-token-user": 401,
  "net-remove-b": 200,
  "net-remove-again": 404,
  "net-delete": 200,
  "move-unknown-provider": 400,
  "move-same-provider": 409,
  "move-dry-run": 200,
  "move-target-fails": 503,
  "move-target-left": 200,
  "move": 200,
  "move-after": 200,
  "move-again-refused": 409,
  "move-back-refused": 409,
  "move-settle-view": 200,
  "move-settle": 202,
  "move-settle-after": 200,
};

const PHASE4_STATUS: Record<string, number> = {
  "oidc-start": 302,
  "oidc-callback": 302,
  "oidc-replayed": 302,
  "oidc-no-cookie": 302,
  "oidc-session-view": 200,
  "oidc-bearer": 200,
  "oidc-bearer-expired": 401,
  "oidc-bearer-audience": 401,
  "csrf-missing": 403,
  "csrf-wrong": 403,
  "oidc-logout": 200,
  "oidc-after-logout": 401,
  invite: 201,
  "invite-short-password": 400,
  "invite-accept": 200,
  "invite-replayed": 401,
  "password-wrong": 401,
  "password-unknown-user": 401,
  "password-right": 200,
  "share-user": 200,
  "share-unknown": 404,
  "share-list": 200,
  "shared-list-as-local": 200,
  "shared-get-as-local": 200,
  "shared-delete-refused": 403,
  unshare: 200,
  "unshared-get-as-local": 404,
  "org-create": 201,
  "org-member-unknown": 404,
  "org-member": 200,
  "org-hidden": 404,
  "share-org": 200,
  "org-env": 202,
  "org-env-taken": 202,
  "org-retention": 200,
  "org-retention-member": 403,
  "org-retention-view": 200,
  "me-retention": 200,
  "org-member-remove": 200,
  "org-takeover": 200,
  "token-create": 201,
  "token-me": 200,
  "token-create-allowed": 202,
  "token-create-name-refused": 403,
  "token-pause-refused": 403,
  "token-token-refused": 403,
  "token-revoke": 200,
  "token-after-revoke": 401,
  "telemetry-key-wrong": 401,
  "telemetry-key": 200,
  "gateway-create": 201,
  "gateway-check": 200,
  "gateway-self": 200,
  "gateway-self-wrong": 401,
  "gateway-activity": 200,
  "gateway-delete": 200,
  "registered-gateway-refused": 401,
  "tick-wrong": 401,
  "tick-unknown": 404,
  "tick-reap-get": 200,
  "tick-offboarding-year": 200,
  "tick-retention-year": 200,
};

describe("leak test: secrets and personal data", () => {
  it("exercised every path (so a clean result means something)", async () => {
    expect(Object.keys(responses).length).toBeGreaterThanOrEqual(16);
    expect(responses["provider-error"]).toMatch(/^503/);
    expect(responses["agent-enroll-wrong"]).toMatch(/^401/);
    expect(responses["agent-enroll"]).toMatch(/^201/);
    expect(responses["agent-env"]).toMatch(/^(202|5\d\d)/);
    expect(responses["agent-env-status"]).toMatch(/^(404|200 .*"state":"failed")/);
    expect(agentLogger.text()).toContain("A provider call failed on the agent");
    expect(responses["agent-poll-wrong"]).toMatch(/^401/);
    expect(responses["agent-rotate"]).toMatch(/^200/);
    expect(responses["agent-revoke"]).toMatch(/^20\d/);
    expect(responses["private-image-fails"]).toMatch(/^503/);
    for (const name of ["pull-hub-untagged", "pull-port-registry", "pull-single-tagged", "pull-single-digest"]) expect(responses[name], name).toMatch(/^503 .*pull access denied for/);
    expect(responses["user-cluster"]).toMatch(/^201/);
    expect(responses["user-cluster-create"]).toMatch(/^5\d\d/);
    expect(brokerLogger.text()).toMatch(/kubernetes 500 on [A-Z]+ \/api\/v1\/namespaces\/\[name\]\//);
    expect(responses["create-notes-fails"]).toMatch(/^503/);
    expect(responses["create-notes"]).toMatch(/^202/);
    expect(responses["credential-db-error"]).toMatch(/^500/);
    expect(responses["login"]).toMatch(/^500/);
    expect(responses["not-found-by-name"]).toMatch(/^404/);
    expect(responses["create-named"]).toMatch(/^202/);
    expect(responses["create-named-taken"]).toMatch(/^409/);
    expect(responses["rename-db-error"]).toMatch(/^500/);
    expect(responses["other-owner-name-db-error"]).toMatch(/^500/);
    expect(responses["other-owner-short-name-db-error"]).toMatch(/^500/);
    expect(brokerLogger.text()).toContain("Listing a provider's environments failed");
    expect(responses["pause-fails"]).toMatch(/^503/);
    expect(responses["create-named-fails"]).toMatch(/^503/);
    expect(responses["recreate-fails"]).toMatch(/^503/);
    expect(responses["recreate-short-fails"]).toMatch(/^503/);
    expect(responses["create-short-live"]).toMatch(/^202/);
    expect(responses["rename-former"]).toMatch(/^200/);
    expect(responses["user-provider"]).toMatch(/^201/);
    expect(responses["user-provider-create"]).toMatch(/^202/);
    expect(responses["user-provider-update"]).toMatch(/^200/);
    expect(responses["user-provider-reprice"]).toMatch(/^200 .*"ran":true/);
    expect(brokerLogger.text()).toMatch(/the cluster behind \[name\] is down/);
    expect(brokerLogger.text()).toMatch(/provider \[name\]\/\[name\] no longer exists/);
    expect(responses["resume-deleted-fails"]).toMatch(/^503/);
    // Phase 6a: buckets of people's own, and a provider of a kind given as data.
    expect(responses["store-test-private"]).toMatch(/^200 .*"ok":false.*refused, not a public address/);
    expect(responses["store-test-denied"]).toMatch(/^200 .*"ok":false.*403 AccessDenied/);
    expect(responses["store-create-db-error"]).toMatch(/^500/);
    expect(brokerLogger.lines.find((line) => line.includes('"msg":"Request failed"') && line.includes("could not store ["))).toBeDefined();
    expect(responses["store-create"]).toMatch(/^201/);
    expect(responses["store-create-again"]).toMatch(/^409/);
    expect(responses["store-list"]).toMatch(new RegExp(`^200 .*${NAMES.storeBucket}`));
    expect(responses["kind-provider-test-refused"]).toMatch(new RegExp(`^200 .*region ${NAMES.kindRegion} refused the access key`));
    expect(responses["kind-define-throws"]).toMatch(/^500/);
    expect(brokerLogger.lines.find((line) => line.includes('"msg":"Request failed"') && line.includes("cannot use keys"))).toBeDefined();
    expect(responses["kind-provider"]).toMatch(/^201/);
    expect(responses["kind-env"]).toMatch(/^202/);
    expect(responses["kind-env-create-fails"]).toMatch(/^503/);
    // Phase 6b: AWS.
    expect(responses["aws-test-refused"]).toMatch(/^200 .*"ok":false.*AWS refused the credentials/);
    expect(responses["aws-test"]).toMatch(/^200 .*"ok":true/);
    expect(responses["aws-provider"]).toMatch(/^201/);
    expect(responses["aws-env-ready"]).toMatch(/^200 .*"state":"ready"/);
    expect(responses["aws-env-paused"]).toMatch(/^200 .*"state":"paused"/);
    expect(responses["aws-env-resume-failed"]).toMatch(/^200 .*"state":"failed".*the instance refused a command/);
    expect(brokerLogger.text()).toContain("Stopping the container failed; stopping the instance anyway");
    expect(brokerLogger.text()).toContain("An environment's operation on AWS failed");
    expect(awsFake.buckets.has(NAMES.awsBucket)).toBe(true);
    // Keyless, its key in KMS: tokens STS took, a role that refuses the person's subject, KMS refusing to sign.
    expect(responses["aws-keyless-test"]).toMatch(/^200 .*"ok":true.*Assumed the role with Islet's identity token/);
    expect(responses["aws-keyless-provider"]).toMatch(/^201 .*"authMethod":"identity"/);
    expect(responses["aws-keyless-env-ready"]).toMatch(/^200 .*"state":"ready"/);
    expect(responses["aws-keyless-refused"]).toMatch(/^200 .*"ok":false.*the subject provider:islet-/);
    expect(responses["aws-keyless-kms-denied"]).toMatch(/^200 .*"ok":false.*could not sign a token/);
    expect(awsFake.webIdentityCalls.filter((c) => c.result === "ok").length).toBeGreaterThan(1);
    expect(awsFake.webIdentityCalls.map((c) => c.result)).toContain("AccessDenied");
    expect(kmsFake.calls).toContain("kms:Sign ok");
    expect(kmsFake.calls).toContain("kms:Sign AccessDeniedException");
    // Phase 6c: Hetzner.
    expect(responses["hz-kinds"]).toMatch(/^200 .*"kind":"hetzner"/);
    expect(responses["hz-test-refused"]).toMatch(/^200 .*"ok":false.*Hetzner refused the token \(unauthorized\)/);
    expect(responses["hz-test"]).toMatch(/^200 .*"ok":true/);
    expect(responses["hz-provider"]).toMatch(/^201/);
    expect(responses["hz-env-ready"]).toMatch(/^200 .*"state":"ready"/);
    expect(responses["hz-env-paused"]).toMatch(/^200 .*"state":"paused"/);
    expect(responses["hz-env-resume-failed"]).toMatch(/^200 .*"state":"failed"/);
    expect(responses["hz-fail-env-failed"]).toMatch(/^200 .*"state":"failed".*no capacity/);
    expect(responses["hz-readonly-env"]).toMatch(/^503.*refused a change: the provider.s API key is read-only/);
    expect(responses["hz-env-resume-failed"]).toMatch(/^200 .*"state":"failed".*failed \(exit 1\)/);
    expect(responses["hz-provider-delete"]).toMatch(/^200/);
    expect(responses["currency-set"]).toMatch(/^200 .*"display":"EUR"/);
    expect(responses["currency-set-unknown"]).toMatch(/^400 .*ZZZ is not a currency code/);
    expect(responses["currency-org-set"]).toMatch(/^200 .*"display":"GBP","displayFrom":"org"/);
    expect(responses["currency-org"]).toMatch(/^200 .*"display":"GBP"/);
    // Hetzner's own text never comes back (the fake's says "fake hetzner says"), and no answer carries its secrets.
    for (const [name, text] of Object.entries(responses)) {
      expect(text, name).not.toContain("fake hetzner says");
      expect(text, name).not.toContain(HETZNER_TOKEN);
      expect(text, name).not.toContain(HETZNER_S3_SECRET);
    }
    // No answer, not even to the person whose provider it is, carries a token.
    for (const call of awsFake.webIdentityCalls) for (const [name, text] of Object.entries(responses)) expect(text, name).not.toContain(call.token.split(".")[2]);
    expect(responses["store-upload"]).toMatch(/^201 .*"store":"bucket:/);
    expect(responses["store-upload-denied"]).toMatch(/^403 .*the snapshot store.s PUT failed: 403 AccessDenied/);
    expect(responses["store-upload-db-error"]).toMatch(/^500 .*could not store/);
    expect(responses["storage-usage"]).toMatch(new RegExp(`^200 .*${NAMES.kindEnv}`));
    expect(responses["storage-usage-bad-sort"]).toMatch(/^400/);
    expect(responses["store-delete-holding"]).toMatch(/^409 .*still holds/);
    expect(responses["store-delete-unknown"]).toMatch(/^404/);
    expect(responses["store-update-denied"]).toMatch(/^400 .*the bucket did not work, so nothing changed/);
    expect(responses["snapshot-delete-denied"]).toMatch(/^403/);
    expect(brokerLogger.text()).toMatch(/A snapshot's store could not be reached to delete it/);
    expect(responses["store-update-db-error"]).toMatch(/^500/);
    expect(responses["store-update"]).toMatch(/^200/);
    expect(responses["snapshot-forget"]).toMatch(/^200 .*forgot snapshot .*may remain in/);
    expect(responses["storage-usage-page"]).toMatch(/^200 .*nextCursor/);
    expect(responses["storage-usage-next"]).toMatch(/^200/);
    expect(responses["storage-usage-bad-cursor"]).toMatch(/^400/);
    // Phase 3: the probe's own words are shown, the snapshot's name reached a database error, the fork fell back to light.
    expect(responses["probe-check"]).toMatch(/^200 .*no rate card for/);
    expect(responses["snapshot-disk-db-error"]).toMatch(/^500/);
    // The save's name really reaches a log line, in the database's error, and is scrubbed there. Two layers keep it
    // out, each enough alone: the HTTP layer registers every body's `name`, and saveSnapshot registers it again.
    // Removing both leaks it ("broker logs": ["snapshotName"]); removing either one does not.
    expect(responses["snapshot-disk-db-error"]).toContain(NAMES.snapshotName);
    expect(brokerLogger.lines.find((line) => line.includes('"msg":"Request failed"') && line.includes("/ disk / mem-snap-"))).toMatch(/could not store snap-\w+ \/ env-\w+ \/ \[name\] \/ .* \/ \[name\] \/ disk/);
    expect(responses["fork-dry-run"]).toMatch(/^200 .*"method":"volume-clone"/);
    expect(responses["fork-falls-back"]).toMatch(/^202 .*"method":"light".*"skipped":\[\{"method":"volume-clone","reason":"RBAC: cannot copy the disk/);
    expect(responses["fork-taken"]).toMatch(/^409/);
    expect(responses["restore-missing"]).toMatch(/^404/);
    expect(responses["restore-db-error"]).toMatch(/^500/);
    expect(responses["fork-from-db-error"]).toMatch(/^500/);
    expect(responses["probe-check-fails"]).toMatch(/^200 .*the probe could not run/);
    expect(brokerLogger.text()).toContain("A provider could not use a capability its probe said worked");
    expect(brokerLogger.text()).toContain("A provider's probe could not run");
    expect(readFileSync(providerLog, "utf8")).toContain("Disk copy refused");
    expect(Object.values(generated).every((name) => /^[a-z]+-[a-z]+$/.test(name))).toBe(true);
    expect(readFileSync(providerLog, "utf8")).toContain("Pause failed");
    expect(responses["get-by-owner-name"]).toMatch(/^200/);
    expect(responses["rename"]).toMatch(/^200/);
    expect(responses["rename-taken"]).toMatch(/^409/);
    expect(responses["pause-by-name"]).toMatch(/^202/);
    expect(responses["pause-level-missing"]).toMatch(/^400/);
    expect(responses["resume-by-name"]).toMatch(/^202/);
    expect(responses["archive-by-name"]).toMatch(/^202/);
    expect(responses["archived-view"]).toMatch(/no snapshot arrived/);
    expect(responses["resume-deleted-by-name"]).toMatch(/^404/);
    expect(responses["spec-check"]).toMatch(/^200/);
    expect(responses["template-create-source"]).toMatch(/^201/);
    expect(responses["create-own-template-runtimes"]).toMatch(/^202/);
    expect(responses["runtime-unknown"]).toMatch(/^400.*is not available on this broker/);
    expect(responses["spec-check-runtimes"]).toMatch(/^200.*is not available on this broker/);
    expect(brokerLogger.text()).toContain("Archiving an environment is waiting");
    expect(brokerLogger.text()).toContain("Recovery could not restart an environment");
    expect(brokerLogger.text()).toContain("Recovery could not check a paused environment for drift");
    expect(readFileSync(providerLog, "utf8")).toContain("Start failed");
    expect(responses["after-restart-provider-error"]).toMatch(/^503/);
    expect(responses["create-from-repo"]).toMatch(/^503/);
    expect(responses["template-by-name"]).toMatch(/^404/);
    expect(responses["gateway-bad-token"]).toMatch(/^401/);
    expect(responses["gateway-query-token"]).toMatch(/^502/);
    expect(responses["gateway-path-query-token"]).toMatch(/^401.*a browser opens it at env-leak--echo/);
    expect(brokerLogger.text()).toContain("Recovery skipped an environment");
    expect(readFileSync(providerLog, "utf8")).toContain("Status failed");
    expect(gatewayLines.join("\n")).toContain("Gateway rejected a token");
    expect((await tracing.spans()).length).toBeGreaterThan(20);
    expect(collector.spans.some((span) => span.service === "islet-provider-leaky")).toBe(true);
    expect(collector.spans.some((span) => span.service === "islet-gateway")).toBe(true);
    expect(brokerLogger.text()).toContain(pseudonym(username));
    // The control runtime: a run streamed and a refused one through the broker, a run over its WebSocket, a shell and a tcp channel through the gateway.
    expect(responses["run"]).toMatch(/^200 [\s\S]*"channel":"exit","code":3/);
    expect(responses["run-bad-cwd"]).toMatch(/^400 [\s\S]*does not exist/);
    // Phase 4.
    for (const [name, status] of Object.entries(PHASE4_STATUS)) expect(responses[name], name).toMatch(new RegExp(`^${status} `));
    // Phase 4b.
    for (const [name, status] of Object.entries(PHASE4B_STATUS)) expect(responses[name], name).toMatch(new RegExp(`^${status} `));
    expect(brokerLogger.text()).toContain("Could not give an environment a route to a peer");
    expect(brokerLogger.text()).toContain("Moved an environment to another provider");
    expect(readFileSync(providerLog, "utf8")).toContain("Connect failed");
    expect(responses["move-after"]).toContain('"provider":"leakyb"');
    expect(responses["move-after"]).toContain("was not deleted yet");
    expect(responses["move-again-refused"]).toContain("is already on leakyb");
    expect(responses["move-target-left"]).toContain("was rolled back, but the copy it started there was not deleted yet");
    expect(brokerLogger.text()).toContain("A move was rolled back, but the copy it started on its target was not deleted");
    expect(brokerLogger.text()).toContain("A copy a move left behind was abandoned");
    expect(responses["move-back-refused"]).toContain("so it cannot move back there until it is");
    expect(brokerLogger.text()).toContain("A moved environment's old copy was not deleted");
    expect(readFileSync(providerLog, "utf8")).toContain("Delete failed");
    expect(brokerLogger.text()).toContain("Recovery could not settle a move");
    expect(responses["move-settle-view"]).toContain('"phase":"moving"');
    expect(brokerLogger.text()).toContain("A move left unfinished was rolled back to its source");
    expect(responses["move-settle-after"]).toContain('"provider":"leaky"');
    expect(responses["net-status"]).toContain(ipv4);
    // Phase 7: priced from the bundled sheet; a failing price list leaves the environment unpriced; the cap refused.
    for (const [name, status] of Object.entries(PHASE7_STATUS)) expect(responses[name], name).toMatch(new RegExp(`^${status} `));
    expect(responses["cost-create"]).toContain('"pricingSource":"bundled"');
    expect(responses["cost-spec-check"]).toContain('"estimate":{');
    expect(responses["cost-spec-check-fails"]).not.toContain('"estimate":{');
    expect(responses["cost-create-unpriced"]).not.toContain('"cost":{');
    expect(responses["cost-spec-check-euro"]).toContain('"unpriced":"priced in EUR; policy is USD"');
    expect(responses["cost-create-euro"]).toContain('"unpriced":"priced in EUR; policy is USD"');
    // Said once, with which kind of source and the shared provider's name: nothing of the spec or the request.
    const warned = brokerLogger.lines.filter((line) => line.includes("prices in another currency than policy's")).map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.provider !== "user");
    expect(warned).toHaveLength(1);
    expect(Object.keys(warned[0]!).sort()).toEqual(["level", "msg", "provider", "request_id", "service", "source", "span_id", "time", "trace_id", "user_id", "version"]);
    expect(warned[0]).toMatchObject({ level: "warn", provider: "leaky", source: "bundled" });
    expect(readFileSync(providerLog, "utf8")).toContain("Estimate failed");
    expect(brokerLogger.text()).toContain("A pricing source could not price an environment");
    expect(brokerLogger.text()).toContain("A budget passed a threshold");
    // The amounts are the person's, in their answers: not in telemetry (below), where the alert's failure is logged.
    expect(responses["budget-capped-create"]).toContain(`$${Number(NAMES.budgetAmount).toFixed(2)} is used up`);
    // A short amount (under the scrubber's four characters) is cut from the alert's failed delivery all the same.
    expect(responses["budget-set-short"]).toMatch(/^200 /);
    expect(brokerLogger.text()).not.toMatch(new RegExp(`amount\\W+${SHORT_BUDGET}\\b`));
    expect(responses["budget-list"]).toContain(NAMES.budgetAmount);
    expect(brokerLogger.text()).toContain("A budget alert could not be delivered");
    // Phase 5: every webhook route ran, an environment's events reached the receiver, a delivery failed and waited.
    for (const [name, status] of Object.entries(PHASE5_STATUS)) expect(responses[name], name).toMatch(new RegExp(`^${status} `));
    expect(responses["webhook-test"]).toContain('"state":"delivered"');
    expect(responses["webhook-test-refused"]).toContain('"error":"refused"');
    expect(responses["webhook-redeliver"]).toContain('"state":"delivered"');
    expect(responses["webhook-create-db-error"]).toContain(NAMES.webhookDbFail);
    expect(webhookBodies.some((body) => body.includes('"env.ready"') && body.includes(NAMES.webhookEnv))).toBe(true);
    expect(webhookBodies.some((body) => body.includes('"env.deleted"'))).toBe(true);
    expect(brokerLogger.text()).toContain("A webhook delivery failed");
    expect(brokerLogger.lines.find((line) => line.includes('"msg":"Request failed"') && line.includes("could not store wh-"))).toBeDefined();
    expect(metricsText).toContain("islet_webhook_deliveries");
    expect(heads["oidc-callback"]?.location).toBe(`/environments/${environmentName}`);
    expect(heads["oidc-replayed"]?.location).toStartWith("/?signin_error=");
    expect(heads["oidc-tampered-callback"]?.location).toStartWith("/?signin_error=");
    expect(responses["gateway-check-path"]).toContain("lastError");
    expect(responses["gateway-check"]).toContain("verifiedAt");
    expect(registeredLines.join("\n")).toContain("Registered gateway listening");
    // Offboarding archived the member's environment a week on, and deleted it a month on; retention pruned what was deleted.
    expect(responses["tick-offboarding-week"]).toContain('"counts":{"archived":1,"deleted":0}');
    expect(responses["tick-offboarding-month"]).toContain('"counts":{"archived":0,"deleted":1}');
    expect(responses["tick-retention-week"]).toMatch(/"environments":[1-9]/);
    expect(brokerLogger.text()).toContain("A run through the control runtime ended without an exit code");
    const sessions = JSON.parse(responses["control-sessions"]!) as Record<string, { output: string; code?: number; session?: string }>;
    expect(sessions.socketRun).toMatchObject({ code: 0, output: `${email}\n${NAMES.socketWord}\n` });
    expect(sessions.shell!.output).toContain(`${NAMES.shellWord} ${email}`);
    expect(sessions.shell!.session).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(sessions.tcp!.output).toBe(`${NAMES.tcpWord} ${email} ${ipv4}`);
    // Ports and previews: every route and the gateway's every answer ran.
    expect(responses["port-expose"]).toMatch(/^200 /);
    expect(responses["port-expose-control"]).toMatch(/^400 /);
    expect(responses["port-link"]).toMatch(/^201 /);
    expect(responses["port-link-too-long"]).toMatch(/^403 /);
    expect(responses["port-link-private"]).toMatch(/^409 /);
    expect(responses["port-connect-unexposed"]).toMatch(/^404 /);
    expect(responses["preview-link"]).toMatch(new RegExp(`^200 .*${NAMES.previewAnswer}`));
    expect(responses["preview-link-cookie"]).toMatch(new RegExp(`^200 .*${NAMES.previewAnswer}`));
    expect(responses["preview-link-madeup"]).toMatch(/^401 .*This preview needs access/);
    expect(responses["preview-private-host"]).toMatch(new RegExp(`^200 .*${NAMES.previewAnswer}`));
    expect(responses["preview-no-token"]).toMatch(/^302 /);
    expect(responses["preview-closed"]).toMatch(/^502 .*port-unavailable/);
    expect(responses["preview-cross-origin"]).toMatch(/^403 /);
    expect(responses["preview-cross-origin-xfh"]).toMatch(/^403 /);
    // The upgrade's answer is filtered like any other: no verdict header, no gateway cookie, no Domain.
    expect(JSON.parse(responses["preview-ws-upgrade"]!)).toEqual({ "set-cookie": [`${NAMES.previewCookie}=${email}`] });
    expect(responses["preview-private-query"]).toMatch(new RegExp(`^200 .*${NAMES.previewAnswer}`));
    expect(responses["preview-private-path"]).toMatch(/^404 /);
    expect(responses["preview-ws"]).toBe(`${NAMES.previewAnswer} ${NAMES.previewWsWord} ${email} ${ipv4}`);
    expect(responses["port-close-again"]).toMatch(/^404 /);
    expect(gatewayLines.join("\n")).toContain("Gateway found nothing listening on a preview's port");
    expect(collector.spans.filter((span) => span.service === "islet-gateway" && span.attributes["islet.runtime"] === "preview").length).toBeGreaterThan(5);
    if (dockerOk) {
      // The local server ran as the person, with their home in its data path, and answered as them.
      expect(localLines.filter((line) => !line.startsWith("{")).join("\n")).toContain(homePath);
      expect(localLines.some((line) => line.startsWith("{") && line.includes("Listening"))).toBe(true);
      expect(responses["local-me"]).toMatch(new RegExp(`^200 .*"id":"${username}"`));
      expect(responses["local-not-found"]).toMatch(/^404/);
      expect(responses["local-template-missing"]).toMatch(/^400 .*does not exist/);
    }
  });

  it("lets no secret or personal data out of any log, span or metric, and no secret out of an API response", async () => {
    const telemetry = {
      "broker logs": brokerLogger.text(),
      "gateway logs": gatewayLines.join("\n"),
      "provider logs": readFileSync(providerLog, "utf8"),
      "broker spans": (await tracing.text()),
      "exported spans (provider, gateway)": collector.bodies.map((entry) => entry.body).join("\n"),
      "broker metrics": metricsText,
      "control runtime log": controlLines.join("\n"),
      "registered gateway logs": registeredLines.join("\n"),
      "agent logs": agentLogger.text(),
      // Its JSON lines are telemetry; the lines it prints for the person (the data path) are not.
      "local server logs": localLines.filter((line) => line.startsWith("{")).join("\n"),
    };
    expect(leakReport(telemetry, responses, { ...NAMES, ...generated, ...controlIds, ...minted, LOCAL_USER, ORG, ...(localToken ? { localToken } : {}) })).toEqual({});
    for (const [name, text] of Object.entries(telemetry)) expect(text, name).not.toContain(CLIENT_IP);
    // A preview's port is the environment's own: not its runtime name, its hostname or its path.
    for (const [name, text] of Object.entries(telemetry)) {
      for (const port of [previewPort, previewClosedPort]) {
        expect(text, name).not.toMatch(new RegExp(`(--p|/p|"p)${port}\\b`));
        expect(text, name).not.toContain(`${PREVIEW_SUFFIX}:`);
      }
    }
  });

  it("signs with the fixed key, which holds none of the names it looks for", () => {
    expect(broker.broker.signer.jwks.keys.map((key) => key.kid)).toEqual([SIGNING_KEY.kid]);
    expect(leakReport({ "signing key": JSON.stringify(SIGNING_KEY) }, {}, { ...NAMES, ...generated, ...controlIds, ...(localToken ? { localToken } : {}) })).toEqual({});
  });

  it("still tells the caller what failed, with the names they chose", () => {
    expect(responses["template-by-name"]).toContain(environmentName);
    expect(responses["create-named-taken"]).toContain(NAMES.named);
    expect(responses["provider-error"]).toContain("provider failed");
    expect(responses["fork-taken"]).toContain(NAMES.forkName);
    expect(responses["restore-missing"]).toContain(NAMES.snapshotName);
    expect(responses["snapshot-delete-restoring"]).toMatch(/^409 /);
    expect(responses["snapshot-delete-restoring"]).toContain(NAMES.forkName);
    expect(responses["org-fork-plan"]).toMatch(/^200 /);
    expect(responses["org-fork-personal-refused"]).toMatch(/^403 .*admin role/);
    expect(responses["org-fork-personal-refused"]).toContain(NAMES.orgEnv);
    expect(responses["org-restore-personal-refused"]).toMatch(/^403 .*admin role/);
  });

  it("carries the same pseudonym for the same user and one hash for the client address on one day", () => {
    // The run WebSocket comes from the test's own socket (WebSocket cannot bind CLIENT_IP), so its line is left out.
    const requests = brokerLogger.lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.msg === "Request" && line.user_id && !(line.method === "GET" && line.route === "/v1/environments/{id}:run"));
    // Phase 4 adds the local account, the root admin, and the person signed in through the IdP (who may be another user id).
    const seen = new Set(requests.map((line) => line.user_id));
    expect(seen.has(pseudonym(username))).toBe(true);
    expect([...seen].filter((id) => ![...users].some((user) => pseudonym(user) === id))).toEqual([]);
    expect(new Set(requests.map((line) => line.client_ip)).size).toBe(1);
    expect(requests[0]!.client_ip).toMatch(/^[0-9a-f]{16}$/);
  });
});

/**
 * Phase 8: billing, in cloud mode with payments on, against the fake of Paddle's API. The buyer is the leak test's
 * person (their email, name, cardholder name and address), and Paddle's ids name them too: the billing routes, a
 * checkout paid, webhooks (one forged), the seat sync and the reconcile, and Paddle errors whose detail repeats the
 * buyer and whose message names their ids. None of it may reach a log, span or metric.
 */
describe("leak test: billing (cloud mode, Paddle)", () => {
  const billingLogger = capturingLogger("islet-broker");
  const billingResponses: Record<string, string> = {};
  const WEBHOOK_SECRET = "pdl_ntfset_leak0webhook0secret0abc";
  const ADDRESS = { first_line: "12 Quillfeather Lane", city: "Brambleford", postal_code: "QX9 7ZZ", country_code: "GB" };
  const BILLING_ORG = `${username}-books`;
  const BROKEN_TXN = "txn_01leakbroken0applying";
  const buyer = { email, name: displayName, cardholder: displayName, address: ADDRESS };
  let cloud: RunningBroker;
  let paddle: FakePaddle;
  let metrics = "";
  const as = (token: string) => async (name: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${cloud.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "user-agent": userAgent, "x-forwarded-for": `${ipv4}, ${ipv6}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    billingResponses[name] = `${response.status} ${text}`;
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
  };
  // The broker's and Paddle's clock, moved on by the test: billing-sync's interval, and an org's notice running out.
  let clock = Date.now();
  const pause = async () => {
    clock += 1100;
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const billingDb = testDb();
  const LAB_ORG = `${username}-lab`;
  const ATTIC_ORG = `${username}-attic`;
  const SHELF_ORG = `${username}-shelf`;

  beforeAll(async () => {
    clock = Date.now();
    paddle = new FakePaddle({ apiKey: LEAK_SECRETS.paddleKey, webhookSecret: WEBHOOK_SECRET, prices: { pri_01leakmonth: { interval: "month", unitCents: 500 }, pri_01leakyear: { interval: "year", unitCents: 4800 } }, now: () => clock });
    await paddle.listen();
    const config = testConfig(join(dir, "billing-data"), {
      mode: "cloud",
      agents: { custody: "broker" },
      auth: { tokens: { [TOKEN]: { user: username, name: displayName }, [TOKENS.bob]: { user: "bob" }, [TOKENS.root]: { user: "root", admin: true } } },
      telemetry: { metrics: { listen: { host: "127.0.0.1", port: 0 } } },
      billing: { payments: { provider: "paddle", paddle: { apiUrl: paddle.url, prices: { month: "pri_01leakmonth", year: "pri_01leakyear" }, allowPrivate: ["127.0.0.1/32"] } }, seatSyncDelaySeconds: 0, syncSeconds: 1 },
    });
    const env = { PADDLE_API_KEY: LEAK_SECRETS.paddleKey, PADDLE_WEBHOOK_SECRET: WEBHOOK_SECRET, CRON_SECRET };
    // Paddle as configured, but one event fails while it is applied, its error repeating the whole body: the Paddle
    // ids and the buyer's name, email, address and card that the adapter marked personal when it verified it.
    const real = (await import("./billing/index.ts")).configuredProvider(config, env, () => clock)!;
    const paymentProvider = {
      ...real,
      async verifyWebhook(headers: Record<string, string | string[] | undefined>, body: Uint8Array) {
        const event = await real.verifyWebhook(headers, body);
        if (!Buffer.from(body).toString("utf8").includes(BROKEN_TXN)) return event;
        return Object.defineProperty({ ...event }, "subscriptionRef", {
          enumerable: true,
          get: () => {
            throw new Error(`could not apply ${Buffer.from(body).toString("utf8")}`);
          },
        });
      },
    };
    cloud = await startBroker(config, { db: billingDb, providers: { local: inProcessClient(memoryProvider({ readyAfterMs: 0 })) }, now: () => clock, policy, templates, reaper: false, logger: billingLogger, env, paymentProvider });
    paddle.options.webhookUrl = `${cloud.url}/v1/billing/paddle`;
    const ada = as(TOKEN);
    const bob = as(TOKENS.bob);
    const tick = (name: string) => as(CRON_SECRET)(name, "POST", "/internal/tick/billing-sync");
    await bob("bob-me", "GET", "/v1/me");
    await ada("org", "POST", "/v1/orgs", { slug: BILLING_ORG, name: `${displayName}'s books` });
    await ada("billing-view-notice", "GET", `/v1/orgs/${BILLING_ORG}/billing`);
    // A checkout Paddle refuses, its detail repeating the buyer; then one paid.
    paddle.failures.push({ match: /^POST \/transactions$/, status: 400, error: { type: "request_error", code: "bad_request", detail: `${displayName} <${email}> at ${ADDRESS.first_line}` } });
    await ada("checkout-refused", "POST", `/v1/orgs/${BILLING_ORG}/billing:checkout`, { interval: "month" });
    const checkout = await ada("checkout", "POST", `/v1/orgs/${BILLING_ORG}/billing:checkout`, { interval: "year" });
    const sub = await paddle.completeCheckout(checkout.body.url as string, buyer);
    await ada("billing-view", "GET", `/v1/orgs/${BILLING_ORG}/billing`);
    await ada("portal", "POST", `/v1/orgs/${BILLING_ORG}/billing:portal`);
    // The portal fails at Paddle: the error names the customer and subscription, its detail the buyer.
    paddle.failures.push({ match: /^POST \/customers\/.+\/portal-sessions$/, status: 500, error: { type: "api_error", code: "internal_error", detail: `portal for ${email} (${sub.customer_id})` } });
    await ada("portal-fails", "POST", `/v1/orgs/${BILLING_ORG}/billing:portal`);
    const invoices = await ada("invoices", "GET", `/v1/orgs/${BILLING_ORG}/billing/invoices`);
    const invoiceId = ((invoices.body.items as { id: string }[] | undefined) ?? [])[0]?.id ?? "txn_01none";
    await ada("invoice", "GET", `/v1/orgs/${BILLING_ORG}/billing/invoices/${invoiceId}`);
    paddle.failures.push({ match: /^GET \/transactions\/[^/]+$/, status: 503, error: { type: "api_error", code: "service_unavailable", detail: `invoice of ${displayName}` } });
    await ada("invoice-fails", "GET", `/v1/orgs/${BILLING_ORG}/billing/invoices/${invoiceId}`);
    // Seats: bob joins, and Paddle refuses the change once (naming the buyer), then takes it.
    await ada("member", "POST", `/v1/orgs/${BILLING_ORG}/members`, { user: "bob" });
    paddle.failures.push({ match: /^PATCH \/subscriptions\//, status: 500, error: { type: "api_error", code: "internal_error", detail: `cannot bill ${email} at ${ADDRESS.postal_code}` } });
    await tick("tick-seats-fail");
    await pause();
    await tick("tick-seats");
    // Paddle's own events about the person, a payment failing and recovering, and one forged.
    await paddle.updateCustomer(sub.customer_id, { email: `new.${email}`, name: `${displayName} Byron` });
    clock += 1000;
    await paddle.failPayment(sub.id, buyer);
    clock += 1000;
    await paddle.recoverPayment(sub.id, buyer);
    const forged = { ...paddle.events.at(-1)!, event_id: "evt_01forgedleak" };
    billingResponses["webhook-forged"] = JSON.stringify(await paddle.send(forged, { secret: "not-the-secret" }));
    billingResponses["webhook-replayed"] = JSON.stringify(await paddle.send(paddle.events.at(-1)!));
    // A payment event that fails while it is applied, with the customer and address included (Paddle's `include`).
    const failed = paddle.events.findLast((e) => e.event_type === "transaction.payment_failed")!.data;
    const broken = await paddle.emit("transaction.payment_failed", {
      ...failed,
      id: BROKEN_TXN,
      customer: { id: sub.customer_id, name: displayName, email, status: "active" },
      address: { id: failed.address_id, ...ADDRESS },
    });
    billingResponses["webhook-broken"] = String(paddle.deliveries.find((d) => d.eventId === broken.event_id)?.status);
    // A webhook lost, found by the reconcile, whose listing Paddle fails once.
    paddle.deliver = false;
    clock += 1000;
    await paddle.cancel(sub.id, { scheduled: true });
    paddle.deliver = true;
    paddle.failures.push({ match: /^GET \/subscriptions$/, status: 500, error: { type: "api_error", code: "internal_error", detail: `list for ${email}` } });
    await pause();
    await tick("tick-reconcile-fails");
    await pause();
    await tick("tick-reconcile");
    await ada("org-delete-refused", "DELETE", `/v1/orgs/${BILLING_ORG}`);
    const root = as(TOKENS.root);
    const orgIdOf = async (slug: string) => (await billingDb.query("select id from orgs where slug = $1", [slug])).rows[0]!.id as string;

    // The operator's path: a subscription support made in Paddle's dashboard, listed, bound (Paddle failing once,
    // naming the buyer), and its conflict resolved.
    await ada("org-shelf", "POST", "/v1/orgs", { slug: SHELF_ORG, name: `${displayName}'s shelf` });
    const outside = await fetch(`${paddle.url}/transactions`, {
      method: "POST",
      headers: { authorization: `Bearer ${LEAK_SECRETS.paddleKey}`, "paddle-version": "1", "content-type": "application/json" },
      body: JSON.stringify({ items: [{ price_id: "pri_01leakyear", quantity: 1 }], custom_data: { islet_org: "org_01leaknosuchorg" } }),
    });
    const dashboard = await paddle.completeCheckout(((await outside.json()) as { data: { checkout: { url: string } } }).data.checkout.url, buyer);
    const listed = await root("conflicts", "GET", "/v1/billing/conflicts");
    paddle.failures.push({ match: /^GET \/subscriptions\/[^/]+$/, status: 500, error: { type: "api_error", code: "internal_error", detail: `subscription of ${email} (${dashboard.id})` } });
    await root("bind-fails", "POST", `/v1/billing/subscriptions/${dashboard.id}:bind`, { org: SHELF_ORG });
    await root("bind", "POST", `/v1/billing/subscriptions/${dashboard.id}:bind`, { org: SHELF_ORG });
    await root("resolve", "POST", `/v1/billing/conflicts/${((listed.body.items as { id: string }[] | undefined) ?? [])[0]?.id ?? "1"}:resolve`, {});

    // A deleted org's purchase (two payments, its webhooks late): canceled, one refund refused and one meeting an
    // outage, both errors naming the buyer; then billing-sync's retry refunds them.
    await ada("org-attic", "POST", "/v1/orgs", { slug: ATTIC_ORG, name: `${displayName}'s attic` });
    const attic = await ada("attic-checkout", "POST", `/v1/orgs/${ATTIC_ORG}/billing:checkout`, { interval: "month" });
    paddle.deliver = false;
    const atticSub = await paddle.completeCheckout(attic.body.url as string, buyer);
    clock += 1000;
    await paddle.recoverPayment(atticSub.id, buyer);
    await billingDb.query("update orgs set deleted_at = now() where slug = $1", [ATTIC_ORG]);
    paddle.deliver = true;
    paddle.failures.push({ match: /^POST \/adjustments$/, status: 400, error: { type: "request_error", code: "adjustment_transaction_not_refundable", detail: `card of ${displayName} at ${ADDRESS.first_line}` } });
    paddle.failures.push({ match: /^POST \/adjustments$/, status: 503, error: { type: "api_error", code: "service_unavailable", detail: `refund for ${email}` } });
    await pause();
    await tick("tick-refund");
    await pause();
    await tick("tick-refund-retry");

    // Round 4: the shelf is deleted with its bound subscription live, and billing-sync's sweep meets Paddle failing on
    // it (the error naming the buyer and the subscription), then cancels and refunds it. Paddle then approves one
    // refund and rejects the others, by adjustment.updated.
    await billingDb.query("update orgs set deleted_at = now() where slug = $1", [SHELF_ORG]);
    paddle.failures.push({ match: /^GET \/subscriptions\/[^/]+$/, status: 500, error: { type: "api_error", code: "internal_error", detail: `subscription of ${email} (${dashboard.id})` } });
    paddle.failures.push({ match: /^GET \/subscriptions$/, status: 503, error: { type: "api_error", code: "service_unavailable", detail: `list for ${email}` } });
    await pause();
    await tick("tick-sweep-fails");
    await pause();
    await tick("tick-sweep");
    await paddle.settled();
    for (const [i, adjustment] of paddle.adjustments.entries()) await paddle.settleRefund(adjustment.id, i === 0 ? "approved" : "rejected");
    await root("conflicts-refunds", "GET", "/v1/billing/conflicts?all=true");

    // A checkout of an admin made a member while another broker holds the org's checkout lock: billing-sync closes
    // it, Paddle failing once.
    await ada("org-lab", "POST", "/v1/orgs", { slug: LAB_ORG, name: `${displayName}'s lab` });
    await ada("lab-bob", "POST", `/v1/orgs/${LAB_ORG}/members`, { user: "bob", role: "admin" });
    await bob("lab-checkout", "POST", `/v1/orgs/${LAB_ORG}/billing:checkout`, { interval: "month" });
    await billingDb.query("insert into billing_checkout_locks (org_id, at, holder) values ($1, $2, 'another broker')", [await orgIdOf(LAB_ORG), new Date(clock).toISOString()]);
    await ada("lab-bob-member", "POST", `/v1/orgs/${LAB_ORG}/members`, { user: "bob", role: "member" });
    await billingDb.query("delete from billing_checkout_locks");
    paddle.failures.push({ match: /^GET \/transactions\/[^/]+$/, status: 500, error: { type: "api_error", code: "internal_error", detail: `checkout of ${email}` } });
    await pause();
    await tick("tick-stale-fails");
    await pause();
    await tick("tick-stale");

    // The lab loses Team (its notice ends with no subscription): billing-sync closes the port its admin opened on an
    // environment of ada's.
    await ada("lab-bob-admin", "POST", `/v1/orgs/${LAB_ORG}/members`, { user: "bob", role: "admin" });
    const labEnv = await ada("lab-env", "POST", "/v1/environments", { template: "default", name: "labapp", org: LAB_ORG });
    await bob("lab-port", "POST", `/v1/environments/${labEnv.body.envId as string}/ports`, { port: 3000 });
    clock += 31 * 86_400_000;
    await tick("tick-lapse");
    await ada("lab-ports", "GET", `/v1/environments/${labEnv.body.envId as string}/ports`);
    metrics = await (await fetch(`${cloud.metricsUrl}/metrics`)).text();
  });

  afterAll(async () => {
    await cloud?.close();
    await paddle?.close();
  });

  it("exercised every billing path", () => {
    expect(billingResponses["checkout-refused"]).toMatch(/^503 .*bad_request/);
    expect(billingResponses.checkout).toMatch(/^200 .*checkout\.paddle\.test/);
    expect(billingResponses["billing-view"]).toMatch(/^200 .*"status":"active"/);
    expect(billingResponses.portal).toMatch(/^200 .*customer-portal/);
    expect(billingResponses["portal-fails"]).toMatch(/^503 .*internal_error/);
    expect(billingResponses.invoices).toMatch(/^200 .*"txn_/);
    expect(billingResponses.invoice).toMatch(/^200 .*invoices/);
    expect(billingResponses["invoice-fails"]).toMatch(/^503 /);
    expect(billingResponses["tick-seats-fail"]).toMatch(/"failed":1/);
    expect(billingResponses["tick-seats"]).toMatch(/"seats":1/);
    expect(billingResponses["tick-reconcile-fails"]).toMatch(/"failed":1/);
    expect(billingResponses["tick-reconcile"]).toMatch(/"reconciled":[1-9]/);
    expect(JSON.parse(billingResponses["webhook-forged"]!).status).toBe(401);
    expect(JSON.parse(billingResponses["webhook-replayed"]!).body).toContain('"duplicate":true');
    expect(billingResponses["webhook-broken"]).toBe("500");
    expect(billingLogger.text()).toContain("A payment webhook could not be applied");
    expect(billingResponses["org-delete-refused"]).toMatch(/^409 /);
    expect(paddle.deliveries.filter((d) => d.status === 200).length).toBeGreaterThanOrEqual(8);
    expect(billingLogger.text()).toContain("Payment webhook received");
    expect(billingLogger.text()).toContain("A subscription's seats could not be updated");
    expect(billingLogger.text()).toContain("The billing reconcile could not list subscriptions");
    // Round 3: the operator's path, a deleted org's refund, a stale checkout and a lapse, each with Paddle failing.
    expect(billingResponses.conflicts).toMatch(/^200 .*"kind":"unbound"/);
    expect(billingResponses["bind-fails"]).toMatch(/^503 .*internal_error/);
    expect(billingResponses.bind).toMatch(/^200 .*"status":"active"/);
    expect(billingResponses.resolve).toMatch(/^200 .*"resolvedBy":"root"/);
    expect(billingResponses["tick-refund"]).toMatch(/"reconciled":[1-9]/);
    expect(billingResponses["tick-refund-retry"]).toMatch(/"refunds":1/);
    expect(billingLogger.text()).toContain("A deleted org's purchase could not be refunded yet");
    // Round 4: the sweep's failure, logged for its row; refunds approved and rejected.
    expect(billingResponses["tick-sweep-fails"]).toMatch(/"failed":2/);
    expect(billingResponses["tick-sweep-fails"]).not.toMatch(/"deletedOrgs"/);
    expect(billingLogger.text()).toContain("A deleted org's subscription could not be canceled yet");
    expect(billingResponses["tick-sweep"]).toMatch(/"deletedOrgs":1/);
    expect(paddle.adjustments.map((a) => a.status)).toEqual(["approved", "rejected", "rejected"]);
    expect(billingResponses["conflicts-refunds"]).toMatch(/refunded in full: 1 payment .*refund rejected by the provider: 1 payment/);
    expect(billingResponses["conflicts-refunds"]).toMatch(/refund rejected by the provider: 1 payment \(txn_[a-z0-9]+\); refund it by hand/);
    expect(billingResponses["lab-bob-member"]).toMatch(/^200 /);
    expect(billingLogger.text()).toContain("A checkout of someone who is no longer an org's admin could not be closed yet");
    expect(billingResponses["tick-stale-fails"]).toMatch(/"failed":1/);
    expect(billingResponses["tick-stale"]).toMatch(/"checkoutsClosed":1/);
    expect(billingResponses["lab-port"]).toMatch(/^200 /);
    expect(billingResponses["tick-lapse"]).toMatch(/"teamLost":1/);
    expect(billingResponses["lab-ports"]).toMatch(/^200 \{"items":\[\]\}/);
  });

  it("lets no buyer's data, Paddle id or payment secret out of any log, span or metric", async () => {
    const personal: Record<string, string> = { BILLING_ORG, LAB_ORG, ATTIC_ORG, SHELF_ORG, WEBHOOK_SECRET, BROKEN_TXN, newEmail: `new.${email}`, street: ADDRESS.first_line, city: ADDRESS.city, postal: ADDRESS.postal_code };
    for (const each of [...paddle.customers.keys(), ...paddle.subscriptions.keys(), ...paddle.transactions.keys(), ...paddle.adjustments.map((a) => a.id)]) personal[each] = each;
    for (const event of paddle.events) if (typeof event.data.address_id === "string") personal[event.data.address_id] = event.data.address_id;
    const telemetry = { "billing broker logs": billingLogger.text(), "billing broker spans": await tracing.text(), "billing broker metrics": metrics };
    expect(leakReport(telemetry, billingResponses, personal)).toEqual({});
    // Nor the card: its last four digits, as Paddle sends them.
    for (const [name, text] of Object.entries(telemetry)) expect(text, name).not.toContain('"4242"');
  });
});
