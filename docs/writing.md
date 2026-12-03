# Writing documents

This page covers saving a document made with `createDocument`. The [README](../README.md#writing-a-print-page) shows a complete print page.

## Output revisions

`@pdfwright/core` and `@pdfwright/illustrator` each export a positive integer `OUTPUT_REVISION`, starting at 1. For the documents covered by each package's revision test, identical input and options produce identical PDF bytes in Node, Chromium, Cloudflare Workers, Bun and Deno while that package's revision stays the same.

The affected package raises its revision whenever identical input and options produce different bytes, including when a fix corrects the output.

## Object streams

`save({ objectStreams: 'generate' })` packs eligible objects, such as pages and font dictionaries, and writes a compressed cross-reference stream in the PDF 1.7 file. Streams, the catalog and Info dictionary stay top-level, along with other values that cannot be packed.

The default `'preserve'` writes the same PDF 1.7 bytes as `save()` has always written, with every object top-level and a classic cross-reference table.

## Reusing images

`document.image` compresses raw image samples and their optional soft mask once, then reuses the encoded bytes on every save. This work happens at registration in both created and loaded documents, even if the image is never drawn or the document is never saved.

Use `prepareImage({ width, height, components, bitsPerComponent, samples, softMask? })` to share those bytes across documents, attaching with `document.image({ source, colorSpace })`. `prepareFlateImage` and `prepareJpegImage` prepare zlib and JPEG data the same way after validating it, and copy it into the PDF unchanged.

The prepared source keeps only encoded bytes after the call returns. The returned `PdfImage` belongs to its document, and attaching the same source and colour space again reuses that handle.

See [writing images](../packages/core/README.md#writing-images) for component layouts, validation and buffer ownership.
