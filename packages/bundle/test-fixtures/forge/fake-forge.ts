// A GitHub- and GitLab-shaped forge with git smart HTTP (git http-backend), and the broker's
// credentials endpoint, for the bundle's Docker test. Runs in a sidecar with the bundle's node; node builtins only.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";

const ROOT = "/srv/git";
const USERS: Record<string, { kind: "github" | "gitlab"; username: string; token: string; account: string }> = {
  "github.test": { kind: "github", username: "x-access-token", token: "gho-forge-test", account: "alice-gh" },
  "gitlab.test": { kind: "gitlab", username: "oauth2", token: "glo-forge-test", account: "alice-gl" },
};
const ENV_TOKEN = "islv_forge_test";

const git = (...args: string[]) => execFileSync("git", args, { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
git("init", "-q", "-b", "main", "/tmp/seed");
git("-C", "/tmp/seed", "commit", "-q", "--allow-empty", "-m", "seed");
for (const host of Object.keys(USERS)) {
  git("clone", "-q", "--bare", "/tmp/seed", `${ROOT}/${host}/demo.git`);
  git("-C", `${ROOT}/${host}/demo.git`, "config", "http.receivepack", "true");
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

function gitBackend(req: IncomingMessage, res: ServerResponse, host: string, url: URL) {
  const user = USERS[host]!;
  const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
  if (basic !== Buffer.from(`${user.username}:${user.token}`).toString("base64")) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="forge"' });
    return res.end();
  }
  const child = spawn("git", ["http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: `${ROOT}/${host}`,
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: user.account,
      REQUEST_METHOD: req.method ?? "GET",
      PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      ...(req.headers["content-encoding"] ? { HTTP_CONTENT_ENCODING: req.headers["content-encoding"] } : {}),
    },
  });
  req.pipe(child.stdin);
  let head = Buffer.alloc(0);
  let sent = false;
  child.stdout.on("data", (chunk: Buffer) => {
    if (sent) return void res.write(chunk);
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf("\r\n\r\n");
    if (end === -1) return;
    const headers: Record<string, string> = {};
    let status = 200;
    for (const line of head.subarray(0, end).toString().split("\r\n")) {
      const [key, ...value] = line.split(":");
      if (key!.toLowerCase() === "status") status = Number.parseInt(value.join(":").trim(), 10);
      else headers[key!] = value.join(":").trim();
    }
    res.writeHead(status, headers);
    res.write(head.subarray(end + 4));
    sent = true;
  });
  child.on("close", () => res.end());
}

function forge(req: IncomingMessage, res: ServerResponse) {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  const url = new URL(req.url ?? "/", `https://${host}`);
  const user = USERS[host];
  if (!user) return json(res, 404, { message: `unknown host ${host}` });
  if (url.pathname.includes(".git/")) return gitBackend(req, res, host, url);
  const token = /^(?:token|bearer) (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? (req.headers["private-token"] as string | undefined);
  if (token !== user.token) return json(res, 401, { message: "401 Unauthorized" });
  if (user.kind === "github") {
    const scopes = { "x-oauth-scopes": "repo, read:org, workflow" };
    if (url.pathname === "/api/v3/" || url.pathname === "/api/v3") return json(res, 200, {}, scopes);
    if (url.pathname === "/api/v3/user") return json(res, 200, { login: user.account }, scopes);
    if (url.pathname === "/api/graphql") return json(res, 200, { data: { viewer: { login: user.account } } }, scopes);
  } else {
    if (url.pathname === "/api/v4/user") return json(res, 200, { id: 1, username: user.account, name: "Alice" });
    if (url.pathname === "/api/v4/version") return json(res, 200, { version: "17.11.0", revision: "abc" });
    if (url.pathname === "/api/v4/personal_access_tokens/self") return json(res, 200, { scopes: ["api"], active: true });
  }
  json(res, 404, { message: `no route ${req.method} ${url.pathname}` });
}

createHttps({ cert: readFileSync("/certs/server.pem"), key: readFileSync("/certs/server.key") }, forge).listen(443);

createHttp((req, res) => {
  if (req.url !== "/v1/environment/credentials" || req.headers.authorization !== `Bearer ${ENV_TOKEN}`) return json(res, 401, { error: { code: "unauthorized", message: "invalid environment credential" } });
  json(res, 200, {
    forges: Object.entries(USERS).map(([host, user]) => ({ host, kind: user.kind, token: user.token, username: user.username, account: user.account, apiHost: host })),
  });
}).listen(80, () => process.stdout.write("fake forge ready\n"));
