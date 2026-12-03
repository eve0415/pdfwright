# Writing documents

This page covers saving a document made with `createDocument`. The [README](../README.md#writing-a-print-page) shows a complete print page.

## Combining marks in text

`show` and `textWidth` group a base character with the combining marks that follow it. They use canonical composition (NFC) when the font has the resulting glyphs, while preserving singleton mappings such as U+FA19 and explicit variation sequences. `splitByFont` keeps the cluster in one font and prefers a font that covers its explicit variation sequences.

`show` centres uncomposed nonspacing and enclosing marks on the base’s ink bounds. Marks in combining class 230 (Above) or 220 (Below) clear the base by 1/16 em when both glyphs have ink bounds. These marks add zero advance and receive no character spacing. Spacing marks and marks without a preceding base keep their nominal advance. Measurements use font units, and written PDF positions and widths are subject to the document’s numeric precision.

The original text is recorded in ToUnicode for a single glyph or ActualText for a cluster drawn with multiple glyphs. A combining cluster can contain up to 256 UTF-16 code units. Longer clusters throw `ResourceLimitError` with reason `glyph-cluster-text`.

The base is painted before its attached marks inside the ActualText span. Extraction in paint order can insert a line break between a raised mark and the following letter.

These APIs apply no kerning or ligatures and do not read GSUB, GPOS or GDEF. Use [`drawGlyphs`](../packages/core/README.md#drawing-text) to draw fully shaped glyphs with explicit advances and offsets.

## Object streams

`save({ objectStreams: 'generate' })` packs eligible objects, such as pages and font dictionaries, and writes a compressed cross-reference stream in the PDF 1.7 file. Streams, the catalog and Info dictionary stay top-level, along with other values that cannot be packed.

The default `'preserve'` writes the same PDF 1.7 bytes as `save()` has always written, with every object top-level and a classic cross-reference table.

## Reusing images

`document.image` compresses raw image samples and their optional soft mask once, then reuses the encoded bytes on every save. This work happens at registration in both created and loaded documents, even if the image is never drawn or the document is never saved.

Use `prepareImage({ width, height, components, bitsPerComponent, samples, softMask? })` to share those bytes across documents, attaching with `document.image({ source, colorSpace })`. `prepareFlateImage` and `prepareJpegImage` prepare zlib and JPEG data the same way after validating it, and copy it into the PDF unchanged.

The prepared source keeps only encoded bytes after the call returns. The returned `PdfImage` belongs to its document, and attaching the same source and colour space again reuses that handle.

See [writing images](../packages/core/README.md#writing-images) for component layouts, validation and buffer ownership.
