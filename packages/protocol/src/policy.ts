import { z } from "zod";

const Glob = z.string();

/** policy.yaml: operator-owned; a spec can request capabilities, only policy grants them. */
export const Policy = z.strictObject({
  apiVersion: z.literal("hangar/1"),
  kind: z.literal("Policy"),
  images: z.strictObject({ allow: z.array(Glob).default([]) }).default({ allow: [] }),
  features: z.strictObject({ allow: z.array(Glob).default([]) }).default({ allow: [] }),
  repos: z.strictObject({ allow: z.array(Glob).default(["**"]) }).default({ allow: ["**"] }),
  networkProfiles: z
    .record(z.string(), z.strictObject({ egress: z.array(z.string()).default([]), default: z.boolean().optional() }))
    .default({}),
  secrets: z
    .record(
      z.string(),
      z.strictObject({
        /** env:NAME, file:/path, user:<provider> (per-user credential), or vault:<path>#<key>. */
        from: z.string(),
        allow: z.array(z.string()).default(["*"]),
      }),
    )
    .default({}),
  mcp: z
    .strictObject({ allowHttp: z.array(Glob).default([]), allowStdio: z.array(Glob).default([]) })
    .default({ allowHttp: [], allowStdio: [] }),
  skills: z.strictObject({ allow: z.array(Glob).default([]) }).default({ allow: [] }),
  runtimes: z.strictObject({ allow: z.array(Glob).default(["**"]) }).default({ allow: ["**"] }),
  limits: z
    .strictObject({
      perEnv: z
        .strictObject({ cpus: z.number().optional(), memory: z.string().optional(), storage: z.string().optional() })
        .default({}),
      perUser: z.strictObject({ running: z.number().default(4), total: z.number().default(20) }).default({ running: 4, total: 20 }),
    })
    .default({ perEnv: {}, perUser: { running: 4, total: 20 } }),
  runtime: z
    .strictObject({ isolation: z.enum(["standard", "sandboxed"]).default("standard") })
    .default({ isolation: "standard" }),
});
export type Policy = z.infer<typeof Policy>;
