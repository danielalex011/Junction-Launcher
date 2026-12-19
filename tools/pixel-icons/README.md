# Pixel Icons

A 30-icon pixel-art set for game and launcher UI: blocks, ores, tools, food, mobs and markers. Every icon is drawn on the same 16×16 grid with one shared palette and one outline, so any two icons sit happily side by side.

## The grid

- 16×16 pixels. Art lives in the inner 14×14; the outer ring is reserved for the outline.
- A 1px outline in `outline` (#1b1420) wraps every shape, generated from the silhouette so it is always even.
- Light comes from the top-left: highlights on the top and left edges, shadows on the bottom and right.
- Only scale by whole numbers: 16, 32, 48 or 64px. Odd sizes blur pixels. SVGs carry `shape-rendering="crispEdges"`; for PNGs or CSS use `image-rendering: pixelated`.

## The palette

Icons only use the palette tokens (`stone-*`, `grass*`, `wood*`, `gold*`, `diamond*`, `red*`, `purple`, `blue`, `fire`) plus a few in-between shades. Each material gets a light, mid and dark tone. Keep new icons inside this palette so the set stays coherent.

## Backgrounds

The outline keeps icons readable on any ground: dark (`surface`), bright pink, or grass green all work. Put icons in square tiles (`radius-none`) with `space-4` padding at 64px.

## Iconography rules

- One idea per icon, readable at 16px. If a detail disappears at 1×, cut it.
- Tools point up-right with the handle at the bottom-left.
- Faces (slime, pig, skull, ghost) look straight ahead with eyes on the same row.
- No anti-aliasing, gradients or soft shadows.

## Files

All 30 icons are in the Icons asset group as SVG (64px default size, 16-unit viewBox).
