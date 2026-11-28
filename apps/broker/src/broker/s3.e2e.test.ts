import { expect, it } from "vitest";
import { s3Store } from "./snapshot-store.ts";

/**
 * Against a real S3 (or MinIO, Ceph RGW, moto with auth on) that checks signatures:
 *   HANGAR_S3_E2E_ENDPOINT=http://127.0.0.1:9000 HANGAR_S3_E2E_BUCKET=snaps \
 *   HANGAR_S3_E2E_KEY=… HANGAR_S3_E2E_SECRET=… vitest run apps/broker/src/broker/s3.e2e.test.ts
 */
const endpoint = process.env.HANGAR_S3_E2E_ENDPOINT;

it.skipIf(!endpoint)("round-trips through an S3 server that verifies SigV4, and a wrong secret is refused", async () => {
  const store = (secret: string) =>
    s3Store({
      endpoint: endpoint!,
      region: process.env.HANGAR_S3_E2E_REGION ?? "us-east-1",
      bucket: process.env.HANGAR_S3_E2E_BUCKET ?? "snaps",
      prefix: "hangar-e2e/",
      forcePathStyle: process.env.HANGAR_S3_E2E_PATH_STYLE !== "false",
      credentials: () => ({ accessKeyId: process.env.HANGAR_S3_E2E_KEY!, secretAccessKey: secret }),
    });
  const good = store(process.env.HANGAR_S3_E2E_SECRET!);
  const key = `e2e/env-e2e/snap-${Date.now()}.tar.gz`;
  const body = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251));
  await good.put(key, body);
  expect(await good.get(key)).toEqual(body);
  await good.delete(key);
  expect(await good.get(key)).toBeUndefined();
  await expect(store("wrong-secret").put(key, body)).rejects.toMatchObject({ code: "forbidden" });
});
