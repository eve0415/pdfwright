# Writing documents

This page covers saving a document made with `createDocument`. The [README](../README.md#writing-a-print-page) shows a complete print page.

## Output revisions

`@pdfwright/core` and `@pdfwright/illustrator` each export a positive integer `OUTPUT_REVISION`, starting at 1. For the documents listed below, identical input and options produce identical PDF bytes in Node, Chromium, Cloudflare Workers, Bun and Deno while that package's revision stays the same.

| Package                  | Pinned PDF               | What it exercises                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pdfwright/core`        | `classic`                | A new page with font subset-tag collision handling, text and positioned glyphs, strokes and clipping, CMYK, RGB and gray spot alternates, shared image masks, a Flate predictor and RGB and inverted CMYK JPEGs, multiple content streams, Info and document and group PieceInfo, saved with a classic cross-reference table. |
| `@pdfwright/core`        | `packed`                 | The same new page saved with generated object streams.                                                                                                                                                                                                                                                                        |
| `@pdfwright/core`        | `combiningMarks`         | Above and Below marks on inked and blank bases and a kana voicing mark, with character spacing and fractional glyph widths.                                                                                                                                                                                                   |
| `@pdfwright/core`        | `placed`                 | Page placement with an FT resource name, a non-field FT value, a deeply nested reference, an escaped literal string and merged optional content.                                                                                                                                                                              |
| `@pdfwright/core`        | `edited`                 | A full rewrite of PDF 1.4 with metadata and content edits, a derived file ID and a classic cross-reference table.                                                                                                                                                                                                             |
| `@pdfwright/core`        | `editedPacked`           | The same edits with generated object streams and a raised PDF version.                                                                                                                                                                                                                                                        |
| `@pdfwright/core`        | `preservedObjectStreams` | A full rewrite preserving an existing object stream.                                                                                                                                                                                                                                                                          |
| `@pdfwright/core`        | `incrementalClassic`     | An incremental metadata and content edit after a classic cross-reference table, with a derived file ID.                                                                                                                                                                                                                       |
| `@pdfwright/core`        | `incrementalXrefStream`  | An incremental edit after a cross-reference stream, with a produced stream, a freed object and a derived file ID.                                                                                                                                                                                                             |
| `@pdfwright/core`        | `cmykPdfX`               | A streamed PDF/X-4 full save after CMYK conversion of fills, Separation and Indexed colours, XObject and inline images, forms, transparency groups, a luminosity mask and axial shading.                                                                                                                                      |
| `@pdfwright/core`        | `cmykMesh`               | A full save after CMYK conversion of Coons patch shading.                                                                                                                                                                                                                                                                     |
| `@pdfwright/illustrator` | `layered`                | Layered artwork with clipping, an isolated group, layer opacity and locking, fill-only, stroke-only and fill-and-stroke paths, spot rounding, and CMYK and spot rasters, using built-in Zstandard compression.                                                                                                                |
| `@pdfwright/illustrator` | `layeredRawBlocks`       | The same artwork using raw Zstandard blocks and an artboard top-left origin.                                                                                                                                                                                                                                                  |
| `@pdfwright/illustrator` | `layeredExternalFrame`   | The same artwork using a supplied single-segment Zstandard frame, with its header normalized.                                                                                                                                                                                                                                 |

Each package raises its revision whenever identical input and options produce different bytes, including when a fix corrects the output. A core change that moves an Illustrator hash raises both revisions.

## Object streams

`save({ objectStreams: 'generate' })` packs eligible objects, such as pages and font dictionaries, and writes a compressed cross-reference stream in the PDF 1.7 file. Streams, the catalog and Info dictionary stay top-level, along with other values that cannot be packed.

The default `'preserve'` writes the same PDF 1.7 bytes as `save()` has always written, with every object top-level and a classic cross-reference table.

## Reusing images

`document.image` compresses raw image samples and their optional soft mask once, then reuses the encoded bytes on every save. This work happens at registration in both created and loaded documents, even if the image is never drawn or the document is never saved.

Use `prepareImage({ width, height, components, bitsPerComponent, samples, softMask? })` to share those bytes across documents, attaching with `document.image({ source, colorSpace })`. `prepareFlateImage` and `prepareJpegImage` prepare zlib and JPEG data the same way after validating it, and copy it into the PDF unchanged.

The prepared source keeps only encoded bytes after the call returns. The returned `PdfImage` belongs to its document, and attaching the same source and colour space again reuses that handle.

See [writing images](../packages/core/README.md#writing-images) for component layouts, validation and buffer ownership.

## Drawing a positioned run

Use `glyphClustersFromShaping` to turn positioned glyphs from one run into clusters for `drawGlyphs`. Pass the source text and the parsed font whose original glyph IDs the run uses. If the run covers part of the source text, pass its inclusive start and exclusive end as UTF-16 offsets in `{ range: { start, end } }`. Use UTF-16 offsets for `cluster` and the font's units per em as the positioning scale, with positive Y pointing up.

For example, a run for `fi` with one ligature glyph has a single record `{ glyphId: fiGlyphId, cluster: 0, xAdvance: fiAdvance, yAdvance: 0, xOffset: 0, yOffset: 0 }`. Build its clusters with `glyphClustersFromShaping('fi', glyphs, face, 'ltr')` and embed the same face with `embedFont(document, face)`. Inside the page's text callback, pass the embedded font and clusters to `text.drawGlyphs(font, clusters, { size: 12, matrix: [1, 0, 0, 1, 36, 72] })`.

Pass glyphs in run order. Distinct offsets increase for `ltr` and `ttb` and decrease for `rtl` and `btt`. Equal offsets group glyphs in painting order, including repositioned marks. Every offset must start at a code point, and a nonempty run must include a cluster at the start of its range. The helper slices the original text from each offset to the next one in source order or to the end of the range, so the example's single ligature maps to both letters.

For `ltr` or `ttb`, put the drawing matrix at the input run's starting pen. For `rtl` or `btt`, put it at the input run's final pen, typically the right edge for a horizontal right-to-left run. The helper changes advances and offsets on both axes to keep the glyph positions while listing the clusters in source order. Supply one run at a time after resolving direction and font.

The helper accepts up to 65,535 glyphs and 1 MiB of source UTF-16 bytes per run, with up to 256 UTF-16 code units per cluster. Exceeding these limits throws `ResourceLimitError` with reason `glyph-run-glyphs`, `glyph-run-text` or `glyph-cluster-text`. Invalid inputs throw `InvalidArgumentError`, with reasons such as `glyph-cluster-boundary` for a split surrogate pair and `glyph-id-out-of-range` for an integer ID outside the font. See [drawing positioned text](../packages/core/README.md#drawing-text) for the glyph and drawing contracts.

## Extracting positioned text

With `{ marks: 'place' }` (the default), `show` paints uncomposed attached marks over their base before it paints the base, inside the ActualText span. At 24 pt in DejaVu Sans, Liberation Sans and FreeSerif, MuPDF plain-text output and Poppler's default and raw text modes extract `aQ́a` as `a Q́a`. The space appears before the positioned cluster, even when the preceding letter was drawn in a separate `show` call. All three extract `Q́aa` exactly at the start of a line. IPAGothic extracts both examples exactly at that size. With a fallback acute glyph whose nominal advance is a full em, MuPDF plain-text output can insert a line break between the base and the acute, yielding `Q` on the first line and `́aa` on the second. Poppler returns one line in both modes for that case.

Use `{ marks: 'leave' }` to draw uncomposed marks after the base at their nominal advances. With that mode, all four fonts extract both examples exactly. Both modes use available compositions. Pass the same mode to `textWidth` to measure the advances `show` uses. See [combining marks](../packages/core/README.md#combining-marks) for the placement rules.
