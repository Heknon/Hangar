import { z } from "zod";
import { CONTROL_PORT } from "./control.ts";
import { Duration } from "./spec.ts";

/**
 * Ports and previews (next.md section 4). An environment's port is exposed by registering it; its preview is
 * served by the gateway at the reserved runtime name `p<port>` (`https://<envId>--p3000.<gatewayHostSuffix>/`,
 * or `/e/<envId>/p3000/`), carried to `127.0.0.1:<port>` inside by the control runtime's tcp channel. Nothing
 * else of the environment is reachable through a preview. docs/architecture.md, "Ports and previews".
 */

/** A port inside an environment that can be previewed or forwarded: any but the control runtime's own. */
export const PortNumber = z
  .number()
  .int()
  .min(1)
  .max(65_535)
  .refine((port) => port !== CONTROL_PORT, { message: `port ${CONTROL_PORT} is the control runtime's own and cannot be exposed` });

/** `private`: only people who may connect to the environment. `link`: also anyone holding a share link, until it expires or is revoked. */
export const PortVisibility = z.enum(["private", "link"]);
export type PortVisibility = z.infer<typeof PortVisibility>;

/**
 * POST /v1/environments/{id}/ports: expose a port, `private` unless `visibility` says otherwise. Again for an
 * exposed port: `visibility` changes it (`private` revokes its links); without one, it stays as it is.
 */
export const ExposePortRequest = z.object({
  port: PortNumber,
  protocol: z.literal("http").default("http"),
  visibility: PortVisibility.optional(),
});
export type ExposePortRequest = z.infer<typeof ExposePortRequest>;

/** A share link's own fields; its secret is in `url` only when it is created, and never again. */
export const PreviewLinkInfo = z.object({
  id: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type PreviewLinkInfo = z.infer<typeof PreviewLinkInfo>;

/** An exposed port and its preview URL (the URL needs a token or a link to open; the console's `/open` gets one). */
export const ExposedPort = z.object({
  port: z.number().int(),
  protocol: z.literal("http"),
  visibility: PortVisibility,
  /** The preview's URL, without a token. */
  url: z.string(),
  createdAt: z.string(),
  /** `devcontainer.json`'s forwardPorts, or a person (`hangar port preview`, the console, the API). */
  source: z.enum(["forwardPorts", "user"]),
  /** Links that have not expired or been revoked. */
  links: z.array(PreviewLinkInfo),
});
export type ExposedPort = z.infer<typeof ExposedPort>;

export const PortList = z.object({ items: z.array(ExposedPort) });
export type PortList = z.infer<typeof PortList>;

/** POST /v1/environments/{id}/ports/{port}/links. Default 1h; policy's `ports.linkMaxTtl` caps it. */
export const CreatePreviewLinkRequest = z.object({ expiresIn: Duration.optional() });
export type CreatePreviewLinkRequest = z.infer<typeof CreatePreviewLinkRequest>;

/** A share link as created: `url` carries its secret, shown once. */
export const PreviewLink = PreviewLinkInfo.extend({ port: z.number().int(), url: z.string() });
export type PreviewLink = z.infer<typeof PreviewLink>;

/** The prefix of a share link's secret, so the redactor knows one. */
export const PREVIEW_LINK_PREFIX = "hgl_";
/** The query parameter a share link carries its secret in; the gateway turns it into a cookie of the same name. */
export const PREVIEW_LINK_PARAM = "hangar_link";

/** The runtime name a port's preview is routed by. Runtime manifests may not take a name of this shape. */
export const PREVIEW_RUNTIME = /^p([1-9][0-9]{0,4})$/;
export const previewRuntime = (port: number) => `p${port}`;
/** The port a preview runtime name stands for, or undefined for any other runtime. */
export function previewPort(runtime: string): number | undefined {
  const match = PREVIEW_RUNTIME.exec(runtime);
  const port = match ? Number(match[1]) : NaN;
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

/**
 * The control claim of a preview's token: it may open a tcp channel to its own port only. The token's
 * runtime is `p<port>`, so it opens nothing on any other route either.
 */
export const PREVIEW_CONTROL_SCOPE = "port";

/** POST /v1/internal/preview-links (the gateway, with its secret): a share link's secret, for a token to the preview. */
export const RedeemPreviewLinkRequest = z.object({ envId: z.string(), port: z.number().int(), link: z.string() });
export type RedeemPreviewLinkRequest = z.infer<typeof RedeemPreviewLinkRequest>;
export const RedeemPreviewLinkResponse = z.object({
  /** A gateway token for the preview, never handed to the visitor. */
  token: z.string(),
  /** When the token stops working (the gateway asks again before then). */
  tokenExpiresAt: z.string(),
  /** When the link itself expires: the visitor's cookie lasts until then. */
  expiresAt: z.string(),
});
export type RedeemPreviewLinkResponse = z.infer<typeof RedeemPreviewLinkResponse>;
