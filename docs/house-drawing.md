# A personalised house drawing

The header shows a line drawing of a house, with little moments on it now and then: smoke from the chimney, a robin, an owl at night, a rabbit, birthday bunting, a Christmas tree. A family can use their own drawing instead of the default one (#231): set **House** to `personalised` in the settings Sheet, and paste the drawing's Drive link into **House file**.

Families don't usually make the drawing themselves: whoever runs their board makes it, from a photo or a logo, to the rules below.

## What the file must be

- **An SVG, at most 100 KB.** The default house is under 2 KB. A straight export from Illustrator is often megabytes: keep only the line work.
- **One colour.** Use `stroke="currentColor"` (and `fill="none"`, or `currentColor` for solid parts). The board makes every colour follow the header's palette anyway.
- **A `viewBox`.** The drawing is scaled to fit the header's 420 × 224 px frame and sits at its bottom left. A wide drawing, about 2:1, fills it best.
- **Shared with the service account** as a viewer, in Google Drive.

## Where the moments go

Mark each place with an empty group carrying its point, in the drawing's own units:

```svg
<g id="spot-chimney-top" data-spot="145 6"/>
```

| Marker | Moment |
|---|---|
| `spot-chimney-top` | Smoke rises from here (and the bunting's middle is tied here) |
| `spot-left-gable` | The bunting and balloons are tied here: the top of the left-hand stack |
| `spot-right-gable` | The robin lands here: the top of the right-hand stack |
| `spot-ridge` | The owl sits here at night |
| `spot-courtyard` | The Christmas tree stands here: ground in front of the house |
| `spot-ground` | The rabbit hops along this line: the front ground line |

A moment whose marker is missing simply doesn't appear on that drawing. The bunting needs the left gable, the chimney top and the right gable. The leaf, the seed and the snow need nothing.

**The horse** is part of the drawing. Give it three groups, `horse-body`, `horse-head` and `horse-tail`, with `data-pivot="x y"` on the head (the base of the neck) and the tail (the dock), where they turn. Without all three, there's no horse moment.

Other groups the header knows: `house`, `roof-ridge`, `chimney`, `ground`. They're optional.

## What the board removes

The drawing goes straight into the page, so the board rebuilds it from an allowlist before showing it (`src/board/svgClean.ts`):

- **Elements kept:** `svg`, `g`, `path`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `rect`. Everything else is removed with its contents, including `<script>`, `<style>`, `<defs>`, `<image>`, `<use>`, `<a>`, `<text>` and `<foreignObject>`.
- **Attributes kept:** shapes' geometry, `transform`, `fill`, `stroke`, `stroke-width`, `stroke-linecap`, `stroke-linejoin`, `opacity`, `data-spot`, `data-pivot`, and only the IDs above. Classes, styles, links and every `on…` attribute are removed.
- **Files refused:** a file with a DOCTYPE, CDATA or an unknown entity. The board then shows the default house, and `/board/screen` says why.

If it looks wrong on the board, check `/board/screen` first: it says whether the file was too big, not shared, or not a drawing it could use.
