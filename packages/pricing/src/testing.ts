import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PriceSheet } from "./sheet.ts";

/**
 * A price server for tests: answers `GET /<cloud>/<region>.json` with the sheets it holds, as a live source's
 * endpoint would (httpLivePricing). It counts what it was asked, so a test can show nothing reached it.
 */
export async function startPriceServer(sheets: PriceSheet[]): Promise<{ url: string; asked: string[]; sheets: PriceSheet[]; close(): Promise<void> }> {
  const asked: string[] = [];
  const server: Server = createServer((req, res) => {
    asked.push(req.url ?? "");
    const match = /^\/([^/]+)\/([^/]+)\.json$/.exec(req.url ?? "");
    const sheet = match && sheets.find((each) => each.cloud === decodeURIComponent(match[1]!) && each.region === decodeURIComponent(match[2]!));
    if (!sheet) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(sheet));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, asked, sheets, close: () => new Promise((done) => server.close(() => done())) };
}
