import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StoreView, switchValue, type StoreUpdate } from "@hangar/protocol";
import { clientFor } from "../api.ts";
import { parse, positionals } from "../args.ts";
import { interactive, json, next, UsageError, type Ctx } from "../io.ts";
import type { Command } from "../registry.ts";

/**
 * `hangar bucket update <name>`: a snapshot bucket of your own (PATCH /v1/stores/{name}), for keys rotated at the
 * bucket, or a moved endpoint. The broker tests the bucket with what is given (a put, get and delete) before it
 * saves anything; snapshots it kept because the bucket could not be reached can then be deleted again.
 */
const bucketUpdateUsage = `usage: hangar bucket update <name> [options]

Change one of your snapshot buckets: new keys (rotated at the bucket), or a
new endpoint or region. Hangar tries a put, a get and a delete with what you
give before it saves anything; a value you leave out stays as it is. The
bucket and folder of one that holds snapshots cannot change.

  --access-key-id <id>         the new access key id; the secret is asked for
  --secret-access-key <@file>  the new secret access key, read from a file
                               (asked for at a terminal when left out)
  --endpoint <url>             e.g. https://s3.eu-west-1.amazonaws.com
  --region <region>
  --bucket <bucket>
  --prefix <folder/>
  --path-style <true|false>    the bucket in the path (MinIO, Ceph)
  --org <slug>                 an org's bucket (its admins)
  --json                       print the bucket as JSON
`;

async function bucketUpdate(argv: string[], ctx: Ctx): Promise<number> {
  const { values, positionals: rest } = parse(
    argv,
    {
      "access-key-id": { type: "string" },
      "secret-access-key": { type: "string" },
      endpoint: { type: "string" },
      region: { type: "string" },
      bucket: { type: "string" },
      prefix: { type: "string" },
      "path-style": { type: "string" },
      org: { type: "string" },
      json: { type: "boolean" },
    },
    bucketUpdateUsage,
  );
  const [name] = positionals(rest, ["name"], bucketUpdateUsage);
  let secret = values["secret-access-key"];
  // A secret on the command line ends up in shell history: only from a file, or asked for.
  if (secret !== undefined && !secret.startsWith("@")) throw new UsageError("--secret-access-key reads the key from a file: --secret-access-key @key.txt (or leave it out to be asked)", bucketUpdateUsage);
  if (secret !== undefined) {
    try {
      secret = readFileSync(resolve(ctx.cwd, secret.slice(1)), "utf8").trim();
    } catch {
      throw new UsageError(`cannot read ${secret.slice(1)}`, bucketUpdateUsage);
    }
  }
  if (values["access-key-id"] && secret === undefined) {
    if (!interactive(ctx)) throw new UsageError("new keys need the secret access key too: --secret-access-key @file", bucketUpdateUsage);
    secret = (await ctx.promptSecret("Secret access key: ")).trim();
  }
  const body: StoreUpdate = {
    ...(values["access-key-id"] ? { accessKeyId: values["access-key-id"] } : {}),
    ...(secret ? { secretAccessKey: secret } : {}),
    ...(values.endpoint ? { endpoint: values.endpoint } : {}),
    ...(values.region ? { region: values.region } : {}),
    ...(values.bucket ? { bucket: values.bucket } : {}),
    ...(values.prefix !== undefined ? { prefix: values.prefix } : {}),
    ...(values["path-style"] !== undefined ? { forcePathStyle: switchValue(values["path-style"], false) } : {}),
  };
  if (!Object.keys(body).length) throw new UsageError("nothing to change: give new keys or settings", bucketUpdateUsage);
  const saved = await clientFor(ctx).json(StoreView.loose(), "PATCH", `/v1/stores/${encodeURIComponent(name!)}`, { body, query: { org: values.org } });
  if (values.json) ctx.out(json(saved));
  else ctx.out(`bucket ${saved.name} updated: it worked with what you gave (a put, a get and a delete)\n${next("hangar storage, to delete snapshots kept while it could not be reached")}`);
  return 0;
}

export const bucketCommands: Command[] = [{ path: ["bucket", "update"], args: "<name>", section: "Cost and storage", summary: "change a snapshot bucket's keys or settings", usage: bucketUpdateUsage, run: bucketUpdate }];
