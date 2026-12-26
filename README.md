# pdfwright

pdfwright is a TypeScript PDF library for print production. It creates, edits and inspects PDFs with web-standard APIs only, so the same ESM build runs on Node, Deno, Bun, Cloudflare Workers and browsers. On Cloudflare Workers it needs a compatibility date of 2025-05-05 or later, since it relies on globals available from that date, `WeakRef` among them.

```sh
pnpm add @pdfwright/core
```

## Packages

| Package                                          | Role                                                         |
| ------------------------------------------------ | ------------------------------------------------------------ |
| [`@pdfwright/core`](packages/core)               | The core package                                             |
| [`@pdfwright/illustrator`](packages/illustrator) | Write Illustrator-layered PDFs from print-production artwork |

Type-checking against either package’s declarations requires TypeScript 5.7 or newer.

Adobe and Illustrator are either registered trademarks or trademarks of Adobe in the United States and/or other countries. pdfwright is not affiliated with, endorsed by or sponsored by Adobe.

## Writing a print page

This example writes a 100 × 60 mm page with bleed and trim boxes, a White spot fill, and a hairline Cut path. `save()` returns ordered byte chunks; call `toBytes()` when one buffer is needed.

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

When drawing text, `show` places uncomposed marks over their base by default. Pass `{ marks: 'leave' }` to draw them after the base at their nominal advances and preserve exact extraction for those marks. See [Writing documents](docs/writing.md) for extraction, packing objects into streams and reusing image data across saves.

## Writing vertical text

`embedFont` with `writingMode: 'vertical'` returns a handle whose text a reader sets top to bottom, and `show` draws each character's vertical form from the font's `vert` feature, such as the vertical form of 。. The font needs vertical metrics, as Japanese fonts such as Noto Sans CJK and IPAGothic have; read a font collection with `parseOpenTypeFont(bytes, { face })`. `show` refuses a character the font gives no vertical form, and [vertical writing](docs/writing.md#vertical-writing) covers what to draw then and how to set Latin sideways.

```ts
import type { SavedPdf } from '@pdfwright/core';

import { createDocument, embedFont, mm, parseOpenTypeFont, rect } from '@pdfwright/core';

export const writeVerticalLine = (fontBytes: Uint8Array, line: string): SavedPdf => {
  const document = createDocument();
  const font = embedFont(document, parseOpenTypeFont(fontBytes), { writingMode: 'vertical', language: 'JAN' });
  document.addPage({ mediaBox: rect(mm(0), mm(0), mm(100), mm(148)) }).draw(content => {
    content.text(text => {
      text.font(font, 14);
      text.matrix(1, 0, 0, 1, mm(90), mm(138));
      text.show(line);
    });
  });
  return document.save();
};
```

## Colorant names and overprint

A colorant name can be supplied as raw PDF name bytes, so its original byte spelling survives the save, and `readColorantName` reads such bytes as UTF-8 or, failing that, as Shift_JIS, the encoding Japanese Illustrator writes spot names in, giving `{ text: 'あ', encoding: 'shift_jis' }` for `82 A0`. `/All` and `/None` require matching `allow` values. Painting zero DeviceCMYK under fill overprint mode 1 raises `ValidationError` with reason `invisible-overprint` unless the caller acknowledges it. A stencil `image` paints with the current fill colour, so it is checked as a fill and takes `{ acknowledgeInvisibleOverprint: true }` on its own call; an image with its own colour space is not checked.

```ts
import type { SavedPdf } from '@pdfwright/core';
import type { ColorantNameText, PageColorants } from '@pdfwright/core/inspect';

import { ValidationError, cmyk, createDocument, loadDocument, pt, rect } from '@pdfwright/core';
import { listColorants, readColorantName } from '@pdfwright/core/inspect';

export interface ColorantExample {
  readonly saved: SavedPdf;
  readonly colorants: PageColorants['colorants'];
  readonly whiteOverprintReason: string | undefined;
  readonly rawNameText: ColorantNameText | undefined;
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
  return { saved, colorants, whiteOverprintReason, rawNameText: readColorantName(rawName) };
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

`loadDocument` reads a file without copying it and parses objects when they are used. Edits change only the objects they touch: this example sets a trim box and adds a Varnish plate to the first page, and `save()` appends the changes to an intact file as an incremental update.

```ts
import type { SavedPdf } from '@pdfwright/core';
import type { PdfDifference } from '@pdfwright/core/inspect';

import { cmyk, loadDocument, mm, rect } from '@pdfwright/core';
import { compareDocuments } from '@pdfwright/core/inspect';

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

`document.read(reference)` borrows a loaded object and its stored stream bytes for inspection.
Changing a cached value can make later reads and inspections silently wrong, even when a full save still copies the object's untouched source bytes.
The read-only types allow some values taken from a borrowed object to be assigned to mutable types, so use `document.get(reference)` or `ownedCopy(value)` for a copy you can change. `document.set` and `document.object` take a borrowed value as it is, since they copy what they are given.

[Editing an existing file](docs/editing.md) covers save modes, buffer ownership, object streams, comparison, memory use and reading objects and streams.

## Placing chosen layers

`placePage` places a page of a loaded file as a form to draw in another document. Given an object `{ on }` of group references as its `optionalContent`, it draws only those groups, exactly as `renderPage` draws the page with that selection, and writes artwork with no layers of its own. This example places the layers named White as a plate of their own, leaving out content outside any layer with `unlayered: 'drop'`.

```ts
import type { PdfDocument, PdfForm } from '@pdfwright/core';

import { loadDocument, placePage } from '@pdfwright/core';
import { listOptionalContent } from '@pdfwright/core/inspect';

// Places the first page of `input` into `target` with only the layers named `name` drawn, as artwork with no layers of its own, leaving out the content outside any layer.
export const placeLayer = (target: PdfDocument, input: Uint8Array, name: string): PdfForm => {
  const source = loadDocument(input);
  const on = listOptionalContent(source, { pages: [] })
    .groups.filter(group => group.name?.text === name)
    .map(group => group.reference);
  return placePage(target, source, 0, { optionalContent: { on }, unlayered: 'drop' });
};
```

[Placing a PDF page](packages/core/README.md#placing-a-pdf-page) gives what the filter keeps and removes, including hidden text, which stays as invisible text that extraction finds, and how the copy caps count a page whose hidden layers are large.

## Inspecting a file

These functions read a loaded document without changing it. Damaged content never makes them throw: what cannot be read becomes a warning or a problem. A warning of `listColorants`, `walkPaints` or `extractText` built from a `ParseError` or `UnsupportedFeatureError` carries that error's `reason`, so a caller can act on why something could not be read without matching its `detail` ([Inspecting a file](docs/inspecting.md#errors) names the exceptions).

- `listFonts` lists each font dictionary the pages reach, with its embedding, subset tag and encoding.
- `listColorants` lists each page's colorants as painted, selected or only declared.
- `listOptionalContent` lists the optional content groups, with each group's default state and lock, the pages that name and paint each group, and the tree in which the default configuration presents them.
- `walkPaints` calls back with each painting operation of a page and what it marks.
- `walkGeometry` calls back with the same paints, the path, line style and clip each paints with, the image each image paint draws and the transparency groups each is drawn in, and each clipping path.
- `extractText` returns the glyphs a page shows with their text, position and visibility.
- `matchText` compares the text a page shows with an intended text.

`listColorants`, `walkPaints` and `extractText` read optional content under the document's default configuration, as a printing application does; `optionalContent: 'print'` also applies each listed group's own PrintState, as `renderPage` does in that mode and [Rendering pages](docs/rendering.md#what-is-ignored) describes, `optionalContent: 'ignore'` reads everything as visible, and an `OptionalContentSelection`, `{ on: [...] }`, turns on the groups whose references it holds and turns off every other, which is not what `ignore` reads, since a membership dictionary can hide content when every group is on.

[Inspecting a file](docs/inspecting.md) gives their limits and rules, and [Walking paints](docs/paints.md) covers `walkPaints` and `walkGeometry`.

### Paints

This example accepts a page only when the walk reads every paint, those of printable annotations included, as leaving no mark or depositing white, and reads the whole page as regular content.

```ts
import type { PagePaint, PaintColor } from '@pdfwright/core/inspect';

import { loadDocument } from '@pdfwright/core';
import { walkPaints } from '@pdfwright/core/inspect';

const isWhite = ({ space, components, alternate }: PaintColor): boolean => {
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

const leavesNoInk = (paint: PagePaint): boolean => paint.mark === 'none' || (paint.mark === 'color' && isWhite(paint.color));

export const paintsOnlyWhite = (input: Uint8Array, pageIndex: number): boolean => {
  const walk = walkPaints(loadDocument(input), pageIndex, paint => (leavesNoInk(paint) ? undefined : 'stop'), { annotations: 'printable' });
  return walk.complete && !walk.stopped;
};
```

It is not a proof: a caller who needs certainty for arbitrary files should render the page. [What the example reads as white](docs/paints.md#what-the-example-reads-as-white) explains the check and its limits.

### Paint geometry

`walkGeometry(document, pageIndex, visit, options)` walks the same paints as `walkPaints` and gives each fill and stroke its path in the page's default user space, and each stroke its line width, caps, joins and dashes. This example collects the paths of the strokes in a spot colour named `CutContour`, the lines a cutting plotter follows.

```ts
import type { PaintPath } from '@pdfwright/core/inspect';

import { loadDocument } from '@pdfwright/core';
import { walkGeometry } from '@pdfwright/core/inspect';

export interface CutLines {
  readonly paths: ReadonlyArray<PaintPath>;
  readonly complete: boolean;
}

export const cutLines = (input: Uint8Array, pageIndex: number): CutLines => {
  const paths: Array<PaintPath> = [];
  const walk = walkGeometry(loadDocument(input), pageIndex, paint => {
    // Clip nodes come as events of their own, beside the paints.
    if (paint.operation === 'clip') {
      return undefined;
    }
    const space = paint.mark === 'none' ? undefined : paint.color?.space;
    if (paint.operation === 'stroke' && paint.path !== undefined && space?.family === 'Separation' && space.colorant === 'CutContour') {
      paths.push(paint.path);
    }
    return undefined;
  });
  return { paths, complete: walk.complete };
};
```

[Walking geometry](docs/paints.md#walking-geometry) describes the path format and the limits of the walk.

### Optional content groups

`listOptionalContent(document)` returns the groups `OCProperties` lists, with each group's reference, name, default state, lock and intents and the pages that name and paint it, and the default configuration's `Order` tree; `pages: []` reads the catalog alone. This example prints a layers panel from it, each group under the group or label the tree nests it under.

```ts
import type { PdfReference } from '@pdfwright/core';
import type { OptionalContentOrderNode } from '@pdfwright/core/inspect';

import { loadDocument } from '@pdfwright/core';
import { listOptionalContent } from '@pdfwright/core/inspect';

const key = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)}`;

export const layersPanel = (input: Uint8Array): ReadonlyArray<string> => {
  const { groups, order } = listOptionalContent(loadDocument(input), { pages: [] });
  const byReference = new Map(groups.map(group => [key(group.reference), group]));
  const lines: Array<string> = [];
  // A list the file reaches from several places is one shared array, shown once here, so that a hostile file cannot make the panel exponential in its size.
  const shown = new Set<ReadonlyArray<OptionalContentOrderNode>>();
  const add = (nodes: ReadonlyArray<OptionalContentOrderNode>, indent: string): void => {
    if (shown.has(nodes)) {
      return;
    }
    shown.add(nodes);
    for (const node of nodes) {
      if (node.kind === 'group') {
        const group = byReference.get(key(node.reference));
        lines.push(`${indent}${group?.defaultState === 'off' ? '[ ]' : '[x]'} ${group?.name?.text ?? ''}${group?.locked === true ? ' (locked)' : ''}`);
      } else if (node.label !== undefined && !shown.has(node.children)) {
        lines.push(`${indent}${node.label.text}`);
      }
      add(node.children, `${indent}  `);
    }
  };
  // Without an Order a viewer chooses how to present the groups; this panel lists them as OCGs does.
  add(order ?? groups.map(({ reference }) => ({ kind: 'group', reference, children: [] })), '');
  return lines;
};
```

[Optional content groups](docs/inspecting.md#optional-content-groups) gives what each field reads and how the tree is read.

### Checking the text of a proof

`matchText(page, intended)` compares the text a page shows with an intended text, such as a printed name, code point for code point. A caller checking a print proof extracts with `annotations: 'printable'` and treats any status but `match` as a rejection. This example accepts the first page of a proof only when it matches the name and every font it shows is embedded or draws vector Type 3 glyphs.

```ts
import type { TextMatch } from '@pdfwright/core/inspect';

import { loadDocument } from '@pdfwright/core';
import { extractText, listFonts, matchText } from '@pdfwright/core/inspect';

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

[Checking the text of a proof](docs/inspecting.md#checking-the-text-of-a-proof) lists the statuses and what a `match` does not prove.

## Rendering a page

`@pdfwright/core/render` exports `renderPage`, which draws a page of a loaded document to 8-bit sRGB pixels with straight alpha, and `encodePng`, which encodes those pixels as a PNG. Paths, text and clips are drawn with anti-aliasing, images from their samples with their masks, shadings of all seven types point by point, tiling patterns from their cells, and transparency groups, soft masks and blend modes are composited; knockout groups are approximated, and so is a shading or tiling pattern where a path is filled and stroked with it as one object, where it fills a stencil mask, or where it paints a Type 3 glyph's paths united under a soft mask, an image that cannot be decoded is drawn as a grey placeholder, and each approximation is reported in `warnings`. [Images](docs/rendering.md#images) lists when the placeholder is drawn. It also exports `resampleRows`, which reduces rows of image samples with the same box filter, as [Resampling rows](docs/rendering.md#resampling-rows) describes, and `subsampleRows`, which reduces them by nearest selection for indices and masks that cannot be averaged, as [Subsampling rows](docs/rendering.md#subsampling-rows) describes. This example renders a page at 144 pixels per inch.

```ts
import type { RenderWarning } from '@pdfwright/core/render';

import { loadDocument } from '@pdfwright/core';
import { encodePng, renderPage } from '@pdfwright/core/render';

export interface PagePreview {
  readonly png: Uint8Array;
  readonly warnings: ReadonlyArray<RenderWarning>;
}

export const previewPage = (input: Uint8Array, pageIndex: number): PagePreview => {
  const page = renderPage(loadDocument(input), pageIndex, { size: { kind: 'resolution', pixelsPerInch: 144 } });
  return { png: encodePng(page), warnings: page.warnings };
};
```

[Rendering pages](docs/rendering.md) lists what is drawn and what is approximated, the options and their defaults, the limits, charges and memory of a call, every warning, and the render revision.

### Rendering in little memory

This example lowers the `loadDocument` and `renderPage` limits. It produces the same pixels and warnings as the defaults on every corpus page that renders under both sets. Some pages hit the lower limits, and others can still use hundreds of MiB. [Rendering in little memory](docs/rendering.md#rendering-in-little-memory) gives the measurements, what they leave out, and what the set refuses.

```ts
import type { LoadOptions } from '@pdfwright/core';
import type { RenderedPage, RenderPageOptions } from '@pdfwright/core/render';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';

export const smallMemoryLoadOptions: LoadOptions = {
  maxDecodedBytes: 2_097_152,
  parsedObjectCacheBytes: 1_048_576,
  maxNesting: 8,
  maxObjectValues: 16_384,
  maxObjectStreamMembers: 10_000,
  maxProcessedBytes: 67_108_864,
};

export const smallMemoryRenderOptions: RenderPageOptions = {
  maxPixels: 1_048_576,
  maxRenderBytes: 16_777_216,
  keptStateScaleBytes: 4_194_304,
  maxFontBytes: 4_194_304,
  maxCoefficientBytes: 4_194_304,
  maxOperations: 65_536,
  maxContentBytes: 2_097_152,
  maxGlyphs: 32_768,
  maxProcessedBytes: 67_108_864,
};

export const renderInLittleMemory = (input: Uint8Array, pageIndex: number): RenderedPage =>
  renderPage(loadDocument(input, smallMemoryLoadOptions), pageIndex, smallMemoryRenderOptions);
```

### Reading from a random-access source

A file too large to hold in memory can be given to `loadDocument` as a `RandomAccessSource`: its `byteLength` and a synchronous `read(offset, target)` that fills `target` with the file's bytes from `offset` and returns `target.length`, such as Node's `readSync` on an open file descriptor or a `FileSystemSyncAccessHandle` in a worker. The document reads the file in pages of `sourcePageBytes` (1 MiB by default), keeps at most `sourceCacheBytes` of them (16 MiB by default), and reads the data of a stream only when it is used, a page at a time for most images and for the data a filter other than DCTDecode decodes. Every read of a range must return the same bytes while the document is in use. Such a document saves as a result that reads the bytes it keeps from the file again at every read, so the file must stay readable while the result is read. Its pages can be copied and placed: with the default `streamData: 'view'` the target reads their stream data from the file whenever it reads it, so the file must stay readable while the target or its saves are read, and `streamData: 'copy'` reads it into the target during the call. [Memory](docs/rendering.md#memory) lists what rendering from one still holds, and [Processed bytes](packages/core/README.md#processed-bytes) how it is charged.

```ts
import type { RandomAccessSource } from '@pdfwright/core';
import type { RenderedPage } from '@pdfwright/core/render';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';

// A positional read that fills `target` from `offset` and returns the number of bytes it read, such as `(target, offset) => readSync(descriptor, target, 0, target.length, offset)` on Node.
export type ReadAt = (target: Uint8Array, offset: number) => number;

export const renderFromFile = (byteLength: number, readAt: ReadAt, pageIndex: number): RenderedPage => {
  const source: RandomAccessSource = { byteLength, read: (offset, target) => readAt(target, offset) };
  const document = loadDocument(source, { sourceCacheBytes: 8_388_608 });
  return renderPage(document, pageIndex, { size: { kind: 'resolution', pixelsPerInch: 72 } });
};
```

### Serving a remote source

A source's `read` is synchronous, so a file whose bytes arrive asynchronously, such as one fetched over the network, is served by miss and retry, as the next example does. Its `read` copies from a cache of chunks fetched earlier and throws for a chunk not yet fetched, which ends the call with `ResourceLimitError` reason `source-read-failed` whose `cause` is that throw. The example then fetches the chunks and makes the same call again, which returns what it would have returned had nothing been missing, as [When a call is refused part way](packages/core/README.md#when-a-call-is-refused-part-way) describes. Each attempt runs the call again from its start and is charged afresh against the document's limits, while what a refused attempt charged to a [budget](packages/core/README.md#one-budget-across-several-calls) stays charged to it. Larger chunks take fewer attempts, and `headerValidation: 'on-read'` cuts what a load reads.

The cache holds every chunk one call reads until the call returns, since each attempt reads them again and a cache that dropped one could fetch without end. The library does not count that memory, so the example refuses a call that reads more chunks than its cache holds. `maxSourceReadBytes` cannot set that bound: it counts each read by its length, while a read of a few bytes of stream data holds a whole chunk, and an attempt does not read again what a refused attempt left in the document's caches. A call whose chunks do not fit goes to a blocking bridge or to staging, as [A random-access source](docs/editing.md#a-random-access-source) describes. A Workers isolate has no blocking bridge, and its only synchronous file system, the `/tmp` of `node:fs`, is held in memory for one request, so staging there holds the whole file in memory, as passing `loadDocument` the bytes does: there such a call cannot be served in bounded memory.

```ts
import type { LoadOptions, RandomAccessSource } from '@pdfwright/core';
import type { RenderedPage } from '@pdfwright/core/render';

import { loadDocument, ResourceLimitError } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';

// Fetches `length` bytes of the remote file from `offset`, such as with `fetch` and a `Range` header (RFC 9110, 14.2).
export type FetchRange = (offset: number, length: number) => Promise<Uint8Array>;

// What the source's read throws for the chunks of its range that have not been fetched.
export class MissingChunksError extends Error {
  readonly indexes: ReadonlyArray<number>;

  constructor(indexes: ReadonlyArray<number>) {
    super(`chunks ${indexes.join(', ')} have not been fetched`);
    this.indexes = indexes;
  }
}

// What a call that reads more chunks than the cache holds is refused with, since no chunk it has read is dropped before it returns.
export class CacheFullError extends Error {
  readonly cacheChunks: number;

  constructor(cacheChunks: number, cause: unknown) {
    super(`the call reads more than ${String(cacheChunks)} chunks`, { cause });
    this.cacheChunks = cacheChunks;
  }
}

export const renderRemotePage = async (
  byteLength: number,
  fetchRange: FetchRange,
  pageIndex: number,
  chunkBytes: number,
  cacheChunks: number,
): Promise<RenderedPage> => {
  const chunks = new Map<number, Uint8Array>();
  // The chunks the running call has read, which stay in the cache until it returns.
  const used = new Set<number>();
  const source: RandomAccessSource = {
    byteLength,
    read: (offset, target) => {
      const end = offset + target.length;
      const missing: Array<number> = [];
      for (let index = Math.floor(offset / chunkBytes); index * chunkBytes < end; index += 1) {
        used.add(index);
        const chunk = chunks.get(index);
        if (chunk === undefined) {
          missing.push(index);
          continue;
        }
        const base = index * chunkBytes;
        const start = Math.max(offset, base);
        target.set(chunk.subarray(start - base, Math.min(end, base + chunkBytes) - base), start - offset);
      }
      if (missing.length > 0) {
        throw new MissingChunksError(missing);
      }
      return target.length;
    },
  };
  // Makes the call again after each attempt refused for missing chunks, once they are fetched, dropping only chunks that the call has not read.
  const serve = async <T>(call: () => T): Promise<T> => {
    used.clear();
    for (;;) {
      try {
        return call();
      } catch (error: unknown) {
        if (!(error instanceof ResourceLimitError && error.reason === 'source-read-failed' && error.cause instanceof MissingChunksError)) {
          throw error;
        }
        for (const index of error.cause.indexes) {
          if (chunks.size >= cacheChunks) {
            const unused = [...chunks.keys()].find(kept => !used.has(kept));
            if (unused === undefined) {
              throw new CacheFullError(cacheChunks, error);
            }
            chunks.delete(unused);
          }
          const length = Math.min(chunkBytes, byteLength - index * chunkBytes);
          // A server that ignores `Range` answers with the whole file (RFC 9110, 14.2), which would fill the chunk with the wrong bytes.
          const chunk = await fetchRange(index * chunkBytes, length);
          if (chunk.length !== length) {
            throw new RangeError(`chunk ${String(index)} holds ${String(chunk.length)} bytes, not ${String(length)}`, { cause: error });
          }
          chunks.set(index, chunk);
        }
      }
    }
  };
  const options = { sourcePageBytes: chunkBytes, headerValidation: 'on-read' } as const satisfies LoadOptions;
  const document = await serve(() => loadDocument(source, options));
  return serve(() => renderPage(document, pageIndex, { size: { kind: 'resolution', pixelsPerInch: 72 } }));
};
```

## Setting metadata

`readMetadata` reports the document information dictionary and the catalog's XMP packet side by side, and `setMetadata` writes both from one input, so that they agree. The next example reads Info and XMP, updates both from one input, and checks that two saves of the same edited document produce identical bytes.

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

See [Metadata](docs/metadata.md) for the read scopes, the edit rules and signed documents.

## Colour conversion and PDF/X-4 checks

`convertToCmyk` converts RGB and calibrated colours with a caller-supplied RGB source profile and output-class CMYK profile, and with `pdfx` it also declares PDF/X-4 in the file. `checkPdfX4` then reports `passed`, `violation` or `not-checked` for each rule; nothing here certifies PDF/X-4.

```ts
import type { PdfDate, SavedPdf } from '@pdfwright/core';
import type { ConversionReport, PdfX4Report } from '@pdfwright/core/print';

import { loadDocument } from '@pdfwright/core';
import { checkPdfX4, convertToCmyk } from '@pdfwright/core/print';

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

Nothing checks that `outputProfile` characterizes the condition `outputConditionIdentifier` names, so pass that condition's ICC profile. See [Colour conversion and PDF/X-4](docs/colour-and-pdfx.md) for what is converted, the limits and the rules checked.

## Fixture PDFs for tests

`@pdfwright/core/testing` exports `buildPdf`, which writes a small PDF for a test from a list of sections and computes every offset, `Size`, `First` and `Length` it writes.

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

The subpath is for tests, and its API may change in any minor release. See [Fixture PDFs for tests](docs/fixtures.md).

## Documentation

| Page                                                       | Covers                                                                                   |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [Writing documents](docs/writing.md)                       | Object streams in a created document, reusing image data and vertical writing            |
| [Editing an existing file](docs/editing.md)                | Loading, saving, ownership, comparison, memory and object reads                          |
| [Inspecting a file](docs/inspecting.md)                    | Inspection limits, fonts, spot colorants, text and proof checks                          |
| [Walking paints](docs/paints.md)                           | `walkPaints` and `walkGeometry`, form reuse, costs and regular content                   |
| [Rendering pages](docs/rendering.md)                       | `renderPage` and `encodePng`, approximations, limits, warnings and revisions             |
| [Charge revisions](docs/charge-revisions.md)               | The calls whose processed bytes `CHARGE_REVISION` covers                                 |
| [Metadata](docs/metadata.md)                               | Reading and writing Info and XMP                                                         |
| [Colour conversion and PDF/X-4](docs/colour-and-pdfx.md)   | `convertToCmyk`, the bundled sRGB profile, output intents and `checkPdfX4`               |
| [Fixture PDFs for tests](docs/fixtures.md)                 | `buildPdf` from `@pdfwright/core/testing`                                                |
| [Other exports](docs/other-exports.md)                     | ICC, PDF functions, compression, decoders, content reading, objects and dates            |
| [`@pdfwright/core`](packages/core/README.md)               | Images, page placement, saving, decoding, fonts, budgets and error reasons               |
| [`@pdfwright/illustrator`](packages/illustrator/README.md) | Illustrator-layered output, converting PDF page artwork and reading the native data back |

## Bundled data

`@pdfwright/core` bundles the Adobe Glyph List, so that glyph names of simple fonts, Symbol and ZapfDingbats included, map to Unicode; the widths and FontBBox of Adobe's Core 14 font metrics, so that standard 14 fonts without a Widths array are positioned; Unicode 18.0.0's Equivalent_Unified_Ideograph, Vertical_Orientation, East_Asian_Width and Script data, for the `radicals` fold, the cmap and width checks, and the vertical alternates `show` chooses by script; the International Color Consortium's `sRGB2014.icc`, for `srgbColorSource()` and `srgbProfileBytes()`; and `CGATS001Compat-v2-micro.icc` from Compact ICC Profiles, which `@pdfwright/core/render` assumes for DeviceCMYK when a page has no DefaultCMYK and its file has no usable output intent.
Their sources and licence notices are in [`packages/core/THIRD-PARTY-NOTICES.md`](packages/core/THIRD-PARTY-NOTICES.md), which the package ships.
Adobe's predefined CJK CMaps are not bundled; a `CMapProvider` supplies them.

## Development

See the contributor guide's [Setup](AGENTS.md#setup) and [The gate](AGENTS.md#the-gate) sections for development instructions.

## License

Licensed under either of the [Apache License, Version 2.0](LICENSE-APACHE) or the [MIT license](LICENSE-MIT), at your option.
