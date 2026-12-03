# pdfwright

pdfwright is a TypeScript PDF library for print production. This repository is the pnpm workspace that holds its packages, which use web-standard APIs only and are built as ESM with type declarations.

## Packages

Type-checking against either package’s declarations requires TypeScript 5.7 or newer.

| Package                                          | Role                                                         |
| ------------------------------------------------ | ------------------------------------------------------------ |
| [`@pdfwright/core`](packages/core)               | The core package                                             |
| [`@pdfwright/illustrator`](packages/illustrator) | Write Illustrator-layered PDFs from print-production artwork |

Adobe and Illustrator are either registered trademarks or trademarks of Adobe in the United States and/or other countries. pdfwright is not affiliated with, endorsed by or sponsored by Adobe.

In Illustrator 30.8.2, PDFs from `@pdfwright/illustrator` opened as editable layers with the artboard in view; Fit Artboard fitted the artboard, and soft raster alpha remained visible. When changes to a file with differing dates were accepted, page import kept spot plates drawn as Separation images with soft masks.

## Writing a print page

This example writes a 100 × 60 mm page with bleed and trim boxes, a White spot fill, and a hairline Cut path. `save()` returns ordered byte chunks; call `toBytes()` when one buffer is needed.

`save({ objectStreams: 'generate' })` packs eligible objects, such as pages and font dictionaries, and writes a compressed cross-reference stream in the PDF 1.7 file. Streams, the catalog and Info dictionary stay top-level, along with other values that cannot be packed. The default `'preserve'` writes the same PDF 1.7 bytes as `save()` has always written, with every object top-level and a classic cross-reference table.

```ts
import type { SavedPdf } from '@pdfwright/core';

import { cmyk, createDocument, mm, pdfDate, rect } from '@pdfwright/core';

export const writePrintPage = (): SavedPdf => {
  const document = createDocument({
    info: { title: 'White ink proof', modificationDate: pdfDate({ year: 2024, month: 3, day: 1, hour: 12, minute: 0, second: 0, offset: 'Z' }) },
  });
  const white = document.separation({ name: 'White', alternate: cmyk(0, 0, 0, 0.1) });
  const cut = document.separation({ name: 'Cut', alternate: cmyk(0, 0, 0, 0.5) });
  const page = document.addPage({
    mediaBox: rect(mm(0), mm(0), mm(100), mm(60)),
    bleedBox: rect(mm(2), mm(2), mm(98), mm(58)),
    trimBox: rect(mm(5), mm(5), mm(95), mm(55)),
  });
  page.draw(content => {
    content.fillColor(white, 1);
    content.path(path => path.rect(mm(10), mm(10), mm(80), mm(40)));
    content.fill('nonzero');
    content.strokeColor(cut, 1);
    content.lineWidth(0);
    content.path(path => path.rect(mm(5), mm(5), mm(90), mm(50)));
    content.stroke();
  });
  return document.save();
};
```

## Reusing images

`document.image` compresses raw image samples and their optional soft mask once, then reuses the encoded bytes on every save.
This work happens at registration in both created and loaded documents, even if the image is never drawn or the document is never saved.
Use `prepareImage({ width, height, components, bitsPerComponent, samples, softMask? })` to share those bytes across documents, attaching with `document.image({ source, colorSpace })`.
`prepareFlateImage` and `prepareJpegImage` prepare zlib and JPEG data the same way after validating it, and copy it into the PDF unchanged.
The prepared source keeps only encoded bytes after the call returns.
The returned `PdfImage` belongs to its document, and attaching the same source and colour space again reuses that handle.
See [writing images](packages/core/README.md#writing-images) for component layouts, validation and buffer ownership.

## Colorant names and overprint

A colorant name can be supplied as raw PDF name bytes, so its original byte spelling survives the save. `/All` and `/None` require matching `allow` values. Painting zero DeviceCMYK under fill overprint mode 1 raises `ValidationError` with reason `invisible-overprint` unless the caller acknowledges it. A stencil `image` paints with the current fill colour, so it is checked as a fill and takes `{ acknowledgeInvisibleOverprint: true }` on its own call; an image with its own colour space is not checked.

```ts
import type { PageColorants, SavedPdf } from '@pdfwright/core';

import { ValidationError, cmyk, createDocument, listColorants, loadDocument, pt, rect } from '@pdfwright/core';

export interface ColorantExample {
  readonly saved: SavedPdf;
  readonly colorants: PageColorants['colorants'];
  readonly whiteOverprintReason: string | undefined;
}

export const writeColorants = (): ColorantExample => {
  const document = createDocument();
  const rawName = Uint8Array.of(0x82, 0xa0);
  const spot = document.separation({ name: rawName, alternate: cmyk(0, 0, 0, 0.2) });
  const all = document.separation({ name: 'All', alternate: cmyk(0, 0, 0, 0.2), allow: 'All' });
  const none = document.separation({ name: 'None', alternate: cmyk(0, 0, 0, 0), allow: 'None' });
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
  page.draw(content => {
    for (const [plate, x] of [
      [spot, 10],
      [all, 40],
      [none, 70],
    ] as const) {
      content.fillColor(plate, 1);
      content.path(path => path.rect(x, 10, 20, 20));
      content.fill('nonzero');
    }
  });
  const probe = createDocument();
  const probePage = probe.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
  let whiteOverprintReason: string | undefined;
  try {
    probePage.draw(content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.graphicsState({ overprintFill: true, overprintMode: 1 });
      content.path(path => path.rect(0, 0, 10, 10));
      content.fill('nonzero');
    });
  } catch (error: unknown) {
    if (!(error instanceof ValidationError)) {
      throw error;
    }
    whiteOverprintReason = error.reason;
  }
  const saved = document.save();
  const colorants = listColorants(loadDocument(saved.toBytes()))[0]?.colorants ?? [];
  return { saved, colorants, whiteOverprintReason };
};
```

## Page-piece data

A page-piece entry carries a caller-supplied LastModified date and opaque private data. Editing the page box leaves that application data intact. An application name is given as a string, written as UTF-8, or as raw name bytes, and two names with the same bytes, such as `'App'` and `new TextEncoder().encode('App')`, raise `InvalidArgumentError`.

```ts
import type { SavedPdf } from '@pdfwright/core';

import { createDocument, loadDocument, pdfDate, pdfString, pt, rect, serializeObject } from '@pdfwright/core';

export interface PieceInfoExample {
  readonly saved: SavedPdf;
  readonly retained: boolean;
}

export const preservePagePieceData = (): PieceInfoExample => {
  const date = pdfDate({ year: 2024, month: 3, day: 1, hour: 12, minute: 0, second: 0, offset: 'Z' });
  const document = createDocument();
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
  const applicationName = Uint8Array.of(0x82, 0xa0);
  const privateValue = pdfString(Uint8Array.of(1, 2, 3), 'hex');
  page.pieceInfo({
    lastModified: date,
    data: new Map([[applicationName, { private: privateValue }]]),
  });
  const loaded = loadDocument(document.save().toBytes());
  const original = loaded.page(0).pieceInfo();
  loaded.page(0).setBox('TrimBox', rect(pt(5), pt(5), pt(95), pt(95)));
  const saved = loaded.save();
  const preserved = loadDocument(saved.chunks).page(0).pieceInfo();
  if (original === undefined || preserved === undefined) {
    throw new Error('page-piece data is missing');
  }
  const before = serializeObject(original, { fractionDigits: 5 });
  const after = serializeObject(preserved, { fractionDigits: 5 });
  return { saved, retained: before.length === after.length && before.every((value, index) => value === after[index]) };
};
```

## Editing an existing file

`loadDocument` reads a file without copying it and parses objects when they are used; encrypted files throw `EncryptedDocumentError`.
A page whose `Resources` cannot be parsed or is not a dictionary still loads, and `page(index).resources()` throws `ParseError`; `appendContent` still adds content that needs no resources to it and leaves its `Resources` as it is, while `addResource` and drawn content that uses a resource throw `ParseError` before anything changes; `listFonts`, `listColorants` and `extractText` report one that cannot be parsed or is neither a dictionary nor a stream on that page, and `compareDocuments` reports one that cannot be parsed as an `undecodable` difference, compares no resources on that page, and compares its fonts as if that page had none.
Its `maxPageTreeDepth` load option limits page tree levels from the root through a page to 256 by default and throws `ResourceLimitError` when exceeded.

A `ResourceLimitError` has a typed `reason` that identifies the limit or recursion guard, such as `function-depth` when PDF functions nest too deeply. See the [list of resource limit reasons](packages/core/README.md#resource-limit-errors).

Edits change only the objects they touch: this example sets a trim box and adds a Varnish plate to the first page.
`save({ fractionDigits })` validates changed page boxes using the coordinates it will write and throws `ValidationError` if a changed box has zero area or extends outside MediaBox; unchanged input boxes are preserved without validation.
The low-level `delete(reference)` throws `InvalidArgumentError` when the reference names no object in use, or names an object stream that holds objects in use. Other references to the object are not checked and read as null, so `save()` may then throw or write a file that fails to load.
`save()` appends the changes to an intact file as an incremental update, and rewrites the whole file when its structure had to be repaired or an edit such as colour conversion requires it; its `mode` option (`'auto'`, `'incremental'` or `'full'`) chooses one, and `'incremental'` throws `InvalidArgumentError` for an edit that requires a rewrite. A save in any mode that would number an object above 2,147,483,647, the largest object number pdfwright reads back, throws `InvalidArgumentError` `object-number-limit`. Either way it returns views of the input plus the new bytes, so the input is never copied.
Stream data of 16,384 bytes or more that a save writes for an object is a view as well, whether it is a new stream's data or the input's; the cross-reference and object streams a save builds are written into its own buffers. A save loaded again reads stream data that one chunk holds as a view of it. Stream data split across input segments is read as ordered spans that borrow those segments, and a full rewrite emits each span as a view, whatever its size. `get(reference)` copies each span; `decodeStream(reference)` returns an owned contiguous array. `loadDocument`, a loaded document's `set` and `object`, a loaded page's `addResource`, and a created document's `object` borrow byte arrays, using fixed-length views over the original buffers for segmented input and stream data. This includes shared and resizable buffers supplied as segments; a single array in shared or resizable memory is copied instead. Growing a borrowed buffer does not extend its retained range. Changing a kept array afterwards changes what the document reads from then on and what later saves write; in a save already returned it changes the input bytes the save carried over, segmented stream spans of any size and contiguous stream data of 16,384 bytes or more, while shorter contiguous stream data was copied and stays as saved. Within one call, data the call has already read, such as decoded form content, fonts and tint transforms, may be reused, and `walkPaints` with `forms: 'once-per-state'` skips a form drawn again in a state it has walked, so a change to a kept array made during the call may not be seen until the next call. Edits made through the document after a save, such as `set`, `replaceStreamData`, `delete` and `appendContent`, replace arrays rather than write into them, so they never change a save already returned. The views run the other way too: a chunk, whether read from `chunks` or from `toStream()`, can be the input's bytes or the document's own stream data, such as what `replaceStreamData` or a colour conversion wrote, so changing a chunk changes the document and its later saves. When `encodedStream(reference).data` is an array or spans borrowed from the input or an edit, changing those bytes changes later decodes and what later saves write. Keep borrowed buffers attached and preserve their byte ranges while the document or a save uses them. A read that reaches a detached buffer or one shrunk below its retained range throws `InvalidArgumentError` with reason `detached-input`, including `toBytes()` and `toStream()` when they read a borrowed save chunk. A view keeps its whole buffer reachable, so a PDF given as a subarray of a larger buffer keeps all of that buffer in memory while the document or a save holding one of its chunks is in use. A copy that outlives later changes comes from `toBytes()`.
Every save that writes a prepared image uses the same encoded bytes, including saves from other documents that attach the source.
Keep borrowed save chunks and image stream spans unchanged and do not transfer their buffers.
Transferring a shared image buffer makes subsequent saves that write it throw `InvalidArgumentError` with reason `detached-input`.
A loaded save defaults to `objectStreams: 'preserve'`. Use `save({ objectStreams: 'generate' })` to force a full rewrite that packs eligible objects into new object streams, including eligible members of any object stream the rewrite had to unpack. Both modes copy untouched object streams. An explicit `mode: 'incremental'` with `'generate'` throws `InvalidArgumentError` with reason `object-streams-incremental`. Automatic object-stream generation from a signed source requires `invalidateSignatures: true`, otherwise the save throws `InvalidArgumentError` with reason `signed-document`. Explicit `mode: 'full'` can rewrite a signed source without that acknowledgement unless an earlier edit required an incremental save to preserve signatures.
The packed layout writes a cross-reference stream and raises a header below PDF 1.5 to 1.5. If its highest object number would exceed one third of the final byte length, rounded down, the full rewrite writes exactly the `'preserve'` bytes and reports `object-streams-skipped` in the save result's `warnings`.
A full rewrite gives every object number from 0 to the highest an entry. With `'preserve'`, it writes a cross-reference stream when the source is PDF 1.5 or later or used one, and a classic table otherwise. A full rewrite compresses its cross-reference stream with Flate and PNG Up prediction. The save options `maxTableGapEntries` (default 100,000) and `maxGeneratedXrefEntries` (default 10,000,000) limit the entries a table or a stream may hold for unused object numbers, and `save()` throws `ResourceLimitError` past them.
A rewrite that writes a cross-reference stream raises a header below 1.5 to 1.5, and new content that uses transparency sets the catalog `Version` to 1.4 when the file declares less; `save()` reports either as a `version-raised` warning. Placing optional content requires PDF 1.5, or PDF 1.6 when it writes visibility expressions or locked groups.
`compareDocuments` reports what differs between two documents by page count, page box, content, resources, fonts, page and document attributes and page-piece data, never by object number. Page comparison reads spans directly and treats the division between content streams as white space, inserting a line feed that also ends comments. When differing content needs lexing, the content reader's limits apply: 16,384 pending operands and 16,384 values in one operand, with `ResourceLimitError` past either limit.
Its `include` option selects those areas; a page's `Resources` that cannot be parsed is reported only when `include` names `resources`, `fonts`, `pieceInfo` or `lastModified`, the areas that use it.
The input stays in memory for as long as the document and its saves are in use, so a runtime needs room for the input plus the working memory described below.
`scripts/printMemory.node.test.ts` builds a ten-page A4 file of 80–90 MB, each page holding a 5000 × 5000 CMYK image, two stroked rectangles and a Separation colour space, loads it, adds a plate and a TrimBox, saves it in full and reads the save through `toStream()`, and asserts that `process.memoryUsage().heapUsed + process.memoryUsage().external` stays at or below 120,000,000 bytes throughout; `external` is summed because Node counts `arrayBuffers` in it.
A generated 81.7 MB file with ten A4 300 dpi RGB pages (2480 × 3508 pixels), vector strokes and a Separation plate is converted with `convertToCmyk` and `pdfx`, then consumed through the saved PDF's `toStream()`. A fresh process samples `heapUsed + external` during conversion and streaming, with two forced collections at live-memory samples; the ten-page peak measured 110.3 MB against a 120 MB ceiling, and a smaller file runs the same conversion in workerd. The unconstrained allocation peak was 197.3 MB before collection, so the 120 MB check measures live memory rather than an enforced workerd isolate limit.

```ts
import type { PdfDifference, SavedPdf } from '@pdfwright/core';

import { cmyk, compareDocuments, loadDocument, mm, rect } from '@pdfwright/core';

export interface VarnishEdit {
  readonly saved: SavedPdf;
  readonly differences: ReadonlyArray<PdfDifference>;
}

export const addVarnishPlate = (input: Uint8Array): VarnishEdit => {
  const document = loadDocument(input);
  const varnish = document.separation({ name: 'Varnish', alternate: cmyk(0, 0, 0.2, 0) });
  const page = document.page(0);
  page.setBox('TrimBox', rect(mm(6), mm(6), mm(94), mm(54)));
  page.appendContent(content => {
    content.fillColor(varnish, 1);
    content.path(path => path.rect(mm(10), mm(10), mm(80), mm(40)));
    content.fill('nonzero');
  });
  const saved = document.save();
  const { differences } = compareDocuments(loadDocument(input), loadDocument(saved.chunks));
  return { saved, differences };
};
```

### Reading streams

`document.encodedStream(reference)` returns `{ dictionary, data, filters }` for a stream in a loaded document, including edits. The dictionary is a copy of the entries as written, including edits, so `Length` may differ from `data.byteLength`. The filter list pairs full filter names with copies of their parameter dictionaries. The stored bytes use `StreamBytes`: a `Uint8Array` for contiguous data or `{ byteLength, spans }` for segmented data. The array or spans can share memory with the input or an edit, so treat them like a save's chunks and leave their bytes and buffers intact. `contiguousStreamBytes(data)` returns a contiguous array unchanged or joins segmented spans into a new array. A converted image generates new bytes on each read.

`document.decodeStream(reference, options)` returns `{ data, filterOutputBytes, remainingFilters, warnings }`. `filterOutputBytes` counts the bytes produced by the filters and predictors that ran. It applies Flate and LZW with their predictors, ASCIIHex, ASCII85, RunLength and Identity Crypt in filter order. Decoder warnings, such as a repaired Flate checksum, belong to the result. The caller owns `data` and can change it, including when the stream has no filters or the read stops before the first filter.

DCTDecode, JPXDecode, CCITTFaxDecode and JBIG2Decode throw `UnsupportedFeatureError` with reason `stream-filter` by default. Pass `{ imageFilters: 'stop' }` to get the bytes before the first image filter, followed in `remainingFilters` by that filter and the rest of the chain with their parameter dictionaries. For example, after stripping ASCII85 from a DCT stream, pass the returned bytes to `decodeJpeg`.

In `'stop'` mode the whole chain is checked before any filter is applied. The same checks apply to the filters before and after the image filter. A malformed filter entry, malformed byte-decoder parameter or Crypt outside the first position throws `ParseError` with reason `stream-filter`. An unknown filter or unsupported predictor throws `UnsupportedFeatureError` with reason `stream-filter`. A first-position Crypt that needs decryption throws `UnsupportedFeatureError` with reason `crypt-filter`.

Both reads refuse external-file streams with `UnsupportedFeatureError` reason `external-stream` and require a stream reference, throwing `InvalidArgumentError` with reason `not-a-stream` for a free, absent, deleted or non-stream object. A mismatched reference into the source file throws a `ParseError` whose `name` is `'GenerationMismatchError'` by default; the subclass is not exported. With `generationMismatch: 'null'`, it reads as absent. A mismatched reference to an edited object also reads as absent. Malformed filter names and parameter dictionary entries throw `ParseError` with reason `stream-filter`. The encoded read lists filter names and parameters without interpreting the parameters. The decoded read follows references to the values its decoders use.

`decodeStream` defaults to the document's `maxDecodedBytes` (16 MiB by default). An explicit limit can be higher or lower. The limit applies to every filter's output and to the returned bytes, with `ResourceLimitError` reason `max-decoded-bytes` past it. PNG predictors count the sample bytes after stripping row tags. Flate or LZW output before prediction is separately capped at the sample limit plus the possible row tags. Both stages count against `maxProcessedBytes`. A raised limit is bounded only by that operation budget, and the read can allocate buffers up to the requested limit plus space for row tags and decoder work. Each method is one [document operation](packages/core/README.md#work-per-operation), and [`withBudget`](packages/core/README.md#one-budget-across-several-calls) runs several under one budget. The decoded read charges the stream to `maxProcessedBytes` and the encoded read charges the work of resolving objects. Both reads run any pending conversion that produces the stream.

## Inspecting a file

`listFonts`, `listColorants`, `walkPaints`, `extractText` and `matchText` read a loaded document without changing it.
Damaged content never makes them throw: what cannot be read becomes a warning or a problem, and the page results of `listColorants`, `walkPaints` and `extractText` say `complete: false`.
They throw `InvalidArgumentError` for a page index that is not a page or a mode, limit or page list outside its type, as `groupGlyphs` and `orderGlyphs` do for a layout outside `GlyphLayout`, and `ResourceLimitError` past their limits.
The inspection functions bound content interpretation as follows. A form, tiling pattern cell, Type 3 glyph procedure, soft-mask group or annotation appearance counts against `maxOperations` and `maxContentBytes` each time it is drawn, except a draw of a form that `walkPaints` with `forms: 'once-per-state'` skips, which counts only its `Do` operation. A form, soft-mask group or annotation appearance also counts against `maxProcessedBytes` what decoding its data charges each time it is drawn, although a page usually decodes it for its first two draws only ([processed bytes](packages/core/README.md#processed-bytes) lists the exceptions).
`extractText`, `listFonts`, `listColorants` and `walkPaints` take `maxOperations` and `maxContentBytes` as options, a non-negative safe integer each, and apply them to each page; an absent or `null` option is the default.
`listFonts` checks them always, but they bound content only when `shownOn` has it interpret the pages.
The same four take `maxProcessedBytes`, which caps the bytes the whole call processes below the document's own `maxProcessedBytes` and never raises it; see [a cap on one call](packages/core/README.md#a-cap-on-one-call).

| Limit                                               |      Value | Configurable by   | Error                |
| --------------------------------------------------- | ---------: | ----------------- | -------------------- |
| Content operations per page                         | 10,000,000 | `maxOperations`   | `ResourceLimitError` |
| Decoded content lexed per page                      |    256 MiB | `maxContentBytes` | `ResourceLimitError` |
| Nested content streams                              |         64 | Fixed             | `ResourceLimitError` |
| Graphics-state saves (`q`) within one stream        |         64 | Fixed             | `ResourceLimitError` |
| Marked-content sequences across nested streams      |         64 | Fixed             | `ResourceLimitError` |
| Pending content operands                            |     16,384 | Fixed             | `ResourceLimitError` |
| Direct values in one operand, including the operand |     16,384 | Fixed             | `ResourceLimitError` |
| CMap definitions and array destinations             |     65,536 | Fixed             | `ResourceLimitError` |
| Definitions across a resolved `usecmap` chain       |     65,536 | Fixed             | `ResourceLimitError` |
| CMap codespace checks per page                      | 10,000,000 | Fixed             | `ResourceLimitError` |
| Glyphs extracted per page                           |  1,000,000 | `maxGlyphs`       | `ResourceLimitError` |
| `matchText` comparisons and search steps            |  2,000,000 | Fixed             | `ResourceLimitError` |
| Opaque-rectangle comparisons per page               |  4,000,000 | Fixed             | `ResourceLimitError` |
| TrueType format 14 variation entries                |     16,384 | Fixed             | `ResourceLimitError` |
| `listColorants` Colorants entries read per page     |     65,536 | Fixed             | `ResourceLimitError` |

Identical codespace ranges and opaque fills under the same clip are indexed once. Inherited codespace ranges are shared between CMaps instead of copied into each child.

`extractText` tests each glyph's boxes and each opaque rectangle fill against the clipping path in force, and charges the tests to the call's `maxProcessedBytes` in steps of 8 bytes. A glyph takes one box test and point tests at a grid of 5 by 5 points on its boxes: 27 for a glyph inside the clip that no later fill covers, and at most 75. A point test takes one step for each path of the clip it visits and one for each edge it walks; a box test takes one step for each path, 16 more for each path whose bounds the box meets, and 4 for each edge of that path it tests when the box's corners and centre agree. A path of 16 edges or more lists its edges by horizontal band at its first test, at one step per edge, one per edge for each division into bands it tries, one per band and two per entry, and then a point test walks only the edges listed in its band, and a box with horizontal and vertical sides tests only the edges listed in the bands its height spans, at one more step for each band and entry it reads. A point outside the bounds of any path of the clip, or farther than 10⁻⁶ inside an axis-aligned rectangle or inside every path of a clip made only of them, takes one step. Past the budget, the call throws `ResourceLimitError` with reason `max-processed-bytes`. A clip of more than 10,000 vertices is not tested: the glyphs under it are classified `unknown` and cost nothing, while a clip just under that size is charged for each test.

### Fonts

`listFonts(document)` returns one entry per font dictionary the pages reach through their resources, with its subtype, name, descendant CIDFont, embedding, subset tag, encoding, ToUnicode state and problems, the pages whose resources reach it (`pages`) and the pages whose content shows text with it (`shownOn`).
The inventory follows a shading pattern's own `ExtGState` to its `Font` and to fonts reachable through its soft-mask group.
Filling `shownOn` interprets every page; `shownOn: false` gives an inventory of resources alone.
A Type 3 font's embedding is `not-applicable`, since its glyphs are content streams in the font dictionary, and its `type3.glyphs` says whether they paint `vector` shapes, `image`s, both (`mixed`), or cannot be read.
Entries that share a `descriptor` are parts of one font, such as Type 3 fonts that each hold up to 256 of its glyphs.

### Spot colorants

`listColorants(document)` lists each page's colorants by name bytes, for every page or those its `pages` option names.
A colorant is `painted` when a painting operator reaches it in content, forms, patterns, Type 3 glyphs, images, shadings or printable annotation appearances; `selected` when executed content sets its colour space without a visible mark; and `declared`, with each reason that applies, when it is named where its colour does not print: in resources, a soft mask's group, a `d1` glyph procedure or an uncoloured pattern cell, annotations that do not print, content that optional content hides (`hidden-optional-content`), the `Colorants` dictionary of a DeviceN space's attributes (whatever its `Subtype`) for a colorant that is not a component of the space and, in an NChannel space, not named by that space's own `Process` dictionary, or `SeparationInfo`; a painted or selected colorant also lists every such reason except `resources`.
The resource inventory also lists colorants reachable through a shading pattern's `ExtGState`, including colorants declared in its soft-mask group.
`painted` is what separations print.
Optional content is read under the document's default configuration, as [ISO 32000-1:2008, 8.11.4.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) has a printing application read it, and the result tells three things apart.

- A mark is a paint that optional content does not hide, and only a mark is `painted`. A paint that hidden marked content or the object's own `OC` entry hides is declared `hidden-optional-content` instead, whichever of the two hides it.
- An executed selection is a colour space set in hidden marked content, also inside a form drawn there. 8.11.3.1 has such content still set its graphics state, so with no mark the colorant is `selected: ['colour-space-only']`, and Ghostscript's `tiffsep` makes its plate, blank.
- A skipped object is a form, image or annotation that its own `OC` entry hides, or a tiling cell or Type 3 glyph procedure that a hidden paint would draw. 8.11.3.1 lets a reader skip it, so what it selects is only declared, and Ghostscript makes no plate for it.

So in Ghostscript's separations a plate is made for what is `painted` or `selected`, and only a `painted` colorant can leave ink on it, as tint and geometry decide; Ghostscript 10.05.1 differs in three cases:

- It draws an annotation whose `OC` entry hides it, and makes its plate.
- It also applies a group's own `PrintState` when printing, which 8.11.4.5 leaves to viewers, so its plate stays blank where `extractText` and `listColorants` warn `optional-content`.
- It makes a plate for the shading a shading pattern paints in as soon as `scn` chooses the pattern, which is not reported as a selection.

`optionalContent: 'ignore'` reads every paint as a reader without optional content support draws it, as a RIP that ignores optional content prints it.
Text in a Type 3 font is drawn in every render mode but 3, the only mode that changes such text ([ISO 32000-1:2008, 9.3.6 and Table 113](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)): a `d1` glyph's shape is painted in the fill colour of the text at its fill alpha, whatever its description paints with, and a `d0` glyph, or one whose description declares neither, paints what its description's own operators paint.
Tints and geometry are not considered: a colorant painted at tint 0, outside the CropBox or wholly clipped away is painted.
A device colour space that a paint uses is read as the `DefaultGray`, `DefaultRGB` or `DefaultCMYK` space the current resources give it, also where it is the base of an Indexed space or the underlying space of a Pattern space, but not where it is the alternate space of a Separation or DeviceN space, which [ISO 32000-1:2008, 8.6.5.6](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) replaces "only if the alternate colour space is actually selected".
`All` and `None` have the kinds `all` and `none`, Separations named `Cyan`, `Magenta`, `Yellow` or `Black` are `process`, and `alternates` lists each distinct alternate definition, so that one spot defined two ways shows.
A name that any colour space on the page gives as a spot, as a component or as an extra `Colorants` entry, is `spot` even where an NChannel space's `Process` dictionary also lists it, and its `painted`, `selected` and `declared` then include its uses as that process component.
A `SeparationInfo` device colorant takes its kind from the colour spaces that name it, and from its name only where none does.

### Paints

`walkPaints(document, pageIndex, visit, options)` calls `visit` with each painting operation of a page in content order, then with those of the annotations its `annotations` option chooses, until `visit` returns `'stop'`.
It walks fills, strokes, glyph fills and strokes, images, image masks and shadings, in forms, tiling pattern cells, Type 3 glyph procedures, soft-mask groups and annotation appearances, and reports each chosen annotation without an appearance to draw.
A fill and stroke and text that fills and strokes give two paints, fill first; a tiling pattern's paint and a Type 3 glyph are not paints of their own, since the paints of the cell or the glyph's procedure follow, and paths that only clip are not paints.
Each paint says what it marks:

- `mark: 'none'` leaves no mark, because optional content hides it in a reading every renderer shares, its alpha is 0 (for an image or image mask, that of the transparency groups it is in, since Ghostscript draws an image it downsamples whatever its own alpha), it is in a soft mask's group, or it paints a Pattern space with no pattern.
- `mark: 'colour'` deposits `colour`, composited with the Normal blend mode and no transfer function: its space, its components after Default colour space substitution and an Indexed space's lookup, and for a Separation or DeviceN space the `alternate` colour its tint transform gives.
- `mark: 'unknown'` is a paint whose colour the walk does not know: an image's samples, a shading, a paint that optional content hides only in a reading renderers differ on (a membership dictionary with a visibility expression, the `AllOn` policy, an unknown policy, or an `OCGs` entry that is not an array of groups, which 8.11.2.2 reads as this does, or a repeated key in an optional content dictionary, and an annotation's `OC` entry, which Ghostscript ignores when printing), a colour that cannot be resolved (an Indexed index past `hival` or below -1, which renderers paint differently, and an Indexed lookup shorter than `hival` asks, which Poppler refuses, among them), a `None` separation or a DeviceN space of `None` colorants only, which renderers paint differently, an annotation without an appearance, a blend mode other than Normal, a transfer function (`TR`, `TR2`, or that of the paint that draws a tiling cell), or a device colour that a Default colour space replaces with a space other than ICCBased, which MuPDF does not apply, or where the streams drawing it give different Default spaces, since Ghostscript and Poppler read them from other streams than the current resource dictionary 8.6.5.6 names.

In `colour.space`, a Separation gives its name as `colorant` and a DeviceN gives its names as `colorants` in component order. Each name is decoded as UTF-8, retaining a leading U+FEFF. If a name contains invalid UTF-8, the entire name is read as Latin-1, with one character per byte. `colorantBytes` gives a fresh copy of the original PDF name bytes for a Separation and an array of fresh copies in `colorants` order for a DeviceN.

Each paint also carries its operation, alpha, blend mode, soft mask, transform, the content streams it is in and its open marked content; what it shares with other paints is frozen, so the walk allocates one object a paint.
Optional content is read as `listColorants` reads it, apart from what it hides only in a reading renderers differ on, which is unknown, and `optionalContent: 'ignore'` reads every paint as visible.

`forms: 'once-per-state'` walks a form XObject's paints once for each distinct state that can change them and skips the form's later draws in an equal state, so a page that places one symbol thousands of times costs its distinct content rather than every placement; `forms: 'every-draw'`, the default, walks every draw.
A skipped draw reports nothing: no paints, no warnings, and so no transform, sources or marked content for that placement, and `paints` and `operations` count only what was walked. Its `Do` operation counts against `maxOperations` and its bytes in the content that draws it against `maxContentBytes`; nothing of the form counts, neither its decode nor its content nor its glyphs.
What stays equal to `every-draw` is the set of paints compared without `sequence`, `transform`, `sources` and `markedContent`, the warning codes, `complete`, and every judgement made from that set, such as whether the page paints only white; the order, the counts and the positions do not.
The state holds everything a form inherits that can change a paint it reports: the fill and stroke colour spaces and colours, the font, the text state, the alpha constants, the blend mode, whether a soft mask and a transfer function are set, the enclosing transparency groups, whether optional content hides the draw, how many marked-content sequences are open and whether optional content hides one of them, in any reading and in one renderers agree on, the content streams the draw is in and those being drawn, the resource dictionaries, and the document's revision, so a draw after an edit from the callback is walked again.
It is compared by value, except that a pattern, a colour of more than 32 components, a colour space or ColorSpace resource name that is not a name of at most 64 bytes, the content streams a draw is in when one is a Type 3 glyph whose font and name together pass 1,024 characters, and a colour or set of content streams whose description passes 1,024 characters or the bound below are compared by identity, as the font and the resource dictionaries are, so that an object parsed again makes a new state rather than a wrong match.
The transformation matrix and the clip are left out because a paint reports them only as its position: a paint the clip hides is reported all the same, and a soft mask or a pattern positioned by the matrix paints the same colours wherever it lies.
A form without an indirect reference, a form an edit set or added, whose data the caller may change in place, a form whose walk reads another stream an edit set or added, such as a nested form, a pattern cell, a glyph procedure or an Indexed lookup, and a form whose walk shows Type 3 text in a glyph that paints in the colour of the text or has no procedure, whose paint the walk pairs with the paints after it, are walked at every draw, and so are tiling pattern cells, Type 3 glyph procedures, soft-mask groups and annotation appearances, though a form drawn inside one can be skipped.
Type 3 text of a glyph without a procedure to run waits for the next paint or clipping path at its depth or shallower, and a draw whose first walk made one is walked again rather than skipped while the text waits, so that the text is reported, and `visit` called, where `every-draw` does so.
A walk of a form in which `visit` throws a `ParseError` or `UnsupportedFeatureError`, or a font fails to load, which a `cmapProvider` that throws can cause, is not kept, so the next draw in that state is walked again.
A page keeps up to 4,096 states, and up to 1,048,576 characters (UTF-16 code units) of their keys and of the descriptions of colours and content streams the keys share; past either bound a draw in a new state is walked as in `every-draw` and not kept, and the states already kept still skip their draws. The walk takes `maxOperations`, `maxContentBytes`, `maxGlyphs`, `maxProcessedBytes` and `cmapProvider` as `extractText` does, and each evaluation of a tint transform counts against the processed bytes of the call before it runs, as much as the work it can do: 192 bytes, plus for a sampled function of m inputs 64 and 3 × 2^m × (BitsPerSample + m) for each output, 96 for each output of an exponential function, 16 for a stitching function and five for each of its subfunctions plus the charge of the costliest of them, and for a calculator function three for each byte of its program, 16 for each of its inputs and outputs, 256 for each `roll`, 24 for each `and`, `or` and `xor` and 8 for each arithmetic operator in it; each function evaluated on bounds adds one byte, an evaluation that fails 512 more, and building a transform one for each function and each entry of a `Functions` array it reads. A transform of many inputs therefore counts much more for each distinct set of tints than its length: a DeviceN space of eight colorants with a sampled transform of 2^8 samples counts about 50,000 bytes for each, so a page that paints 5,000 distinct tints in it counts about 250 MB, where a caller with a small `maxProcessedBytes` may see `max-processed-bytes`. A walk evaluates each tint transform once for each set of tints and keeps up to 4,096 of these evaluations, holding up to 65,536 numbers in all, so a colour that operators set again counts only its lookup: one byte for each tint, and four more for each when the tints differ from the last ones looked up in that transform. An evaluation past those limits is not kept and counts each time. An indirect colour space, or a space whose tint transform is indirect, is known by its object number, so a space parsed again because `parsedObjectCacheBytes` did not keep it finds what was kept; an edit of the document from the `visit` callback drops everything kept.

This example accepts a page only when the walk reads every paint, those of printable annotations included, as leaving no mark or depositing white, and reads the whole page as regular content.

```ts
import type { PagePaint, PaintColour } from '@pdfwright/core';

import { loadDocument, walkPaints } from '@pdfwright/core';

const isWhite = ({ space, components, alternate }: PaintColour): boolean => {
  switch (space.family) {
    case 'DeviceGray':
    case 'DeviceRGB': {
      return components.every(value => value === 1);
    }
    case 'DeviceCMYK': {
      return components.every(value => value === 0);
    }
    case 'Separation':
    case 'DeviceN': {
      return components.every(value => value === 0) && alternate !== undefined && isWhite(alternate);
    }
    default: {
      return false;
    }
  }
};

const leavesNoInk = (paint: PagePaint): boolean => paint.mark === 'none' || (paint.mark === 'colour' && isWhite(paint.colour));

export const paintsOnlyWhite = (input: Uint8Array, pageIndex: number): boolean => {
  const walk = walkPaints(loadDocument(input), pageIndex, paint => (leavesNoInk(paint) ? undefined : 'stop'), { annotations: 'printable' });
  return walk.complete && !walk.stopped;
};
```

White is what each colour space calls no ink: 1 in DeviceGray and in each DeviceRGB component, 0 in each DeviceCMYK component.
A Separation or DeviceN colour is white only at tint 0 in every colorant and when its alternate colour is white too, since a device with the colorant puts no ink on its plate and a composite render paints the alternate; a spot named `White` at tint 1 is ink.
The example treats CalGray, CalRGB, Lab and ICCBased colours, also where a Default colour space puts them in place of a device space, as ink, since whether they are white depends on the profile and the output.
It reads an `unknown` paint as ink, and a page whose walk is not `complete` as not only white. It does not consider geometry: a paint outside the page's boxes, wholly clipped away or covered by a later paint still counts.
Overprint is not considered either: it can only leave a colour that was painted before unchanged ([ISO 32000-1:2008, 8.6.7](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)).

The example is backed by recorded comparisons with Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03, whose readings of 88 pages and of 117 numbers of type 4 programs the oracle tests record, and by the walk taking colours only from the regular class of content and functions below. It is not a proof: a caller who needs certainty for arbitrary files should render the page.
The limit of 32 characters for a number, and the 16 characters of a type 4 number that Ghostscript reads, are fitted to the readings recorded, not taken from the renderers' sources.
The example can still accept a page a renderer inks where the file's cross-reference data would make that renderer rebuild it while this reads it as written: a `startxref` offset that is off or written with a sign or after a comment, a cross-reference entry written with a sign, a trailer `Size` that is absent, too small or hundreds of characters long, or bytes before the header or after `%%EOF`, each followed by a later copy of an object, which the rebuilding renderer reads in place of the one the cross-reference data names; and a hybrid file whose classic table frees an object that its `XRefStm` stream gives, which Ghostscript reads.
The walk can also be complete for inline image data that the renderers end in different places:

- DCT data with a marker segment that holds `EI` between its last scan and its EOI marker, which MuPDF and Poppler end at that `EI`;
- CCITTFax data with bytes between its coded rows and its EOFB or RTC marker, which Ghostscript decodes as further codes;
- CCITTFax data in ASCII85 text that holds `EI` after the coded rows the image needs, which MuPDF and Poppler end at that `EI`;
- group 4 CCITTFax data whose EOFB marker is cut short, which Poppler reads past its `EI`;
- the data of an image that optional content hides, which Ghostscript reads as content up to an `EI` token.

The trailer and the dictionary of a cross-reference stream are not read again for how they are written, and an object that was set no longer tells that the source repeated a key in it.

The walk is incomplete, with a `renderers-differ` warning, for content outside the regular class.
If a filter exceeds the document's `maxDecodedBytes` while the walk checks where inline image data ends, the walk reports `inline-image-decode-limit` with the byte limit and is incomplete. If inline image data contains an `EI` pair and the final filter exceeds the image's sample count at or below that byte limit, the walk reports `renderers-differ`.
It reads again, once for each object of a document and counted against the processed bytes of the call, the source of every indirect object it read, with the object that holds its stream's `Length`, read once however many streams name it, and, for a member of an object stream, the stream's own object and header; an object that was set is judged by what the source wrote for its number, since a save copies the values a change left alone as they are written. A first walk of a document is charged about one and three quarter times what it was charged without this, and later walks nothing more for it. The other inspections do none of this.
Content and objects are outside the class for:

- an operator that Annex A of ISO 32000-1:2008 does not define, also between `BX` and `EX`, such as a glued `fQ`, which Ghostscript splits;
- a number of more than 32 characters, in content or in an object the walk reads, since Ghostscript and MuPDF read a number into 256 characters, cut a longer one, and Ghostscript fails to read the object it is in; a plus sign and zeros before a digit, which 7.3.3 allows, all three read alike;
- a name, in content or in such an object, with a null byte, where Ghostscript and Poppler end it, a number sign that two hexadecimal digits do not follow, where Poppler reads a delimiter as a digit, or more than 127 bytes, of which MuPDF keeps 127; and a literal string with a carriage return in an object the walk reads, where an Indexed lookup is a string: 7.3.4.2 reads the carriage return as a line feed, alone or with one, and the renderers each otherwise, which moves the entries of the lookup;
- an object the walk reads that the cross-reference data has no entry for, which Ghostscript looks for in the body of the file where this reads null; an integer object without `endobj`, which MuPDF reads on into the next object as the start of a reference; a stream the walk reads that does not end where its `Length` says, since Ghostscript and Poppler read to the `Length`, or whose indirect `Length` is itself a stream; a `Length` held in an object stream is read as any other, as Ghostscript's own files write it, and only the `Length` of an object stream must be direct or an object of the file (7.5.7); a member of an object stream whose header repeats an object number, lists offsets that do not increase, or does not hold one pair a member, which Poppler refuses and MuPDF reads by the first number; and an object that cannot be read again;
- a page object without a `Type` of `Page`, in which Ghostscript finds no page; a page or a page tree node above it whose `Parent` is not the node that holds it, since MuPDF inherits along `Parent`, or whose `Resources` entry is null or not a dictionary, which Ghostscript and MuPDF read as resources of its own; and a file whose cross-reference data had to be reconstructed, as that of a file whose trailer names no catalog, which no renderer draws;
- an inline image whose data renderers end elsewhere than the walk does, since 8.9.7 does not say how the end is found: all three read unfiltered data by the length its parameters give, so data of another length; Ghostscript runs as operators what follows a filter's end of data before `EI`, and MuPDF and Poppler skip it and stop decoding once they have the samples the image needs, so filtered data that does not decode through ASCIIHex, ASCII85, RunLength, Flate and LZW to each filter's end-of-data marker with only white space after it, where a filter inside an outermost ASCIIHex or ASCII85 layer may instead end with that layer, filtered data that holds an `E` followed by `I` and decodes to more samples than the image needs, DCT data that does not end at its EOI marker, and CCITTFax data with an `EI` in it outside the text of an ASCII layer, without `EndOfBlock`, or with anything but white space after its EOFB or RTC marker, or with no RTC where it is not group 4; parameters the renderers read differently: a width or height that is not a whole number, a `BitsPerComponent` that is absent, not an integer, or from 0 to 30 and not 1, 2, 4, 8 or 16, an image mask of other than 1 bit, an `ImageMask` that is not a boolean, no `ColorSpace`, a Pattern space, or a filter none of them implements; and, for parameters all three refuse, which end the data at the first `EI`, an `EI` inside the data, which this does not end at one no white space precedes; finding where the data ends is charged its length and what decoding it costs;
- an operator with operands past those it takes, of another type, or outside the values its clause allows: a number of 2^31 or more in magnitude; a device colour component outside 0 to 1; `SC`, `sc`, `SCN` or `scn` operands that are not the components of the current space within their ranges, an Indexed index that is not an integer, and a name other than the pattern of `SCN` or `scn` in a Pattern space; a render mode other than 0 to 7; and line caps, joins, widths, miter limits, flatness and dash arrays outside the values of Table 52;
- a colour operator in a `d1` glyph procedure, which Poppler applies where it does not cache the glyph, and a comment that ends one content stream, which MuPDF and Poppler carry into the next;
- an inline image that writes a key twice, an image mask with a ColorSpace, an indirect `ImageMask` or more than 1 bit a sample, an XObject that is neither a form nor an image, and a tiling pattern whose `PaintType` is not an integer;
- a `Q` with no saved state to restore outside a form or an annotation appearance, a `BM` entry that names no blend mode while another than Normal is current, an annotation flag word that is not an integer, and an `EMC` that would end a hidden sequence the stream drawing it opened;
- a resource of a type Table 33 does not allow, a stream where a dictionary is required, which MuPDF reads and Ghostscript or Poppler ignore, a key repeated in any dictionary the walk reads, of which Ghostscript reads the first and the others the last, a ColorSpace resource of the content or of a stream drawing it named like a device family or `Pattern`, and a graphics state parameter dictionary with an entry of a type or value Table 58 does not allow, which Ghostscript drops whole;
- a resource that a form or Type 3 font without `Resources` names, where 7.8.3 takes the page's and renderers those of the stream drawing it, or that a tiling pattern without `Resources` names.

The `alternate` of a Separation or DeviceN colour is given only for a tint transform in the regular class, at the tints it admits, and is unresolved otherwise:

- a type 2 function;
- a type 4 program of numbers written as plain decimals, without exponent or plus sign, that Ghostscript reads as their values: it reads the first 16 characters of a number, so an integer has at most 16, a real has its period among its first 17, and a digit past the sixteenth character is admitted only where dropping it leaves the same number or one that rounds to the same single-precision number, as in `0.30000000000000004`; below 2^31 in magnitude and, for an integer, at most 2^24; and of the operators `add`, `sub`, `mul`, `div`, `neg`, `abs`, `cvr`, `pop`, `dup`, `exch`, and `copy`, `index` and `roll` right after counts written as integers, separated by spaces, tabs and line ends only, since Ghostscript does not separate words at a form feed: no branches, comparisons, transcendental functions or rounding anywhere in the program;
- a type 0 function with Domain `[0 1]`, the default Encode and a Decode of `[0 1]`, its `Size`, `BitsPerSample` and `Order` written as integers, at tints of exactly 0 or 1, its first and last samples;
- a type 3 function whose Bounds increase strictly inside its Domain and whose Encode maps each subdomain onto itself, at a tint strictly inside one subdomain, and whose every subfunction, the ones the tint does not select too, is in the class, takes one input, gives as many outputs as the others and has a Domain that holds its subdomain, since Ghostscript and Poppler refuse the whole function for one subfunction they refuse;
- in each case with no repeated key, an integer `FunctionType`, a Range that counts the outputs, every number below 2^31 in magnitude, and every indirect object of the function regularly written, as the walk requires of the objects it reads.

Each function admits a tint only where every reading of it lies within its Domain, and gives a colour only where every reading of each output lies within its Range and the alternate space's ranges, so that no renderer's clipping, or its absence, changes the result. The walk evaluates the class on bounds that hold every arithmetic from single precision up; a component is reported where all of them give the same value, or where all give a value strictly inside its range within 2^-12 of the range of one another.
Ghostscript, MuPDF and Poppler also differ from the specification and from one another in reading optional content, as listed under Text below, and the walk reports what they hide differently as unknown; MuPDF also ignores transfer functions, paints a `None` separation in its alternate space and draws the annotations that do not print, as Poppler does, and Ghostscript paints a DeviceN space of `None` colorants in its alternate space; the walk reports these as unknown, and also the paints of a `d1` Type 3 glyph in a stroking render mode where the stroke colour differs from the fill colour, which MuPDF strokes in the stroke colour, and the paints of a tiling cell at its own alpha, since MuPDF does not composite a cell at the alpha of the paint that draws it. A page the example rejects may still print white: all three renderers hide a group whose `Intent` the default configuration does not include, which 8.11.2.3 says has no effect.

### Text

`extractText(document, pageIndex)` returns the glyphs a page shows in content order, each with its code, font key, CID and GID where known, and three layers of text: `toUnicode`, `encodingText` (from the glyph name or CID collection) and the ActualText span it lies in.
`text` is the glyph's own text, its ToUnicode text else its encoding text, never ActualText; when it is null, `reason` says why.
ActualText is a text string, decoded as the Info values `readMetadata` reports are, and a span's `language` is its first language escape, else its `Lang` entry.
Positions are in the page's default user space, before `/Rotate` and `UserUnit`, and boxes are advance boxes, not ink bounds; writing mode 1 follows `W2` and `DW2`.
Each glyph is flagged `notdef`, `empty` (a Type 3 glyph that paints nothing) and `visible`, which is false for optional content that hides it, render modes 3 and 7 (for a Type 3 font only 3), alpha 0 (for a `d1` Type 3 glyph the fill alpha, and for any other the alpha of every paint its description makes), a soft mask's group, a degenerate size or an empty glyph; `covered`, `coreHidden` and `clip` say what the clip and later opaque fills of axis-aligned rectangles hide, and fills of other shapes, images and shadings are not considered.
Optional content is read under the document's default configuration, as [ISO 32000-1:2008, 8.11.4.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) has a printing application read it: a glyph in an optional content group or membership dictionary that the configuration turns off, in a form or image whose `OC` entry does, or in an annotation whose `OC` entry does, has `invisibleBecause: 'optional-content'`, as does a Type 3 glyph whose procedure paints only in such content, and a fill there covers nothing.
`optionalContent: 'ignore'` reads every glyph as a reader without optional content support draws it.
Renderers and RIPs do not all draw what the specification hides: Ghostscript 10.05.1 draws an annotation whose `OC` entry hides it and ignores visibility expressions (`VE`), reading `OCGs` and `P` instead; MuPDF 1.25.1 also ignores `VE`, reads `AllOn` and `AnyOff` of groups in different states the other way, and draws a `d0` Type 3 glyph shown in hidden content; Poppler 25.03 agreed with the specification on every case tested. `optionalContent: 'ignore'` matches a device that draws all optional content; neither mode matches one that hides some of it and draws the rest, as Ghostscript does with annotations, so a caller printing through such a device checks what it draws there itself.
Its `annotations` option reads the normal appearances of `'printable'` annotations or `'all'` of them after the page content, and none by default.
Its `cmapProvider` option supplies predefined CMaps: Identity-H and Identity-V are built in, and without a provider a string in another CMap of ISO 32000-1 Table 118 has `reason: 'predefined-cmap-unavailable'`. A caller loads such files, for example from Adobe's `cmap-resources` and `mapping-resources-pdf` repositories, before extracting, since extraction is synchronous.

`groupGlyphs(glyphs, layout)` returns one group per row in `rows` (top to bottom, with glyphs left to right) or per column in `columns-rtl` (right to left, with glyphs top to bottom).
`content` returns one group in the order the content stream draws the glyphs in, and empty input returns no groups for any layout.
Use the groups to insert line breaks or spaces when joining text. `orderGlyphs(glyphs, layout)` returns the same glyphs in a flat array.
It does not detect the layout: mixed layouts on one page, rotated pages and bidirectional text are not handled, and ruby set beside its base text becomes a row or column of its own, so a caller selects the glyphs to order (by region, font or size) first.

### Checking the text of a proof

`matchText(page, intended)` compares the text a page shows with an intended text, such as a printed name, code point for code point.
A caller checking a print proof extracts with `annotations: 'printable'` and treats any status but `match` as a rejection.
Text that optional content hides is left out of the comparison; `listFonts` reads every font the content shows, hidden or not, so the example below still requires a font shown only in hidden content to be embedded, as a RIP that ignores optional content prints it.
This example accepts the first page of a proof only when it matches the name and every font it shows is embedded or draws vector Type 3 glyphs.

```ts
import type { TextMatch } from '@pdfwright/core';

import { extractText, listFonts, loadDocument, matchText } from '@pdfwright/core';

export interface ProofCheck {
  readonly accepted: boolean;
  readonly match: TextMatch;
  readonly unembedded: ReadonlyArray<string>;
}

export const checkProof = (input: Uint8Array, name: string): ProofCheck => {
  const document = loadDocument(input);
  const match = matchText(extractText(document, 0, { annotations: 'printable' }), name);
  const unembedded = listFonts(document)
    .fonts.filter(font => font.shownOn.includes(0))
    .filter(font => font.embedding.state !== 'embedded' && font.type3?.glyphs !== 'vector')
    .map(font => font.key);
  return { accepted: match.status === 'match' && unembedded.length === 0, match, unembedded };
};
```

By default the glyphs compared are those that paint (or are empty Type 3 glyphs, which count as missing where they stand for text) and are not covered, not entirely hidden, not clipped out and not under a clip whose shape is unknown, and whose box's centre lies inside the CropBox clipped to the MediaBox (ISO 32000-1:2008, 14.11.2); `select` replaces that choice and `order` reads them in another layout.
Neither text is normalised: NFC rewrites compatibility ideographs such as 神 (U+FA19) to another registered form, and NFKC erases the difference between full-width and half-width forms that a print must keep.
Instead, a few folds read characters on the page's side as the characters they commonly stand in for: `radicals` reads CJK radicals as their Unicode Equivalent_Unified_Ideograph, except U+2F2A, U+2F2C and U+2F3E, `vertical-forms` reads vertical presentation forms as the characters they stand for, `ligatures` reads Latin ligatures as their letters, and `shared-glyphs` reads U+2027 as U+30FB.
The `folds` option chooses them and `equivalents` adds pairs a caller has verified; the result lists each fold used, and `embedded-cmap` among them when a glyph was accepted for an intended character because its font's embedded cmap maps that character to exactly the glyph drawn.
When the selected glyphs are two or more consecutive copies of one run, each shifted from the first by less than a quarter of the font size and half the run's advance, only the last copy drawn is compared unless `duplicates` is `'keep'`; white space and variation selectors follow the `whitespace` and `variationSelectors` options.

The status is `mismatch` when a glyph is `.notdef` or empty (`missing-glyph`), a glyph has no text (`unmapped`), the texts differ (`substituted`, `missing`, `extra`), or font evidence contradicts the glyph's text (`glyph-disagrees`, `encoding-disagrees`).
`glyph-disagrees` means the embedded cmap or glyph width contradicts the text: the cmap maps it to another glyph, maps only its unfolded text to the drawn glyph, or cannot confirm a full-width character drawn half an em wide in a font without proportional widths for such characters. `encoding-disagrees` means a simple TrueType font's ToUnicode text contradicts its encoding text.
It is `unverified`, which a person must check, when the texts agree only on weaker evidence:

- `actual-text-disagrees`: an ActualText span says something its glyphs' own text does not; the glyphs' own text is compared, since a span can name the source character of a glyph that an OpenType feature such as `jis78` replaced.
- `variant-unverified`: only an ActualText span carries an intended variation selector.
- `glyph-unchecked`: a Type 0 font with a `CIDFontType2` descendant embeds a TrueType program without a usable Unicode cmap, so nothing confirms which glyph a code shows.
- `no-glyph-evidence`: an ActualText span none of whose glyphs is compared lies between compared glyphs.
- `partly-hidden`: the clip or later opaque rectangles cut more than 0.1 em into compared glyphs.
- `page-incomplete`: some of the page's content could not be read, so what it would have drawn is unknown.

A character whose Unicode `Vertical_Orientation` is `Tu` or `Tr` is often drawn in vertical text with a vertical alternate that the cmap does not give.
Such a character set upright in a column does not disagree for being drawn with another glyph than the cmap's, and wherever the cmap does not list it, it is not checked by its width or its own text.
`evidence` is `glyph-checked` when the embedded cmap of every compared glyph's font maps the glyph's text to the glyph drawn, and `glyph-text-only` when some glyph was checked by its text alone, as a Type 3 glyph or a simple font's always is.

`match` means every compared glyph is a real, painting glyph of its font, and the glyphs' own text, and any ActualText, which must agree with it, equals the intended text in the chosen order after the listed folds.
It does not prove that the shapes are right where no embedded TrueType cmap confirms the glyph (Type 3 and simple fonts, `evidence: 'glyph-text-only'`) or where a substitution is invisible to the cmap, nor that no fallback font was used (`fonts` lists them so a caller can require one), and it does not check sizes, positions, colours or covering by anything but opaque rectangles.
`matchText`'s documentation lists what it cannot see, among them alpha near zero, a renderer that draws content optional content hides, and a glyph whose ToUnicode claims another character than the one it shows, without an ActualText span, when the font's embedded cmap does not list that character; of these, only half-width forms of full-width characters are caught, by their width.

### Chromium proofs

Chromium's print-to-PDF writes different font structures according to the font's outlines, which affects what `matchText` can check.

- Chromium's print-to-PDF writes a static TrueType-outline face such as IPAGothic as a `Type0` font with a `CIDFontType2` subset in `FontFile2`, an `Identity-H` CMap and a ToUnicode CMap; `matchText` checks each glyph against the subset's own cmap and reports `glyph-checked`.
- Chromium's print-to-PDF writes a CFF-outline face such as Noto Sans CJK JP as Type 3 fonts whose glyph procedures draw vector paths; `matchText` compares their ToUnicode text and reports `glyph-text-only`.
- Chromium's print-to-PDF writes a character missing from the chosen face in another installed font as a separate font resource, which `listFonts` lists independently and `matchText` includes in `fonts`.
- Chromium's print-to-PDF writes vertical text one glyph at a time with an `Identity-H` CMap, so `extractText` reports writing mode 0 for those glyphs (ISO 32000-1:2008, 9.7.5.2, Table 118).

A preflight that rejects Type 3 fonts outright rejects proofs using those fonts; one that accepts vector Type 3 glyphs tests `font.type3?.glyphs === 'vector'`.

### Bundled data

`@pdfwright/core` bundles the Adobe Glyph List, so that glyph names of simple fonts, Symbol and ZapfDingbats included, map to Unicode; the widths and FontBBox of Adobe's Core 14 font metrics, so that standard 14 fonts without a Widths array are positioned; Unicode 18.0.0's Equivalent_Unified_Ideograph, Vertical_Orientation and East_Asian_Width data, for the `radicals` fold and the cmap and width checks; and the International Color Consortium's `sRGB2014.icc`, for `srgbColorSource()` and `srgbProfileBytes()`.
Their sources and licence notices are in [`packages/core/THIRD-PARTY-NOTICES.md`](packages/core/THIRD-PARTY-NOTICES.md), which the package ships.
Adobe's predefined CJK CMaps are not bundled; a `CMapProvider` supplies them.

## Setting metadata

`readMetadata(document)` reports the document information dictionary, the catalog's XMP packet, one row per key mapped by XMP Specification Part 3, Table 20 (Title, Author, Subject, Keywords, Creator, Producer, CreationDate, ModDate, Trapped) with both values and their `agreement` (`agree`, `differ`, `indeterminate`, `info-only`, `xmp-only` or `absent`), the side ISO 32000-1:2008, 14.3.2 makes authoritative (`xmp`, `info` or `indeterminate`), the metadata streams other objects carry, the orphaned metadata streams nothing reachable references, and how many `<?xpacket begin=` headers a byte scan of the file finds in each place, including earlier revisions.
XMP reading accepts `readMetadata(document, { maxXmpTokens })`, and metadata edits accept the same option in `setMetadata(document, input, { maxXmpTokens })`. The default is 160,000 XML tokens per packet, in addition to fixed limits of 64 nested elements and 256 attributes per element. Packets past the cap are reported as unreadable with reason `too-many-tokens`; `setMetadata` refuses to discard one unless `unreadableXmp: 'replace'` is supplied.
`readMetadata` never throws for damaged metadata; what cannot be read is a finding.
`readMetadata(document, { scope })` chooses how much of the file it reads. The default, `'all'`, reads everything above, which means parsing every object reachable from the trailer, every object in use and the whole file. `'catalog'` reads the document information dictionary and the catalog's XMP packet and maps them, resolving only the trailer's Info and Root entries; the objects Info's values name, with what parsing them needs, such as a stream value's indirect Length; the catalog's Version and Metadata entries; the metadata stream's Length, Filter and DecodeParms and the objects they name; and each object stream that holds one of these, with its own Filter and DecodeParms and the objects they name. A stream among these whose Length is wrong is recovered by finding its endstream keyword in the loaded document's index of them, which reads backward from the end of the file for the last keyword once, without a charge, and forward from the stream's data to the keyword that decides it, never a block that an earlier search read; as in every read, the bytes it reads forward count against `maxProcessedBytes`. So its cost grows with those objects, the object streams that hold them and, when a Length is wrong, the length of the file, but not with the file's other objects. With `'catalog'`, `packets` is the string `'not-read'` rather than empty lists: in TypeScript, `packets.orphans` and `packets?.orphans` do not compile until the string is ruled out, while untyped JavaScript reads `undefined` from it, so `packets?.orphans ?? []` there turns not-read into an empty list. The `orphan-metadata` and `superseded-packets` findings, which only the walk and the scan report, are absent, so `findings` alone does not tell the scopes apart.
`readXmp(bytes, { maxXmpTokens, maxXmpBytes })` reads one XMP packet from its bytes, in UTF-8, UTF-16 or UTF-32, and returns `{ ok: true, packet }` with its wrapper, subject, top-level properties (each with its span in `bytes`) and findings, or `{ ok: false, reason }` when the bytes are not an XMP packet, with reasons such as `doctype`, `not-well-formed`, `undecodable` or `not-xmp`. It refuses a DOCTYPE and every entity but the five XML predefines, so no input expands. A `duplicate-property` finding, here and in `readMetadata`, is reported once for each namespace and local name that occurs more than once, and its detail shows the two joined and cut to 256 UTF-16 code units, so at the default token limit a packet yields at most 80,000 such findings of at most 279 code units each. Before decoding anything it throws `ResourceLimitError` with reason `max-xmp-bytes` for more than `maxXmpBytes` bytes, 16 MiB by default and at most 536,870,888, the longest string every supported runtime can hold. Past 160,000 XML tokens by default, 64 nested elements with start and end tags or 256 attributes on one element it throws `ResourceLimitError` with reason `max-xmp-tokens`, `xmp-depth` or `xmp-attributes`, refusing the token, level or attribute past the limit before reading it, and a `maxXmpTokens` that is not a positive safe integer or a `maxXmpBytes` outside its range throws `InvalidArgumentError`.
An Info text string is decoded as UTF-16BE after the bytes `FE FF`, as UTF-8 after `EF BB BF` in a PDF 2.0 file, whose header or catalog `Version` is 2.0 and whose header `writeGtsPdfxOutputIntent` has not lowered to 1.6 for the next save, and as PDFDocEncoding otherwise, so that in an earlier file those three bytes read as `ï»¿`; its `encoding` says which, as `utf-16be`, `utf8` or `pdfdoc`. Language escapes are removed and listed in `languages`, and `replaced` counts the undecodable bytes or code units read as U+FFFD. `checkPdfX4` and `writeGtsPdfxOutputIntent` read output intent text the same way, except that with PDF/X version lowering (the default) `writeGtsPdfxOutputIntent` compares a kept intent's identifier as PDF 1.6 reads text strings, as PDFDocEncoding after `EF BB BF`.

`setMetadata(document, input)` writes Info and the document's XMP packet from one input, so that they agree.

- A key left out keeps the document's value, taken from the authoritative side where the two disagree and from Info where neither is; `null`, or an empty string for a text key, removes it. `modificationDate` is required and sets ModDate, `xmp:ModifyDate` and `xmp:MetadataDate`, which are never read from a clock. Trapped `Unknown` has no XMP form, since `pdf:Trapped` is Boolean.
- When the catalog's metadata stream can be read and no other object shares it, the packet replaces it in place: every managed and legacy property is removed wherever it occurs, one `rdf:Description` holding the managed values is inserted before the `rdf:RDF` end tag, and the rest of the packet is kept apart from the white space before each removed property. An `rdf:Description` whose properties were all removed, and that holds nothing else such as a comment, an `rdf:ID` or an `xml:id`, is removed with the white space after it, so that repeating an edit before a save writes what one edit writes; in a packet whose descriptions name different subjects, the one that names the subject the managed values take stays when removing it would leave another subject first. A property kept as it is because the input leaves its key out, and that the earlier edit wrote, keeps that edit's `rdf:Description` too, so the repeated edit adds another one. Dates are written to each side at its own precision. For a key the input leaves out, a property that occurs once and agrees with the resolved value is left as it is, and so are a property in a form the mapping does not read, such as a qualified value, and a date or Trapped value in the packet that cannot be parsed; an Info value of the wrong type or a date that does not parse is kept unless the packet or the input gives the key a value.
- Legacy duplicates such as `pdf:Author` are removed (`removedLegacy`), and orphaned metadata streams are deleted (`deletedOrphans`).
- `xmpMM:DocumentID` is kept, or derived from the first file identifier when the packet has none; `documentId: { value }` writes the given value in place of either, and a document with neither throws `ValidationError` `document-id-required`. Pass `instanceId` to set `xmpMM:InstanceID`; otherwise it is derived when the document is saved from the DocumentID, the metadata date, the previous InstanceID and the objects the save writes as changed, added or deleted.
- With the default `revisions: 'remove'`, the next save must rewrite the file, so that it holds exactly one document packet, and `save({ mode: 'incremental' })` throws `InvalidArgumentError` `metadata-history`. A rewrite moves the bytes signatures cover, so a document with a populated signature field, AcroForm `SigFlags` that sets SignaturesExist (bit 1) or AppendOnly (bit 2) or cannot be read as an unsigned 32-bit integer (a negative value included), or a catalog `Perms` dictionary, is refused with `ValidationError` `signed-document`. `revisions: 'keep'` allows an incremental update and reports `saveMode: 'incremental-required'` for a signed document; a later full save throws `InvalidArgumentError` `signed-document` unless `save({ invalidateSignatures: true })` explicitly permits invalidation. With `revisions: 'keep'`, `supersededPackets` counts the packets an incremental update leaves in earlier revisions.
- A packet that cannot be read throws `ValidationError` `xmp-unreadable` unless `unreadableXmp: 'replace'`, and a value XML 1.0 cannot carry throws `ValidationError` `xmp-unrepresentable`. A text value holding U+001B throws `InvalidArgumentError` instead, here and wherever the library writes a text string, since that character opens a language escape and no text string can hold it. Everything is validated before anything changes.

The returned `MetadataChange` lists the values the edit discarded (`reconciled`), and its `findings` say what else a caller may need to know: a direct Info dictionary made indirect (`info-not-indirect`), a packet re-encoded as UTF-8 (`xmp-transcoded`), and values left as they were stored (`info-value-kept`, `xmp-value-kept`, `opaque-property-kept`).
The edit walks every object reachable from the trailer and reads every other object in use to find orphaned metadata; parsed objects are cached up to `parsedObjectCacheBytes`, so objects that do not fit are parsed again on each pass. Stream bytes borrowed from the input cost the cache nothing, since the document keeps the input anyway; segmented descriptors and any contiguous copies that readers need count against the cache budget. A rewrite unpacks any object stream that holds a changed object.
`createDocument({ info })` writes an agreeing XMP packet by default; it requires `info.modificationDate` (`ValidationError` `metadata-date-required`) and derives the DocumentID from the first file identifier unless `metadata.documentId` gives one. Pass `metadata.instanceId` to set the InstanceID, or `metadata: { xmp: false }` to write Info without XMP.

The next example reads Info and XMP, updates both from one input, and checks that two saves of the same edited document produce identical bytes.

```ts
import type { DocumentMetadata, MetadataChange } from '@pdfwright/core';

import { createDocument, loadDocument, pdfDate, pt, readMetadata, rect, setMetadata } from '@pdfwright/core';

export interface MetadataExample {
  readonly before: DocumentMetadata;
  readonly after: DocumentMetadata;
  readonly change: MetadataChange;
  readonly identicalBytes: boolean;
}

export const updateMetadata = (): MetadataExample => {
  const date = pdfDate({ year: 2024, month: 3, day: 1, hour: 12, minute: 0, second: 0, offset: 'Z' });
  const created = createDocument({ info: { title: 'Original title', modificationDate: date } });
  created.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
  const document = loadDocument(created.save().toBytes());
  const before = readMetadata(document);
  const change = setMetadata(document, { title: 'Revised title', modificationDate: date });
  const first = document.save().toBytes();
  const second = document.save().toBytes();
  const after = readMetadata(loadDocument(first));
  const identicalBytes = first.length === second.length && first.every((value, index) => value === second[index]);
  return { before, after, change, identicalBytes };
};
```

## Colour conversion and PDF/X-4 checks

`convertToCmyk` takes a caller-supplied RGB source ICC profile and a caller-supplied output-class CMYK ICC profile; no profile is assumed for DeviceRGB, and `srgbProfileBytes()` supplies the bundled sRGB profile when DeviceRGB colours are sRGB. It converts reachable RGB and calibrated paints in page content, forms, images, patterns, shadings, transparency groups and annotation appearances, and its report separates those changes. Exact black (every component 0) in RGB and calibrated-gray fill, stroke and annotation colours becomes K-only by default, and `pureBlack: 'convert'` converts it instead. RGB `DCTDecode` and `JPXDecode` image XObjects are kept encoded by default and listed in `images.keptRgbImages`, tagged with the source profile unless they already carry a colour space or, for JPX, name RGB in their `colr` box; compressed RGB inline images move to ICC-tagged image XObjects. JPEG markers, metadata and scan data, and JPX colour boxes, are read directly across encoded spans. An embedded ICC profile split across JPX spans is joined only after its size passes the profile limit; JPEG 2000 samples are not decoded. Their final conversion depends on the receiving renderer. Converted Flate images are generated as the save stream is read, so `toBytes()` materializes output that `toStream()` can deliver in bounded memory. When a converted image's soft mask has a `Matte`, its samples are unblended from that matte before conversion and the image gets a copy of the soft mask without `Matte` ([ISO 32000-1:2008, 11.6.5.3](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)); a `Matte` whose component count differs from the image's colour space, or a soft mask whose size differs from the image, throws `ValidationError`.
`compressedRgbImages` accepts `'keep-icc-tagged'` by default, `'refuse'`, or `'transcode'`. The transcode setting decodes 8-bit SOF0, SOF1 and SOF2 Huffman RGB JPEGs, a sequential frame in one scan by MCU row and a progressive frame or a frame in several scans through a buffer of its coefficients (32 MiB at most, held by each decoding pass in turn), and writes Flate CMYK image data as the saved stream is read, including JPEGs moved from inline images to image XObjects. It honours Adobe APP14 and PDF `DCTDecode` `ColorTransform` values, limits an MCU row to 4 MiB and limits total decoded JPEG samples, and on its own a JPEG's reassembled APP2 ICC profile, to `loadDocument`'s `maxDecodedBytes` (16 MiB by default), and refuses JPEG 2000 under this setting. Unsupported JPEG processes throw `UnsupportedFeatureError` with a `jpeg-*` reason. A transcoded file can be larger because Flate preserves decoded samples rather than JPEG's compressed representation; the JPEG syntax follows [ITU-T T.81:1992, Annexes B, F and G](https://www.w3.org/Graphics/JPEG/itu-t81.pdf), and the PDF colour-transform precedence follows [ISO 32000-1:2008, 7.4.8, Table 13](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf).
RGB transparency groups are blended in CMYK after conversion, so transparent and blended regions can differ from the RGB rendering.
`convertToCmyk` refuses a document with reachable `/PieceInfo` because conversion would invalidate its application data; it throws `ValidationError` with reason `application-data`.
Content that a carrier paints is converted in the graphics state it starts in: a form XObject in the state at `Do`, a coloured tiling pattern in the state that the content in whose resources it is defined started in, which for a pattern a page defines is the default state also where a form or glyph without Resources of its own selects it, and also after the conversion gives that form Resources, and a `d0` Type 3 glyph in the state of the text operator that shows it, with its names resolved in the font's Resources or, for a font without them, in the page's ([ISO 32000-1:2008, 8.10.1, 8.7.3.1, 9.6.5 and Table 112](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)). Text in rendering mode 3 shows no Type 3 glyph, a pattern counts as painted only where a path or image mask paints with the colour that selected it, or where something that a `Do` or text operator paints while that colour is in force paints with the colour it starts with: a form as its content does, a Type 3 glyph as its own operators do whatever the text rendering mode, the `Do` of a `d1` glyph as the image mask, image or form its name resolves to does, and other text as its rendering mode fills or strokes when it shows at least one character, and `d1` glyphs and uncoloured patterns are left as they are. A form without Resources of its own looks its names up in the resources of the page on which it is used, whatever content paints it ([ISO 32000-1:2008, 7.8.3](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), so a pattern it finds there starts in the default state, and one that names a resource only the content painting it defines throws `ValidationError` with reason `color-space`; inside a pattern that nothing paints, such a form that no content paints keeps looking its names up in that pattern's resources, and one that content paints keeps the conversion that content gives it. A form that content paints in states or resource dictionaries that convert it differently gets a copy for each, under a new name wherever a form, pattern, appearance or glyph without Resources of its own looks the original name up; a form without Resources of its own that the conversion gives Resources, for overprint states, image XObjects or a renamed `Do`, takes them from one resource dictionary that paints it, so dictionaries that name different objects for the names that it and the tiling patterns without Resources it paints look up get a copy each, and dictionaries that name the same objects, or colour spaces, graphics states, images, fonts other than Type 3 fonts, forms, shadings and patterns of equal content whatever the order of their dictionary keys and whether a value is held directly or in an object of its own, an image also in the colour space it takes in each dictionary and under the same intents at its `Do` operators, and a shading, also one that a shading pattern names, also in the colour space it takes in each dictionary, share one when the colour spaces and states it selects also resolve alike there, DefaultRGB included, and the forms it paints convert alike. A pattern or appearance without Resources of its own whose conversion adds overprint states or image XObjects gets Resources made from the resource dictionary it is painted in before Indexed and spot colour spaces are converted, which are then converted in them as in that dictionary; when it is painted in several dictionaries, they must name equal objects for the names it looks up, as for a form, and the forms and patterns those name must convert as they do in each dictionary. Meanwhile a pattern, appearance or glyph that painted content converts to different content, or whose `Do` operators need different copies of the forms their names resolve to, throws `UnsupportedFeatureError` with reason `shared-carrier` before anything is written, while a name that resolves to a form that keeps its own conversion, or to nothing, needs no copy whichever form that is, and so does a form needed in two conversions by `Do` operators that cannot name a copy, which are those of glyphs and those of an appearance or pattern without Resources of its own that content paints in resource dictionaries that do not name equal objects for the names it looks up, and so does such an appearance or pattern whose conversion adds overprint states or image XObjects; a form that paints itself through `Do` operators, also where a pattern's content reaches one of those forms first, throws `ResourceLimitError`; a converted glyph that text shows that would need an overprint state or an image XObject, which its font cannot name, throws `ValidationError` with reason `overprint-mode-change` or `color-operator`. Patterns and glyphs that nothing paints are converted in the default graphics state with their own Resources or, without them, the resource dictionary that names them, the first one when several do, and such a glyph whose conversion would need an overprint state or an image XObject is left as it is. With the `document` intent, a shading is sampled with the intent in force where `sh` paints it and a shading pattern with its `ExtGState` `RI` or else the intent that the content in whose resources it is defined started with, and a shading painted with two intents throws `ValidationError` with reason `color-space`, while a shading pattern selected only in content that nothing paints takes no intent from it; likewise an image XObject without an `Intent` entry is converted with the intent in force where `Do` paints it in any content that pages and annotation appearances paint, and one whose samples are converted that is painted with two intents throws the same error, while an image mask, a CMYK image or a compressed image that is kept takes no intent. Content is read once for each start state and set of resource values that convert it differently; reading a stream again costs its encoded and decoded length and the bytes of samples its inline images decode, reaching it again costs a step and one for each resource name it reads, resolving such a name again in another resource dictionary costs a step for each colour space it reaches and the bytes of their colorant names and lookup data, and searching there for the free overprint state or image names a step for each pair of state names or each XObject entry it examines, looking up again in another resource dictionary the objects that content without Resources of its own names costs a step for each name it looks up and each tiling pattern without Resources it paints, comparing what those names hold walks each object and direct value once at a step for each value it holds and each byte of its keys, names and strings, taking the colour space of an image or shading again in another resource dictionary costs what resolving it again does, resolving what it paints again, in another resource dictionary or for another page, costs a step for each form, pattern, text or shading operator and the length of each name it looks up, walking a shared `Differences` array again costs its items and the bytes of its names, and writing a further copy of one conversion costs the content it converts and writes, and one conversion that takes more than `loadDocument`'s `maxCarrierScanSteps` such steps throws `ResourceLimitError`.

| Limit                                                                                              |            Value | Configurable by       | Error                |
| -------------------------------------------------------------------------------------------------- | ---------------: | --------------------- | -------------------- |
| Repeated work on content that forms, patterns, appearances and Type 3 glyphs paint, per conversion | 16,777,216 steps | `maxCarrierScanSteps` | `ResourceLimitError` |

Colour conversion follows a shading pattern's own `ExtGState` to the resources of its `Font` and `SMask`. Reachable Type 3 glyphs, spot and Indexed font resources, and image XObjects in the soft mask are handled by the same passes as those reached through an `ExtGState` resource.

`srgbColorSource()` returns a built-in sRGB source for `createColorTransform`, so converting sRGB artwork to CMYK needs no caller-supplied profile, and `srgbProfileBytes()` returns a new copy of the same profile's bytes for `convertToCmyk`'s `sourceRgbProfile` or anything else that takes profile bytes. The profile is the International Color Consortium's `sRGB2014.icc`, an ICC version 2 matrix/TRC display profile of 3,024 bytes, embedded unmodified. It is a real profile rather than an analytic definition because `convertToCmyk` tags kept DCT and JPX images with the bytes of `sourceRgbProfile`, so one profile serves both functions. All four rendering intents share its device-to-PCS transform and differ only in the destination profile's tables, black-point compensation and, for absolute colorimetric, the D50 media white of an ICC version 2 display profile. Over the 6,189-colour sample set of the repository's oracle tests, conversions to three CMYK profiles agree with LittleCMS 2.16 through the same profile within 0.019 ΔE2000 for every intent with and without black-point compensation, and with LittleCMS through two other sRGB profiles within 0.035 ΔE2000; the profile's tone curves stay within 1/65535 of the IEC 61966-2-1 decoding function.

`parseIccProfile` limits input to 24 MiB by default before making its own copy and throws `ResourceLimitError` past it; its `maxIccProfileBytes` option sets another limit of at least 132 bytes. `convertToCmyk`, `writeGtsPdfxOutputIntent` and `checkPdfX4` apply the 24 MiB default to every profile they parse.
Images that `convertToCmyk` converts from FlateDecode or unfiltered data are decoded one row at a time and written as the saved stream is read; `save()` then returns `kind: 'streamed'` with `toStream()` and `measureByteLength()`, while `toBytes()`, `chunks` and each read of `byteLength` generate the output again.
Image conversion holds bounded input rows, one CMYK output row, for a colour-key mask one mask row and, for a soft mask with a `Matte`, one soft-mask row and its alpha values, and throws `ResourceLimitError` when those rows exceed `loadDocument`'s `maxDecodedBytes` option (16 MiB by default); a lone `FlateDecode` is decoded by image row, and a JPEG selected for transcoding is decoded by MCU row. Images under other filter chains are decoded whole within that limit. For unfiltered image XObjects and those with a single FlateDecode filter, sample data longer than the dimensions allow throws `ValidationError` with reason `color-space`. The deflater holds a 1 MiB input block, up to 4 MiB of LZ77 tokens and the encoded bytes of one block; a shared RGB-to-CMYK row cache holds 512 KiB per distinct transform.
A converted JPEG image XObject or inline JPEG selected for transcoding must fit its decoded samples, and on their own the bytes of its APP2 ICC profile, within `maxDecodedBytes`; `measureByteLength()` regenerates the encoded stream to count it without retaining it. Other inline RGB images are decoded whole and limited to `maxDecodedBytes` or 4 MiB, whichever is smaller. An image's embedded ICC profile is limited to 4 MiB.
Colour conversion refuses RGB DCTDecode or JPXDecode images inside luminosity masks with reason `luminosity-compressed-rgb-image`. Inside a luminosity mask whose group it converts to gray, which is a `DeviceRGB` group, or a CalRGB or ICC-based RGB group when `luminosityGroups` is `'gray'`, it also throws `UnsupportedFeatureError` for an RGB image whose soft mask has a `Matte`, which the gray image cannot keep, and for a calibrated gray image or shading unless `iccGray` is `'keep'`, which would become CMYK inside the gray group; a malformed `Matte` or preblended soft mask throws `ValidationError` with reason `color-space`, and a malformed image or shading is rejected as it would be outside a mask before either refusal.
`convertToCmyk` turns RGB shading meshes of Types 4–7 into DeviceCMYK Type 4 triangles, splitting a triangle into four while its colour error exceeds 0.5 ΔE2000, at most six levels deep; shadings with triangles still above that error are listed in `meshes.approximations`, and the converted stream is limited to `maxDecodedBytes` or 4 MiB, whichever is smaller.
When converting a one-colorant DeviceN space's alternate, a Type 3 stitching tint transform throws `UnsupportedFeatureError` with reason `device-n-stitching`. A stitching function takes one tint input, so using it for several DeviceN colorants throws `ValidationError` with reason `color-space`.
Axial and radial RGB shadings use sampled CMYK functions with 2–4096 samples per segment; Type 3 stitching functions retain their boundaries, and each segment is sampled until its midpoint error is at most 0.5 ΔE2000 or the sample cap is reached.

The `outputIntent` identifier names the intended printing condition, independently of the profile bytes. For an identifier in the [ICC CMYK Characterization Data registry](https://registry.color.org/cmyk-registry/), `Info` defaults to the identifier, `OutputCondition` to the registry's designation and medium, and `RegistryName` to `http://www.color.org`; any other identifier needs `info`, or the pass throws `ValidationError` `output-intent-conflict`. The pass also throws it for an `info` that reads back as empty, such as one that holds only a [language escape](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) (ISO 32000-1:2008, 7.9.2.2), unless the identifier reads back as a registered one. An existing output intent whose embedded profile differs or is absent is refused with the same reason unless `existing: 'replace'` is selected, an identical indirect profile object is reused, and with `pdfx` a catalog with `Extensions` is refused with `pdf-extensions`. This follows the output-intent entry types in [ISO 32000-1:2008, 14.11.5, Table 365](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf).

The optional `pdfx.version` accepts only `'PDF/X-4'` and does not change the output. With `pdfx`, the pass writes Info `/GTS_PDFXVersion` and XMP `pdfxid:GTS_PDFXVersion`, preserves an existing XMP `DocumentID`, `VersionID` and `RenditionClass`, writes `VersionID` `1` and `RenditionClass` `default` when the packet has none, and derives `InstanceID` deterministically from the edit. `metadataDate` and `trapped` are required because neither can be inferred from page colours. It lowers a header or catalog version above 1.6 to 1.6, the version ISO 15930-7:2010, Table 1 gives for PDF/X-4, and the next `save()` reports `version-lowered` in its warnings. On a page with neither TrimBox nor ArtBox, the default adds a TrimBox equal to the CropBox, which itself defaults to the MediaBox, reduced to the MediaBox and to an explicit BleedBox, and reports its page index; an existing ArtBox is kept. Pages whose content invokes transparency gain an isolated DeviceCMYK page group when they have no group already. An annotation's normal appearance stream is read as a form XObject whatever its `Subtype`, unless that marks it as an image, because [ISO 32000-1:2008, 12.5.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) makes every appearance stream a form XObject, and one whose content cannot be decoded is refused with `ValidationError` `unreadable-resource`, as a form is. A Type 3 glyph procedure is read for transparency with the Resources of each font that shows it. A selected font, or its CharProcs, glyph procedure or Resources, that the loader refuses to read, such as a reference to another generation without `generationMismatch: 'null'`, is refused, as a form, pattern or graphics state is, and a page whose glyph reads take more than `maxDecodedBytes` steps throws `ResourceLimitError`. Each of these counts one step: an entry of a CharProcs dictionary each time it is walked, which is once unless a glyph selects another font that shares it before the walk ends; a name that the glyph procedure of an entry selects and that is looked up again, when that glyph was read before; a later font that reads a walked CharProcs dictionary with other Resources, and each resource name that font looks up again, up to the first that uses transparency; and a byte of a glyph procedure read again before its first read ends. Page boxes and transparency group entries follow [ISO 32000-1:2008, Table 30 and 14.11.2 for page boxes, and 11.4.7 and 11.6.6, Table 147, for the page group](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf). These entries declare PDF/X-4 in the file; the pass does not verify the rules `checkPdfX4` reports as `not-checked`. Placing optional content requires PDF 1.5, or PDF 1.6 when it writes visibility expressions or locked groups.

```ts
import type { ConversionReport, PdfDate, PdfX4Report, SavedPdf } from '@pdfwright/core';

import { checkPdfX4, convertToCmyk, loadDocument } from '@pdfwright/core';

export interface PrintConversionInput {
  readonly input: Uint8Array;
  readonly sourceRgbProfile: Uint8Array;
  readonly outputProfile: Uint8Array;
  readonly outputConditionIdentifier: string;
  readonly metadataDate: PdfDate;
  readonly documentId: string;
}

export interface PrintConversionResult {
  readonly conversion: ConversionReport;
  readonly structure: PdfX4Report;
  readonly saved: SavedPdf;
}

export const preparePrintPdf = ({
  input,
  sourceRgbProfile,
  outputProfile,
  outputConditionIdentifier,
  metadataDate,
  documentId,
}: PrintConversionInput): PrintConversionResult => {
  const document = loadDocument(input);
  const conversion = convertToCmyk(document, {
    sourceRgbProfile,
    outputProfile,
    outputIntent: { outputConditionIdentifier },
    compressedRgbImages: 'transcode',
    pdfx: { trapped: 'False', metadataDate, documentId },
  });
  const structure = checkPdfX4(document);
  return { conversion, structure, saved: document.save() };
};
```

Nothing checks that `outputProfile` characterizes the condition `outputConditionIdentifier` names, so pass that condition's ICC profile.

`checkPdfX4` takes a document from `loadDocument` and reports `passed`, `violation` or `not-checked` for each rule, with its source and authority. On readable objects it checks for a GTS_PDFX output intent and its required entries, an embedded parsable Gray, RGB or CMYK output profile with a BToA transform, `pdfxid:GTS_PDFXVersion` `PDF/X-4`, Info Trapped `True` or `False`, matching XMP `pdf:Trapped` as a separate house-policy rule, one print-area box per page within its MediaBox, BleedBox and CropBox, and the absence of JavaScript actions, XFA and form fields, LZW filters in reachable streams and inline images, embedded files and file attachments, reference XObjects, alternate images and OPI entries. It reports the presence of `xmpMM:DocumentID`, `VersionID` and `RenditionClass` but does not check their PDF/X-4 requirement. `loadDocument` refuses encrypted input before the checker runs. Each rule reports the sources it follows; for PDF structure they are [ISO 32000-1:2008, 14.11.5, Table 365 (output intents), 14.11.2 (page boundaries) and Table 317 (Trapped)](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf).

The checker reports `not-checked` for the PDF/X-4 version limit, PDF 1.7-only keys, ICC version limit, XMP media-management identification, annotation placement, transfer functions, font embedding, spot alternates, PostScript XObjects, `BX`/`EX`, rendering intents, architectural limits, transparency details and optional-content configurations. ISO 15930-7:2010, clause 6 sets these requirements, and the checker does not implement them. `X4-OI-ENTRIES` and `X4-OI-PROFILE` also report `not-checked` when no GTS_PDFX output intent is present, `X4-OI-PROFILE` when the profile exceeds the 24 MiB parsing limit, is not output class, or lacks AToB1 for an unregistered condition, `X4-FORMS` when `Fields` is not a readable array, `X4-JS` when non-JavaScript additional actions are present, and `X4-JS`, `X4-LZW`, `X4-EMBEDDED` and `X4-EXTERNAL` when any reachable object cannot be read. A `no-violation-found-by-these-rules` summary means only that the implemented checks found no violation. Nothing here certifies PDF/X-4.

The checker labels ["PDF/X in a Nutshell" (PDF Association, 2017)](https://pdfa.org/wp-content/uploads/2017/05/PDFX-in-a-Nutshell.pdf) as an industry explainer and [CGATS, "Application Notes for PDF/X Standards," Version 4 (2006)](https://printtechnologies.org/standards/files/pdf-x-application-notes_v4-sep06.pdf) as predecessor guidance for PDF/X-1a, PDF/X-2 and PDF/X-3. Those sources are the basis of the checks that do not cite ISO 15930-7; they do not replace it.

## Fixture PDFs for tests

`@pdfwright/core/testing` exports `buildPdf`, which writes a small PDF for a test from a list of sections and computes every offset, `Size`, `First` and `Length` it writes. The first section is the original file and each later one an incremental update. A section has a classic cross-reference table, a cross-reference stream or, in an update, a hybrid of the two, and can hold free entries and object streams, unfiltered or compressed with Flate; a cross-reference stream is unfiltered, compressed with Flate, or compressed with Flate after the PNG Up predictor. Object bodies, trailer entries and dictionary additions are written as given, so a test can write malformed objects, duplicate objects or contradictory entries, and the returned `text` and `offsets` let it damage the file further, for example by moving `startxref` or cutting the file short. `latin1Bytes`, `latin1Text` and `streamBody` put binary data such as a compressed stream into an object body. From well-formed object bodies the cross-reference data it writes follows ISO 32000-1, and a shape the standard does not allow, such as a hybrid original section, is written only when `nonConforming` in the options names it. Input it does not write, such as an object number no cross-reference entry can hold or an original classic table of more than 65,536 rows, throws `BuildPdfError`, a subclass of `InvalidArgumentError` whose `buildReason` names the refusal; the limits are checked before anything is written.

```ts
import type { StructureStatus } from '@pdfwright/core';

import { loadDocument } from '@pdfwright/core';
import { buildPdf, latin1Bytes } from '@pdfwright/core/testing';

export const loadIntactAndDamaged = (): ReadonlyArray<StructureStatus> => {
  const pdf = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);
  // startxref now points past the end of the file, so loading has to rebuild the cross-reference data.
  const damaged = latin1Bytes(pdf.text.replace(/startxref\n\d+/u, 'startxref\n999999'));
  return [loadDocument(pdf.bytes).structure.status, loadDocument(damaged).structure.status];
};
```

The subpath is for tests. The files it writes follow what pdfwright's own tests need rather than what a production writer emits, and its API may change in any minor release. Importing `@pdfwright/core` does not load it, and importing it loads only the builder, Flate compression and the error classes, which are the same classes the main entry exports.

## Other exports

- `createColorTransform` and `parseIccProfile` evaluate and inspect ICC colour profiles, and `srgbColorSource` and `srgbProfileBytes` supply the bundled sRGB profile.
- `writeGtsPdfxOutputIntent`, `writePdfX4Metadata`, `preparePdfX4Pages`, `registeredPrintingConditions` and `pdfX4Rules` expose the individual PDF/X-4 preparation and checking steps.
- `PdfDocument` also exposes image placement, transparency groups and page-piece data for new documents.
- `createPdfFunction` evaluates supported PDF function objects, reading every entry and array element that is an indirect reference through its resolver, and the function it returns exposes its `domain`. `createPdfFunctionReader` builds several functions through one resolver. Either builds each indirect function object once however many stitching functions refer to it, reads a stitching function whose `Bounds` are not in increasing order inside its `Domain` (7.10.4, which also allows the last bound at the end of the `Domain`) as written, the first subfunction whose bound is past the input applying, as Poppler does, and throws `ResourceLimitError` when functions nest deeper than 16, refer to themselves, or need more than 65,536 function objects for one reader. A type 4 (PostScript calculator) function whose PostScript code cannot be read or run throws `ParseError` whose `reason` names the error kind of [ISO 32000-1:2008, 7.10.5.2](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) and the PostScript Language Reference: `'calculator-syntax'` for code outside the type 4 language, such as an unknown operator or braces that do not delimit the expressions of `if` and `ifelse`, which Ghostscript and Poppler refuse too and with which `convertToCmyk` throws it for a tint transform or shading function, `'calculator-stack-underflow'` for an operator without enough operands, `'calculator-type'` for an operand or output of the wrong type, `'calculator-range'` for an operand outside the operator's range, such as `-1 sqrt`, `'calculator-undefined-result'` for a result that is not a finite number, such as `1 0 div`, and `'calculator-dimension'` for a number of outputs that differs from `Range`, the error ISO 32000-1:2008, 7.10.5.1 defines. The calculator throws `ResourceLimitError` with reason `calculator-tokens` past 10,000 tokens, `calculator-procedure-depth` past 16 levels of braces including the outer braces, and `calculator-stack-values` past 100 stack values.
- `createDeflateStream`, `deflateRaw`, `deflateZlib`, `inflateChunks`, `inflateRaw`, `inflateZlib`, `md5` and `adler32` expose compression and digest helpers.
- `decodeJpeg`, `decodePng` and `pngToRgba8` decode JPEG and PNG files with their ICC profiles, Exif orientation and PNG colour chunks; the [`@pdfwright/core` README](packages/core/README.md#decoding-images) documents their output, errors and limits.
- `readContentOperations` reads the operations of decoded content with their parsed operands; the [`@pdfwright/core` README](packages/core/README.md#reading-content) documents what it yields, its limits and what it throws.
- The `pdfArray`, `pdfDictionary`, `pdfInteger`, `pdfLiteralString`, `pdfName`, `pdfNameFromBytes`, `pdfReal`, `pdfReference` and `pdfString` constructors work with `PdfDictionaryEntries` and `serializeObject`.
- The length helpers `add`, `compare`, `equals`, `formatLength`, `inch`, `mm`, `multiply`, `negate`, `pt` and `subtract` use the `Length` type.
- `parsePdfDate`, `pdfDate`, `pdfDateFromDate` and `pdfDateString` handle PDF date values; `CORE_BOX_TOLERANCE` is the glyph-cover tolerance in ems.

## Development

See the contributor guide's [Setup](AGENTS.md#setup) and [The gate](AGENTS.md#the-gate) sections for development instructions.

## License

Licensed under either of the [Apache License, Version 2.0](LICENSE-APACHE) or the [MIT license](LICENSE-MIT), at your option.
