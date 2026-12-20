# Writing documents

This page covers saving a document made with `createDocument`. The [README](../README.md#writing-a-print-page) shows a complete print page.

## Output revisions

`@pdfwright/core` and `@pdfwright/illustrator` each export a positive integer `OUTPUT_REVISION`, starting at 1. For the documents listed below, identical input and options produce identical PDF bytes in Node, Chromium, Cloudflare Workers, Bun and Deno while that package's revision stays the same.

| Package                  | Pinned PDF               | What it exercises                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pdfwright/core`        | `classic`                | A new page with font subset-tag collision handling, text and positioned glyphs, strokes and clipping, CMYK, RGB and gray spot alternates, shared image masks, a Flate predictor and RGB and inverted CMYK JPEGs, multiple content streams, Info and document and group PieceInfo, saved with a classic cross-reference table. |
| `@pdfwright/core`        | `packed`                 | The same new page saved with generated object streams.                                                                                                                                                                                                                                                                        |
| `@pdfwright/core`        | `combiningMarks`         | Above and Below marks on inked and blank bases and a kana voicing mark, with character spacing and fractional glyph widths.                                                                                                                                                                                                   |
| `@pdfwright/core`        | `cffCombiningMarks`      | The same marks shown with a CID-keyed CFF font of 2,048 units to the em, placed from the ink its charstrings draw.                                                                                                                                                                                                            |
| `@pdfwright/core`        | `placed`                 | Page placement with an FT resource name, a non-field FT value, a deeply nested reference, an escaped literal string and merged optional content.                                                                                                                                                                              |
| `@pdfwright/core`        | `placedSelection`        | The same page placed with only one of its optional content groups drawn, filtered to artwork with no optional content.                                                                                                                                                                                                        |
| `@pdfwright/core`        | `optionalContent`        | A new page with PDFDocEncoding and UTF-16BE layer names and optional content on the page and in a transparency group.                                                                                                                                                                                                         |
| `@pdfwright/core`        | `optionalContentStates`  | A new page with optional content groups created hidden, locked, and both, listed in the default configuration's OFF and Locked arrays.                                                                                                                                                                                        |
| `@pdfwright/core`        | `optionalContentOrder`   | A new page with optional content groups in a nested layer order with a label, and a group the order does not name appended after it.                                                                                                                                                                                          |
| `@pdfwright/core`        | `imagePlanes`            | A new page with a CMYK image and its soft mask pushed a row at a time as image planes.                                                                                                                                                                                                                                        |
| `@pdfwright/core`        | `edited`                 | A full rewrite of PDF 1.4 with metadata and content edits, a derived file ID and a classic cross-reference table.                                                                                                                                                                                                             |
| `@pdfwright/core`        | `editedPacked`           | The same edits with generated object streams and a raised PDF version.                                                                                                                                                                                                                                                        |
| `@pdfwright/core`        | `preservedObjectStreams` | A full rewrite preserving an existing object stream.                                                                                                                                                                                                                                                                          |
| `@pdfwright/core`        | `incrementalClassic`     | An incremental metadata and content edit after a classic cross-reference table, with a derived file ID.                                                                                                                                                                                                                       |
| `@pdfwright/core`        | `incrementalXrefStream`  | An incremental edit after a cross-reference stream, with a produced stream, a freed object and a derived file ID.                                                                                                                                                                                                             |
| `@pdfwright/core`        | `progressiveJpegEdit`    | An incremental edit that draws a progressive JPEG in a PDF 1.2 file and raises its catalog version.                                                                                                                                                                                                                           |
| `@pdfwright/core`        | `cmykPdfX`               | A streamed PDF/X-4 full save after CMYK conversion of fills, Separation and Indexed colours, XObject and inline images, forms, transparency groups, a luminosity mask and axial shading.                                                                                                                                      |
| `@pdfwright/core`        | `cmykMesh`               | A full save after CMYK conversion of Coons patch shading.                                                                                                                                                                                                                                                                     |
| `@pdfwright/core`        | `cffFont`                | A CID-keyed CFF font embedded as CIDFontType0C, with text shown and positioned glyphs that copy a glyph under a second CID.                                                                                                                                                                                                   |
| `@pdfwright/core`        | `verticalText`           | Text shown with the horizontal and vertical handles of one TrueType font, whose Type 0 fonts share a CIDFont with DW2 and W2, and vertical text shown and positioned with a CFF font whose vertical metrics are fractions in glyph space.                                                                                     |
| `@pdfwright/illustrator` | `layered`                | Layered artwork with clipping, an isolated group, layer opacity and locking, fill-only, stroke-only and fill-and-stroke paths, spot rounding, and CMYK and spot rasters, using built-in Zstandard compression.                                                                                                                |
| `@pdfwright/illustrator` | `layeredRawBlocks`       | The same artwork using raw Zstandard blocks and an artboard top-left origin.                                                                                                                                                                                                                                                  |
| `@pdfwright/illustrator` | `layeredExternalFrame`   | The same artwork using a supplied single-segment Zstandard frame, with its header normalized.                                                                                                                                                                                                                                 |
| `@pdfwright/illustrator` | `strokeStyles`           | Closed paths stroked with each line cap and join, a miter limit of 1.25 and dashes with phases.                                                                                                                                                                                                                               |
| `@pdfwright/illustrator` | `platedCompatibility17`  | The same artwork with a raster that tints a process swatch, in the native form of compatibility 17.                                                                                                                                                                                                                           |

Each package raises its revision whenever identical input and options produce different bytes, including when a fix corrects the output. A core change that moves an Illustrator hash raises both revisions.

## PDF layers

Call `document.optionalContentGroup(name)` for each layer, then call `content.optionalContent(group, draw)` to draw part of a page or transparency group in that layer. The same handle can be used in several drawing callbacks in its document. The Layers panel lists the groups in creation order, including groups created before any content is assigned to them, unless `document.optionalContentOrder(tree)` sets another order. Every group starts on unless it is created with `{ visible: false }`, which lists it in the default configuration's OFF array, and `{ locked: true }` lists it in the Locked array, so that a viewer does not let the user change its state; `listOptionalContent` reads these back as `defaultState: 'off'` and `locked: true`. Names use PDFDocEncoding where possible and UTF-16BE with a byte-order mark otherwise. The default configuration is named `Default`: ISO 32000-1:2008, Table 101 makes its `Name` optional, and PDF/A-2 (ISO 19005-2:2011, 6.9) requires one. A created document whose only groups come from `placePage` gets the default configuration the placement merge creates, which has no name.

A group that `placePage` carries into a created or loaded document is drawn the same way, with the `target` handle of its entry in `form.placement.optionalContent.groups`. The handle is one object for each target group, whichever placement reports it, and it names the object the group is written as on each save, which `placePage` cannot report, since a created document numbers the group anew each time it saves. Content drawn under the handle registers the groups, usage applications and radio groups of the placement that first prepared the group, as drawing that placement's form does, so the content can come before the form, or go without it. A handle from another document throws `ValidationError` with reason `foreign-optional-content-group`, and `optionalContentOrder` accepts the handle as it accepts a created group.

`document.optionalContentOrder(tree)` writes the default configuration's `Order` as a tree (ISO 32000-1:2008, 8.11.4.3, Table 101). Each entry of `tree` is a group, `{ group, children }` for a group with groups and labels under it, written as the group followed by the array of its children, or `{ label, children }` for a label that no group carries, written as an array whose first element is the label text. A group whose `children` are empty is written alone. The tree can name a placed group by its `target` handle, so one tree can hold created and placed groups. A placed group is written when the document saves, and only when its placement is drawn, by its form or by content under one of its groups; the tree leaves out one that is not, and the items of its `children` take its place. The created groups the tree does not name follow it in creation order, because Table 101 does not present a group that `Order` leaves out, and the `Order` items the placements add follow those: their groups flat, or under `optionalContent: 'merge-all'` the source's projected tree, without the groups the tree names. There the children of a group the tree names take its place, a labelled collection left with no group is dropped, and groups the source `Order` omits stay out. A later call replaces the earlier order. Naming a group twice, or reaching one node twice, as a cycle does, throws `ValidationError` with reason `optional-content-order`, and a label is checked as a group name is. `listOptionalContent` reads a label back as a `collection` node, and refuses an `Order` nested more than 32 arrays deep with `ResourceLimitError` `optional-content-order-depth`. The catalog holds `Order` three levels down, so a tree nested 254 arrays deep or more passes `loadDocument`'s default `maxNesting` of 256, and the saved file loads only with a larger `maxNesting`.

Viewers present the tree differently. pdf.js 6.5.438 nests only arrays that start with a label: it moves a group's children to an unnamed list after the tree, and leaves out a label with no groups under it and labelled arrays nested more than 10 deep, whose groups join that list. Poppler 25.03.0's Qt and GLib layer models read any array that follows a group as that group's children, at any depth, so a label that comes after a group in the same array is shown under that group, or as its title, where `listOptionalContent` and pdf.js read it as a label beside the group.

Optional content can nest. Each callback uses the current graphics state. Begin between paths and text objects, and finish every path and balance every graphics state save within the callback. To restore state changed by a layer, use `save` and `restore` inside its callback.

Two groups may share a name, but only while both are visible and unlocked: creating a group with the name of an earlier group throws `ValidationError` with reason `optional-content-duplicate` when either is hidden or locked. Some readers, MuPDF among them, apply the default configuration by comparing group dictionaries by value, so the state of one group would reach the content of the other.

## Object streams

`save({ objectStreams: 'generate' })` packs eligible objects, such as pages and font dictionaries, and writes a compressed cross-reference stream in the PDF 1.7 file. Streams, the catalog and Info dictionary stay top-level, along with other values that cannot be packed.

The default `'preserve'` writes the same PDF 1.7 bytes as `save()` has always written, with every object top-level and a classic cross-reference table.

## Reusing images

`document.image` compresses raw image samples and their optional soft mask once, then reuses the encoded bytes on every save. This work happens at registration in both created and loaded documents, even if the image is never drawn or the document is never saved.

Use `prepareImage({ width, height, components, bitsPerComponent, samples, alpha?, softMask? })` to share those bytes across documents, attaching with `document.image({ source, colorSpace })`. RGBA samples are `components: 3, alpha: 'last'`, written as the colour samples plus a same-size soft mask, or without one when every alpha is 255. `prepareFlateImage` and `prepareJpegImage` prepare zlib and JPEG data the same way after validating it, and copy it into the PDF unchanged.

The prepared source keeps only encoded bytes after the call returns. The returned `PdfImage` belongs to its document, and attaching the same source and colour space again reuses that handle.

Use `createImagePlaneEncoder({ width, height, components })` when the samples do not fit in one array, or come in bands. `push` takes the next samples in pieces of any length and `finish` returns an `ImagePlane`, which holds compressed bytes only; the plane, and the PDF written with it, are the same however the samples were divided. `prepareImagePlanes({ color, softMask })` makes the `PreparedImage` to attach. An interleaved band with alpha is split by the caller into the colour samples and the alpha samples, each pushed to its own encoder.

A plane's `run` is a `FlateRun`, DEFLATE blocks that stand on their own, so `joinFlateRuns(runs)` can put the same compressed samples in other streams beside other bytes, which `createFlateRunEncoder()` compresses, without compressing them again. `createFlateRunEncoder({ level, md5: false })` takes a compression level from 0 to 9 and skips the run's MD5 digest, and runs of any levels can be joined. The image stream is written by the same joining, so its bytes differ from those `prepareImage` writes for the same samples, and it decodes to the same samples.

See [writing images](../packages/core/README.md#writing-images) for component layouts, validation and buffer ownership.

## ICC-based colours

Call `document.iccBased({ profile })` with the bytes of an ICC profile to draw in the colour space that profile describes, then pass `space.color(...components)` to `fillColor` or `strokeColor`. The call writes the profile once, Flate-compressed, with N taken from the profile's data colour space and the device space with that N as its Alternate, even when nothing draws with it. A second call with identical bytes returns the same space, so a document holds one stream per distinct profile however many pages, groups and forms draw with it, while a profile whose bytes differ in any way, even only in its header, becomes a second stream. Once the saved file is loaded, `writeGtsPdfxOutputIntent` with the same CMYK profile bytes names that stream as the output intent's profile rather than embedding another copy when a page draws with the space, which puts it in that page's own `ColorSpace` resources; a space drawn only inside groups or forms, or never drawn, is not found there, and the output intent embeds the profile again.

The profile must be an input, display, output or colour space profile with Gray, RGB or CMYK data, and it must hold the transform from device colours to the profile connection space that ICC.1 requires for that data: AToB0, or for RGB the colorant and TRC tags, or for Gray the grayTRC tag. Readers use only that direction (ISO 32000-1:2008, 8.6.5.5), and one that found it missing would draw the Alternate without saying so. `iccBased` refuses such a profile, any other class or data colour space, and Lab profiles with `ValidationError` reason `color-space`.

`color` takes exactly as many components as the space has, 1, 3 or 4, each from 0 to 1, and refuses anything else with reason `color-components`; `fillColor` and `strokeColor` refuse a colour whose component count differs from its space's in the same way. An ICC-based colour takes no tint. A space belongs to the document that created it, so drawing its colours in another document or on a loaded page throws reason `foreign-color-space`.

An all-zero colour in a four-component space counts as white for the `invisible-overprint` check, as all-zero DeviceCMYK does. That assumes a reader that converts the space to its CMYK device, where overprint mode 1 leaves the plates of zero components untouched (8.6.5.7 and 8.6.7); a reader that does not lets the paint knock out. Pass `acknowledgeInvisibleOverprint: true` to draw it anyway.

## Embedding CFF fonts

`embedFont` writes a font with CFF outlines as a CID-keyed CFF program that keeps only the subroutines its shown glyphs reach, which it finds by walking each glyph's charstring. A walk can stop before a glyph's end, at a charstring Adobe Technical Note #5177 does not allow, at calls nested more than 10 deep or past its step budget, and the two kinds of font then part:

| Font       | A glyph shown whose walk stops before its end                                                                                                                                         | A glyph that ends with the seac form of `endchar`, or calls a subroutine by a computed number |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| CID-keyed  | Embedded: the program keeps every subroutine whole and every charstring as the font has it                                                                                            | Embedded the same way                                                                         |
| Name-keyed | Refused when content first shows it, or first shows the font for its `.notdef`: `ParseError` `'font-invalid'`, or `ResourceLimitError` `'font-charstring-steps'` past the step budget | Refused in the same way: `UnsupportedFeatureError` `'font-cff-seac'`                          |

A name-keyed font is refused there because its program becomes CID-keyed, where a seac form composes whichever glyphs hold its StandardEncoding codes as CIDs, and a walk that stops cannot tell whether one follows. A refused show records nothing, so the document saves as if it had not been tried. The walks of one build share a budget of 4,096 steps plus 64 for each byte of the glyphs' charstrings and of the subroutines they can reach, called or not; past it, the program of a font keyed either way keeps every subroutine whole, as for a CID-keyed glyph whose walk stops, and nothing is refused. [Embedding fonts](../packages/core/README.md#embedding-fonts) lists every condition.

## Vertical writing

`embedFont(document, font, { writingMode: 'vertical' })` returns a second handle for a font, whose Type 0 font has Identity-V encoding, so a reader sets its glyphs top to bottom. It shares the CIDFont, program and ToUnicode CMap of the font's horizontal handle, so both handles draw from one subset under one set of limits. The [README](../README.md#writing-vertical-text) shows a vertical line.

| Task                                      | Draw with                                                                                                                                                      |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Japanese, Chinese or Korean text, upright | `show` with the vertical handle, which draws each character's `vert` alternate under the OpenType script tag of its Unicode Script                             |
| Latin letters and digits, upright         | `show` with the vertical handle: nothing is rotated, so they are drawn upright, one under another                                                              |
| Latin set sideways                        | `show` with the horizontal handle, under a text matrix rotated a quarter turn clockwise                                                                        |
| Characters `show` refuses                 | `drawGlyphs` with the vertical handle, which substitutes nothing and places the glyph IDs the caller passes, each position being the glyph's horizontal origin |

A vertical `show` throws `VerticalTextError`, with the character's `codePoint` and `index`, for a Tu or Tr character with no alternate in a font without a `vert` feature (`vertical-text-form`), or for a combining mark that stays attached to its base after composition (`vertical-text-mark`). In upright vertical layout, a font's `vert` feature lists the glyphs to replace. When the font has that feature, `show` sets the remaining glyphs upright, top to bottom. That includes Tr characters, for which the Unicode fallback is a 90-degree clockwise rotation. [UAX #50, 3.1, Table 1](https://www.unicode.org/reports/tr50/#table_1)

Noto Sans CJK JP draws ！？； and the curly quotes ‘ ’ “ ” with their ordinary glyphs. IPAGothic draws ！？：； with their ordinary glyphs and substitutes vertical forms for the curly quotes. Neither font raises `vertical-text-form`. WenQuanYi Zen Hei has vertical metrics and lacks `vert`, so it refuses every Tu and Tr character, including 、。 and ー. Its vertical metrics give most glyphs, including kanji, an advance height of 0, so a vertical `show` stacks them. Use `drawGlyphs` with explicit advances to place them down a column.

Only a font with `vhea` and `vmtx` makes a vertical handle. DejaVu, Liberation, the URW base35 fonts and WenQuanYi Zen Hei Mono have no vertical metrics, and `embedFont` refuses them with `UnsupportedFeatureError` reason `font-no-vertical-metrics`. Every glyph gets an origin from the font. For CFF without `VORG`, a glyph’s scaled yMax and top side bearing give its origin when the bounds are usable. Otherwise the origin is the `OS/2` typographic ascender or, when that field is absent, the `hhea` ascender.

[Vertical writing](../packages/core/README.md#vertical-writing) in the core README gives the advances, the position vectors `drawGlyphs` adds and the objects written.

## Drawing a positioned run

Use `glyphClustersFromShaping` to turn positioned glyphs from one run into clusters for `drawGlyphs`. Resolve direction and font first, then pass one run at a time with its range. The range starts at `start` and ends just before `end`, both UTF-16 code-unit offsets into the source string. Omit the range if the run spans the whole string.

With harfbuzzjs, fill the buffer with `addText(source, start, end - start)` before shaping so clusters are UTF-16 code-unit offsets into `source`. If your clusters are UTF-8 byte offsets, walk the original string by code point and map each code point's starting byte offset to its starting UTF-16 offset. Convert every cluster through that map, keeping the range in UTF-16 too. Use cluster level 0 (monotone graphemes, the default) or 1 (monotone characters) to keep the offsets monotone in the run direction.

The example accepts records from harfbuzzjs 1.x `getGlyphInfosAndPositions()` or 0.x `json()`. Use the same font bytes for shaping and embedding, and shape at the font's units per em, the default scale in harfbuzzjs. Y measurements are positive upward.

```ts
import type { ShapedGlyph, ShapingDirection } from '@pdfwright/core';

import { createDocument, embedFont, glyphClustersFromShaping, parseOpenTypeFont, pt, rect } from '@pdfwright/core';

type GlyphRecord =
  | { g: number; cl: number; ax: number; ay: number; dx: number; dy: number }
  | { codepoint: number; cluster: number; xAdvance?: number; yAdvance?: number; xOffset?: number; yOffset?: number };

function drawPositionedRun(
  fontBytes: Uint8Array,
  source: string,
  range: { start: number; end: number },
  direction: ShapingDirection,
  records: ReadonlyArray<GlyphRecord>,
): Uint8Array {
  const glyphs = records.map((record): ShapedGlyph => {
    if ('g' in record) {
      const { g, cl, ax, ay, dx, dy } = record;
      return { glyphId: g, cluster: cl, xAdvance: ax, yAdvance: ay, xOffset: dx, yOffset: dy };
    }
    const { codepoint, cluster, xAdvance, yAdvance, xOffset, yOffset } = record;
    if (xAdvance === undefined || yAdvance === undefined || xOffset === undefined || yOffset === undefined) {
      throw new Error('Expected advances and offsets for every positioned glyph');
    }
    return { glyphId: codepoint, cluster, xAdvance, yAdvance, xOffset, yOffset };
  });

  const document = createDocument();
  const face = parseOpenTypeFont(fontBytes);
  const font = embedFont(document, face);
  const clusters = glyphClustersFromShaping(source, glyphs, face, direction, { range });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(612), pt(792)) }).draw(content => {
    content.text(text => {
      text.drawGlyphs(font, clusters, { size: 12, matrix: [1, 0, 0, 1, 36, 72] });
    });
  });
  return document.save().toBytes();
}
```

Pass glyphs in run order. Distinct offsets increase for `ltr` and `ttb` and decrease for `rtl` and `btt`. Equal offsets group glyphs in painting order, including repositioned marks. Every offset must start at a code point, and a run with glyphs must include a cluster at the start of its range. The helper takes each cluster's text up to the next offset in source order or to the end of the range. For example, a single ligature glyph for `fi` maps to both letters. A run with no glyphs returns an empty array, such as when shaping removes the run’s only default-ignorable character. The text of that run is absent from extraction.

For `ltr` or `ttb`, put the drawing matrix at the input run's starting pen. For `rtl` or `btt`, put it at the input run's final pen, typically the right edge for a horizontal right-to-left run. The helper changes advances and offsets on both axes to keep the glyph positions while listing the clusters in source order.

The helper accepts up to 65,535 glyphs and 1 MiB of source UTF-16 bytes per run, with up to 256 UTF-16 code units per cluster. Exceeding these limits throws `ResourceLimitError` with reason `glyph-run-glyphs`, `glyph-run-text` or `glyph-cluster-text`. Invalid inputs throw `InvalidArgumentError`, with reasons such as `glyph-cluster-boundary` for a split surrogate pair and `glyph-id` for an integer ID outside the font. See [drawing positioned text](../packages/core/README.md#drawing-text) for the glyph and drawing contracts.

## Extracting positioned text

With `{ marks: 'place' }` (the default), `show` paints uncomposed attached marks over their base before it paints the base, inside the ActualText span. At 24 pt in DejaVu Sans, Liberation Sans and FreeSerif, MuPDF plain-text output and Poppler's default and raw text modes extract `aQ́a` as `a Q́a`. The space appears before the positioned cluster, even when the preceding letter was drawn in a separate `show` call. All three extract `Q́aa` exactly at the start of a line. IPAGothic extracts both examples exactly at that size. With a fallback acute glyph whose nominal advance is a full em, MuPDF plain-text output can insert a line break between the base and the acute, yielding `Q` on the first line and `́aa` on the second. Poppler returns one line in both modes for that case.

Use `{ marks: 'leave' }` to draw uncomposed marks after the base at their nominal advances. With that mode, all four fonts extract both examples exactly. Both modes use available compositions. Pass the same mode to `textWidth` to measure the advances `show` uses. See [combining marks](../packages/core/README.md#combining-marks) for the placement rules.

## Measuring ink

`textWidth` measures how far `show` moves the pen, while `font.inkBounds(text, fontSize, options)` measures where `show` puts ink: it returns `[xMin, yMin, xMax, yMax]` from the run's origin, in the units of the size, with y positive upward. It lays the string out as `show` does with `{ missingGlyph: 'notdef' }`, so an unmapped character contributes the box of .notdef, and with the same `marks` option, so a mark is measured where `show` places it over its base, stacked under or over the marks before it, or after its base with `{ marks: 'leave' }`. Each glyph contributes its `glyphBounds` box: for TrueType outlines the box the glyph's header stores, which covers its off-curve points and so can exceed the drawn curve, and for CFF outlines the exact box of the drawn curve.

The result is `undefined` when nothing drawn has an outline, as for the empty string or a run of spaces, and a space adds no ink, so a leading space moves the glyphs after it and a trailing space leaves the box as it was. Like `textWidth`, it takes character spacing, word spacing and rise as 0 and horizontal scaling as 100, and it gives the exact value before content rounds numbers to the document's `fractionDigits`. To place a run by its ink, for example to centre a label on a mark or to keep a descender inside a trim box, add the box to the text matrix's translation where the run starts when that matrix only translates, which is (x, y) right after `matrix(1, 0, 0, 1, x, y)` and moves with each `show` or `move`, and otherwise transform its corners by that matrix (ISO 32000-1:2008, 9.4.2 and 9.4.4). For text shaped separately and drawn with `drawGlyphs`, place each glyph's `glyphBounds`, divided by `unitsPerEm` and multiplied by the size, at the positions the shaper supplied.

## Glyph outlines

`font.glyphOutline(glyphId)` returns the outline `renderPage` draws for a glyph that `show` draws, as `{ segments, points }` in font units, with y positive upward from the glyph's origin, or `undefined` for a glyph with no outline, such as a space. `segments` holds one letter per segment, as `walkGeometry`'s paths do, plus `q` for a quadratic curve: `m` begins a subpath at one point, `l` draws a line to one point, `q` a quadratic curve through a control point to an end point, `c` a cubic curve through two control points to an end point, and `h` closes the subpath; `points` holds their points in order, x then y. TrueType outlines keep their quadratic curves as the font stores them, with the on-curve point between two consecutive off-curve points written out, and CFF outlines give cubic curves. Fill the outline with the nonzero winding number rule (ISO 32000-1:2008, 9.2.3). To draw a glyph at a size, multiply each point by the size divided by `unitsPerEm` and add the glyph's origin, which `font.textGlyphs` gives for text drawn with `show`, or the position the shaper supplied for text drawn with `drawGlyphs`.

`font.textGlyphs(text, fontSize, options)` lists the glyphs `show` draws for a string as `{ glyphId, x, y }`, each origin in the units of the size from the run's origin, with y positive upward, in the order `show` draws them: a placed mark comes before its base, at the base's origin moved by the offset `show` writes for it, and every other glyph at the sum of the advance widths before it. It takes the `marks` option of `show`, and its `missingGlyph` option as well, with `'throw'` as the default, so an unmapped character throws `MissingGlyphError` unless `{ missingGlyph: 'notdef' }` asks for .notdef in its place. Like `textWidth` and `inkBounds`, it takes character spacing, word spacing and rise as 0 and horizontal scaling as 100, and it gives exact positions, before content rounds numbers to the document's `fractionDigits`. To outline a string, draw the `glyphOutline` of each glyph it lists at that glyph's origin, and transform the result by the text matrix the string would be shown under.

A TrueType outline is moved by the glyph's left side bearing less the xMin its `glyf` header stores, as a renderer places it, while `glyphBounds` returns the stored box unmoved, so the two differ by that amount for a font whose bearings and boxes disagree. A CFF glyph is checked as `glyphBounds` checks it and refused with the same errors, except that a charstring that uses the random operator is refused with `font-glyph-outline`, and that a glyph whose drawing passes the charstring step limit is refused with `font-charstring-steps` even where `glyphBounds` gives its box: drawing walks each subroutine call, where the check reuses the effect of a call made before in the same state, and `renderPage` draws nothing for such a glyph. Each call reads the glyph again and returns a fresh frozen value, and the handle keeps no outline, so an application that draws the same glyph many times keeps the outlines it has read.
