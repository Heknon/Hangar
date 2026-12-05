# Islet's brand

How to show Islet's name and mark, and where the files come from. Everything here is made from one source,
[`packages/brand/src/mark.ts`](../packages/brand/src/mark.ts); change the geometry there and run
`bun packages/brand/src/build.ts`, and the logo files, the favicon set and the in-page logos all follow. A test
(`packages/brand/src/brand.test.ts`) fails when a committed file differs from what the source makes.

## The mark

An islet over a waterline: a solid island, steep on one side and long on the other, standing one unit clear of a
straight line of water. It is drawn on a 16 unit grid so that at 16 and 32 pixels its edges land on pixels: the
waterline is exactly two pixels tall in a 16 pixel favicon.

Three candidates were drawn first (`packages/brand/candidates/`):

| Candidate | Why not |
| --- | --- |
| A, a symmetric dome on the line | Crisp, but it reads as a sunrise icon. |
| B, the asymmetric islet | Chosen: solid shapes survive 16 pixels, and nothing common looks like it. |
| C, the old outline and wave, redrawn | At 16 pixels the wave smears into a grey band and the strokes thin out. |

## The wordmark

"Islet", drawn as monoline strokes (2.3 units on a 16 unit cap height) rather than set in a font, so the files
need no font and look the same everywhere. The l and the t end in the same short tail, which tells the l from
the I at any size. Pages write the name as text beside the mark where it is part of a sentence or a title; the
drawn wordmark is for the lockup.

## Files

| File | Use |
| --- | --- |
| `packages/brand/assets/lockup-light.svg`, `lockup-dark.svg` | The mark and the wordmark: headers, the README, slides. |
| `packages/brand/assets/mark-light.svg`, `mark-dark.svg` | The mark alone, where the name is already written. |
| `packages/brand/assets/wordmark-light.svg`, `wordmark-dark.svg` | The name alone. |
| `packages/brand/assets/icon.svg`, `icon-512.png` | The app icon: the mark on the ink tile. |
| `apps/web/public/favicon.svg`, `favicon.ico` (16, 32, 48), `apple-touch-icon.png` (180) | The console's and the site's icons. |
| `apps/site/assets/og/*.png` | The 1200 by 630 Open Graph cards, one per page (`bun apps/site/scripts/og.ts`). |

`-light` files go on light grounds, `-dark` files on dark ones. In a page, use `inlineMark` or `inlineLockup` from
`@islet/brand`: they take the text colour for the island and letters, and the page's `--accent` for the water,
so they follow light and dark with the page.

## Clear space and size

Keep clear space around the lockup of at least the mark's height above the waterline (10 of the grid's 16 units),
on every side. Show the mark no smaller than 16 pixels and the lockup no lower than 16 pixels. Do not recolour
the parts, outline them, add effects or set the name in another face beside the mark.

## Colours

The brand's colours are the console's own tokens (`apps/web/app/styles.css`); the test checks they match.

| Name | Light | Dark | Use |
| --- | --- | --- | --- |
| Ink (`--text`) | `#17181b` | `#e8e8e6` | The island, the letters, the favicon's tile (ink in both) |
| Paper (`--bg`) | `#ffffff` | `#131416` | The ground |
| Signal orange (`--accent`) | `#b8400f` | `#ee7a44` | The waterline, and one thing per page or diagram |

There is no sea blue: the waterline is the accent, which keeps one accent across the console, the site and the
mark. No gradients, glows or glass.

## Diagrams

The site's diagrams (`apps/site/src/diagrams.ts`) are inline SVG in the same family: hairlines in the border
tokens, labels in JetBrains Mono, the accent on one thing, a title and a description on each, a narrow drawing
for phones, and their only motion (the move diagram's environment travelling once) off under reduced motion.
Provider names are written as text; other companies' logos are never used.
