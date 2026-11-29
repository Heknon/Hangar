import { z } from "zod";

/** The CPU architecture an environment runs on, the same word on every provider. */
export const Arch = z.enum(["amd64", "arm64"]);
export type Arch = z.infer<typeof Arch>;

/** How compute is bought: `spot` can be reclaimed; `spot-with-fallback` takes on-demand when spot is not there. */
export const Capacity = z.enum(["on-demand", "spot", "spot-with-fallback"]);
export type Capacity = z.infer<typeof Capacity>;

/**
 * A portable region: `eu`, `us` or `asia`, optionally narrowed (`eu-de`, `us-east`). Each provider maps it to
 * its own locations. Anything else is a provider's own location name, which makes a spec work only there.
 */
export const PORTABLE_REGION = /^(eu|us|asia)(-[a-z]{2,12})?$/;
export const Region = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, "a region is a portable one (eu, us, asia, or narrowed like eu-de) or a provider's own location name");
export type Region = z.infer<typeof Region>;

/**
 * Where and on what a provider can place environments, as data: its regions (portable names, and its own
 * location names), the architectures it can promise, and the capacity it can buy. A spec asking for
 * anything outside these is refused before create, never quietly given less.
 */
export const PlacementCapabilities = z.object({
  regions: z.array(Region).default([]),
  arch: z.array(Arch).default([]),
  capacity: z.array(Capacity).default(["on-demand"]),
});
export type PlacementCapabilities = z.infer<typeof PlacementCapabilities>;

/** Where an environment actually runs, as its provider reports it. */
export const Placement = z.object({
  region: Region.optional(),
  arch: Arch.optional(),
  capacity: Capacity.optional(),
});
export type Placement = z.infer<typeof Placement>;

/** One thing a provider cannot meet, with its reason in the provider's terms: what `hangar spec` lists. */
export const UnmetField = z.object({ field: z.string(), reason: z.string() });
export type UnmetField = z.infer<typeof UnmetField>;
