# @pdfwright/illustrator

`@pdfwright/illustrator` writes a PDF page showing composed print artwork and embeds an Illustrator-native copy of its layers, spot swatches, clipping groups, rasters and live strokes in the page-piece data, and reads that native copy back. It depends on `@pdfwright/core` and has no other runtime dependencies. Install both packages with `pnpm add @pdfwright/illustrator @pdfwright/core`.

Type-checking against this package’s declarations requires TypeScript 5.7 or newer.

This package is an independent implementation for interoperability, written from the structure of files saved by Adobe Illustrator. It does not use Adobe code, SDKs or documentation.

Adobe and Illustrator are either registered trademarks or trademarks of Adobe in the United States and/or other countries. This project is not affiliated with, endorsed by or sponsored by Adobe.

`OUTPUT_REVISION` tracks changes to the bytes of written Illustrator PDFs across releases. See [Output revisions](https://github.com/eve0415/pdfwright/blob/main/docs/writing.md#output-revisions) for the cross-runtime guarantee.

## Example

This page has a CMYK image, white ink and primer plates sharing one soft mask, and a hairline die stroke. The complete example is executed by the package tests.

```ts
import { mm, pdfDate } from '@pdfwright/core';
import { writeIllustratorPdf, type IllustratorDocument, type PathGeometry, type SpotColor } from '@pdfwright/illustrator';

const die: PathGeometry = {
  subpaths: [
    {
      start: [mm(5), mm(5)],
      segments: [
        { kind: 'line', to: [mm(45), mm(5)] },
        { kind: 'line', to: [mm(45), mm(35)] },
        { kind: 'line', to: [mm(5), mm(35)] },
      ],
    },
  ],
};
const bounds = { x: mm(10), y: mm(10), width: mm(30), height: mm(10) };
const alpha = Uint8Array.of(255, 128, 0);
const white: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0.1] } };
const primer: SpotColor = { name: 'Primer', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } };
const cut: SpotColor = { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };
const artwork: IllustratorDocument = {
  artboards: [{ width: mm(50), height: mm(40) }],
  bleed: mm(3),
  layers: [
    {
      name: 'Design',
      items: [
        {
          kind: 'clipGroup',
          clip: die,
          items: [
            {
              kind: 'raster',
              width: 3,
              height: 1,
              bounds,
              color: { space: 'cmyk', samples: Uint8Array.of(0, 100, 20, 0, 20, 0, 100, 0, 0, 0, 0, 100) },
              alpha,
            },
          ],
        },
      ],
    },
    {
      name: 'Primer',
      items: [
        {
          kind: 'clipGroup',
          clip: die,
          items: [
            {
              kind: 'group',
              opacity: 0.3,
              isolated: true,
              items: [{ kind: 'raster', width: 3, height: 1, bounds, color: { space: 'spot', spot: primer }, alpha }],
            },
          ],
        },
      ],
    },
    {
      name: 'White',
      items: [{ kind: 'clipGroup', clip: die, items: [{ kind: 'raster', width: 3, height: 1, bounds, color: { space: 'spot', spot: white }, alpha }] }],
    },
    { name: 'Die line', items: [{ kind: 'path', geometry: die, stroke: { paint: { kind: 'spot', spot: cut }, width: 0 } }] },
  ],
  lastModified: pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' }),
};
const pdfBytes = writeIllustratorPdf(artwork);
```

Layers are supplied in paint order, bottom first; the Layers panel shows the reverse order. Coordinates are points from the first artboard's lower-left corner with y increasing upward. `artboards` lists the artboards in page order, at least one; each has a size, an optional name and its lower-left corner `x` and `y` in those coordinates, which is 0 0 for the first. `bleed` applies around every artboard. `mm`, `inch` and `pt` retain exact rational lengths until PDF serialization.

Each artboard is one page: its MediaBox is the artboard with the bleed around it and its TrimBox the artboard (ISO 32000-1:2008, 14.11.2), its content is the artwork moved by minus the artboard's corner, and with several artboards it draws only the items that paint inside its MediaBox, which a line of width 0 on its edge does and an area that only touches it does not, and a raster that several pages draw is one image they share. Each layer is one optional content group that every page names, and each artboard's corners must lie on the Illustrator canvas that the first artboard places, as every path point must, with its top edge at most ⌊8191.5 − H/2⌋ + H above the lower edge of the first artboard, H high, where the canvas ends. `ValidationError` refuses what `readIllustratorPdf` would not read back: more than 1,000 artboards, with reason `illustrator-model`, and with several artboards a `fractionDigits` that rounds a page more than 0.005 pt away from the size of its artboard, with reason `illustrator-page-size`. The native artboard array holds one entry for each artboard: `PositionPoint1` and `PositionPoint2`, measured from the first artboard as the artwork is; `IsArtboardDefaultName` and `Name`, with `Artboard n` as the default name; `IsArtboardSelected`, true on the first only; `ArtboardUUID`; and `RulerOrigin`, the artboard's upper-left corner on the canvas with y increasing downward, so each later one lies as far from the first as the corners do. The header's `%AI3_Cropmarks`, `%%PageOrigin`, `%AI3_TemplateBox` and `%AI3_TileBox` and the document data's `CropAreaActive` name the first artboard, and its `%%BoundingBox` and `%%HiResBoundingBox` enclose the visible art on every one. With several artboards every page's PieceInfo refers to one application data dictionary, which holds the private data (14.5): Illustrator 31.0.1 ignored the native data of a file with an equal dictionary written on each page and offered to import its pages.

Manual-check file `11-artboards.pdf`, written by `scripts/writeIllustratorManualCheckSet.ts`, holds three named artboards of different sizes at different positions, one named in characters outside ASCII. In a manual check in Illustrator 31.0.1 on 2026-12-20, it opened with each artboard at its place under its name and with both layers holding editable paths, and the saved copy read back with nothing skipped and with the same artboards, names, bleed, layers and paths to within 0.0000000001 pt. A save of that file named as `artboardSample` in the export manifest lets the structure comparison check its artboards against the package's.

Several artboards raise `UnsupportedFeatureError` with reason `illustrator-artboards`, and nothing is written, with `compatibility: 'illustrator-17'`, of which no save of several artboards has been compared, and with `nativeOrigin: 'artboard-top-left'`, under which the writer's `RulerOrigin` differs from the one Illustrator writes, as [Native coordinate origin](#native-coordinate-origin) describes.

`writeIllustratorPdf()` returns the file as a fresh `Uint8Array<ArrayBuffer>`. `saveIllustratorPdf()` takes the same arguments and returns the `BufferedSavedPdf` that `@pdfwright/core` saves, whose `toStream()` gives the same bytes in chunks, so a file can be uploaded without one array that holds it.

A raster's `samples` and `alpha` are arrays, or planes that `createImagePlaneEncoder` of `@pdfwright/core` compressed from bands, so that no array has to hold a whole raster. One plane can serve several rasters and both places of one, such as the soft edge of a design that is also the ink of the plate under it.

```ts
import type { IllustratorDocument } from '@pdfwright/illustrator';

import { createImagePlaneEncoder, pdfDate } from '@pdfwright/core';
import { saveIllustratorPdf } from '@pdfwright/illustrator';

const [width, height] = [1654, 1654];
const cmyk = createImagePlaneEncoder({ width, height, components: 4 });
const softEdge = createImagePlaneEncoder({ width, height, components: 1 });
for (const band of bands) {
  cmyk.push(band.cmyk);
  softEdge.push(band.alpha);
}
const samples = cmyk.finish();
const alpha = softEdge.finish();
const bounds = { x: 0, y: 0, width: 198, height: 198 };
const artwork: IllustratorDocument = {
  artboards: [{ width: 198, height: 198 }],
  layers: [{ name: 'Design', items: [{ kind: 'raster', width, height, bounds, color: { space: 'cmyk', samples }, alpha }] }],
  lastModified: pdfDate({ year: 2026, month: 12, day: 19, hour: 12, minute: 0, second: 0, offset: 'Z' }),
};
const stream = saveIllustratorPdf(artwork).toStream();
```

The native copy holds the pixels of every raster again, once for each place it is drawn. The form of compatibility 17 puts the planes' compressed bytes in both copies, so nothing but the compressed planes is held. The default form compresses the whole native copy as Zstandard, so it decompresses each plane and holds the native copy uncompressed, twice over while it joins it; its native copy is the same from planes as from arrays, while the page's image streams are compressed differently and decode to the same samples. The reader returns arrays, so its document is an `IllustratorDocument<Uint8Array>`.

Each visible Illustrator layer appears as a PDF layer with the same name. PDF viewers list the layers topmost first, as Illustrator's Layers panel does. All PDF layers start on, and a layer's opacity applies to its drawing within that layer. Layers with `visible: false` are kept in the Illustrator-native copy and are omitted from the PDF artwork and Layers panel.

## Native coordinate origin

The `nativeOrigin` option of `writeIllustratorPdf` chooses where the Illustrator-native copy puts its coordinate origin. It changes only the native copy in the page-piece data; the model's coordinates and the visible PDF page are the same for both values, and each value writes the same bytes on every call.

| `nativeOrigin`                     | Native y | `%AI3_Cropmarks` | `%%PageOrigin` | `PositionPoint1`, `PositionPoint2` | `RulerOrigin`                    |
| ---------------------------------- | -------- | ---------------- | -------------- | ---------------------------------- | -------------------------------- |
| `'artboard-bottom-left'` (default) | 0 to H   | `0 0 W H`        | `0 H`          | (0, H), (W, 0)                     | (⌊8191.5 − W/2⌋, ⌊8191.5 − H/2⌋) |
| `'artboard-top-left'`              | −H to 0  | `0 −H W 0`       | `0 0`          | (0, 0), (W, −H)                    | (8191.5 − W/2, 8191.5 + H/2)     |

W and H are the artboard width and height in points. The structure comparison against Illustrator 30.8.2 saves described below records `%AI3_Cropmarks: 0 0 W H` in every one of those saves, which is the `'artboard-bottom-left'` form, the default. Those saves were made in an Illustrator whose rulers showed y increasing upward. Files saved by Illustrator 28 to 31 include the `0 −H W 0` form of `'artboard-top-left'`, but write the ruler origin as (⌊8191.5 − W/2⌋, ⌊8191.5 − H/2⌋), so the writer's output in that form differs from theirs in `RulerOrigin`. Package output in either form opened in Illustrator 30.8.2 with the same editable artwork; only the default form has been opened in Illustrator 31.0.1.

## Reading the native data

`readIllustratorPdf` reads the Illustrator-native layer copy of a PDF's first page back into an `IllustratorDocument`, for tests that check what a writer of Illustrator-layered production PDFs put in the native data.

The reader accepts one `Uint8Array` or an ordered array of PDF input segments. It keeps unfiltered private-data blocks in their original spans while checking the native-data allowance. The bytes from those blocks are copied directly into the one contiguous payload used to find the wrapper and decompress the native data.

The following API summary lists the exported function and types; it is not an executable example.

```ts-signature
readIllustratorPdf(pdf: Uint8Array | ReadonlyArray<Uint8Array>, options: ReadIllustratorPdfOptions): IllustratorPdfContents

interface ReadIllustratorPdfOptions {
  readonly zstandard: ZstandardDecompressor;
  readonly maxNativeBytes?: number;
  readonly unsupportedContent?: UnsupportedNativeContent;
  readonly maxProcessedBytes?: number;
  readonly shouldStop?: () => boolean;
  readonly maxHeldBytes?: number;
}

type UnsupportedNativeContent = 'skip' | 'refuse';

type ZstandardDecompressor = (frame: Uint8Array) => Uint8Array;

interface IllustratorPdfContents {
  readonly document: IllustratorDocument<Uint8Array>;
  readonly skipped: ReadonlyArray<SkippedNativeContent>;
  readonly nativeOrigin: NativeOrigin | undefined;
  readonly header: ReadonlyMap<string, string>;
  readonly native: Uint8Array;
  readonly lastModified: { readonly page: Uint8Array; readonly application: Uint8Array };
  readonly privateDataKeys: ReadonlyArray<string>;
  readonly blockLengths: ReadonlyArray<number>;
  readonly privateDataHeader: Uint8Array<ArrayBuffer> | undefined;
  readonly compression: NativePayloadCompression;
}

interface SkippedNativeContent {
  readonly kind: SkippedNativeKind;
  readonly count: number;
  readonly firstOffset: number;
}

type SkippedNativeKind =
  | 'appearance'
  | 'emptied-group'
  | 'filled-clip'
  | 'guide'
  | 'hidden-object'
  | 'object-transparency'
  | 'plugin-art'
  | 'point-path'
  | 'raster-colour'
  | 'raster-overprint'
  | 'raster-transform'
  | 'text'
  | 'unpainted-path';

type NativePayloadCompression =
  | { readonly kind: 'zstandard'; readonly frameHeaderDescriptor: number; readonly windowDescriptor: number | undefined }
  | { readonly kind: 'zlib' };
```

The caller supplies the Zstandard decoder, as the caller may supply the encoder through the `compression` option of `writeIllustratorPdf`. The package's own encoder writes only raw literals and predefined FSE sequence tables, so it contains none of the Huffman literal decoding and compressed FSE table decoding that a general decoder needs for frames written by Illustrator or by any other encoder, and writing one would add a second, much larger codec to a package whose runtime dependency is `@pdfwright/core` alone. Any function that decodes one complete frame (RFC 8878, 3.1.1) will do; the `decompress` function of the `fzstd` package is one:

```ts
import { readIllustratorPdf } from '@pdfwright/illustrator';
import { decompress } from 'fzstd';

const contents = readIllustratorPdf(pdfBytes, { zstandard: decompress });
contents.document.layers.map(layer => layer.name);
contents.header.get('%AI3_Cropmarks');
```

The decoder receives the frame that follows the 20-byte `%AI24_ZStandard_Data` wrapper. A `%AI12_CompressedData` payload is zlib data, which `@pdfwright/core` inflates without calling the decoder; this package writes that wrapper only with `compatibility: 'illustrator-17'`. `maxNativeBytes` caps the decompressed native data and defaults to 256 MiB: a zlib payload stops inflating at the cap, while a Zstandard payload is measured after the decoder returns, so a caller that needs to bound the decoder's memory bounds the decoder itself. It also caps the private-data blocks before they are joined, at `maxNativeBytes` plus 1 MiB in total: the allowance covers the wrapper, the framing of incompressible native data (under 0.01 % of its size) and the text header of block 1. Unfiltered blocks count their stored bytes, as do blocks that only pass through Identity Crypt. Filtered blocks count the output of every filter and predictor, including intermediate data and PNG row tags. Each stage can produce only what remains of the total. A block that crosses the limit stops the read before any later block is read. `AIMetaData` has a separate allowance of the same size, so the blocks and metadata together can use at most twice the limit.

Private-data streams support indirect Length and Filter entries, filter chains, Flate and LZW with predictors, ASCIIHex, ASCII85, RunLength and Identity Crypt. Core document limits apply to the PDF reads and filter decoding.

`maxProcessedBytes`, `shouldStop` and `maxHeldBytes` are passed as given to `loadDocument` of `@pdfwright/core`, which validates them, and bound the read as they bound every operation on a loaded document (CWE-400, CWE-770). `maxProcessedBytes` caps each call the read makes on the loaded document, not the read as a whole: the load, the reads of each private-data block (two for a filtered block, its encoded data and its decode) and the read of the page colorants for a spot name are each capped on their own. It replaces core's default of 1 GiB or 64 times the PDF's length, whichever is larger, so a value above the default raises the cap. `shouldStop` is asked as core asks it, among other times after every 256 content operations of the page colorant read; on Cloudflare Workers a clock does not advance during a call, so there `maxProcessedBytes` is the bound on the read's time. `maxHeldBytes` bounds what the load holds and what each later operation holds at once, the fonts the page colorant read keeps among them; it is unbounded by default.

No specification defines the private-data container, so the reader accepts the structures observed in Illustrator files:

- The blocks are the `/Private` entries named `AIPDFPrivateData<n>` or `AIPrivateData<n>`, joined in the order of `n`. Files with `ContainerVersion 9`, and this package's output by default, use the first spelling; files saved by Illustrator 28 to 31 with `ContainerVersion 11` or `12`, and this package's output with `compatibility: 'illustrator-17'`, use the second. A key is matched on its exact bytes, so a name with a leading byte order mark is not a block.
- The wrapper starts block 1, or block 1 holds only a plain-text header and the wrapper starts block 2. Files saved by Illustrator 28 to 31 with `ContainerVersion 12`, `RoundtripStreamType 2` and `RoundtripVersion 24` have `%AI24_ZStandard_Data` at the start of block 1. Files with `ContainerVersion 11`, `RoundtripStreamType 1` and `RoundtripVersion 17` have a block 1 that holds bounding-box comments and an `%AI7_Thumbnail` whose hex pixel data lies between `%%BeginData` and `%%EndData`, with CR line ends, and `%AI12_CompressedData` at the start of block 2. Only those two block boundaries are compared, and block 2 is tried only when block 1 starts with the `%` of a comment line and block 2 is not empty; the reader never searches the data for a wrapper.

- `document` holds the artwork in model coordinates, points from the first artboard's lower-left corner, whichever origin the native copy declares. `artboards` lists every entry of the native artboard array in its order, which is the order of the PDF's pages. With several entries each gives its own corner, size and name, the name left out where the entry marks it as a default one. With one entry, or in native data that names no artboard array and no position point, the one artboard is the cropmarks, named by the first `Name` entry unless an entry marks the name as a default one. Artboard i is page i of the PDF, so native data with several artboards needs exactly one page for each, each with a TrimBox, scaled by its UserUnit, of its artboard's width and height to within 0.005 point, the limit included and the difference exact, so a page size written with two fractional digits still matches, after the TrimBox is reduced to its intersection with the MediaBox (ISO 32000-1:2008, 14.11.2); otherwise it raises `ValidationError`. Two artboards of one size cannot show their pages' order, which is then taken as the array's. Native data with one artboard is read whatever the pages are. Artwork defaults are materialized; optional artboard names and `nameBytes` of a page colorant that holds the spot name in UTF-8 remain absent: layers carry `visible`, `locked`, `opacity` and `color`, every item carries `locked`, groups carry `opacity` and `isolated`, fills and strokes carry `overprint`, strokes carry `cap`, `join`, `miterLimit` and `dash`, spot paints carry `tint`, path geometries carry `fillRule`, subpaths carry `closed`, segments carry `anchor`, bleed is given per side, and a subpath the writer closed with a final line keeps that line. Numbers are those of the native copy, with negative zero read as zero. The writer uses at most ten fractional digits. Quadratic segments come back as the cubic curves they were written as, so a test comparing against its own input compares against the input with the same defaults and rounding applied. `lastModified` is the page's `/LastModified` date, because the native header keeps only the minute.
- The artboard array is the array directly in the document data's root dictionary whose closing line is exactly `%_; (ArtboardArray) ,`. Each artboard in it is a dictionary opened by `%_/Dictionary :` and closed by `%_; ,`, which gives its upper-left corner as `PositionPoint1` and its lower-right one as `PositionPoint2`, in native coordinates, whether its name is a default one as `IsArtboardDefaultName`, and its name as `Name`, each exactly once and written exactly, the name needed unless the flag is 1. `%AI3_Cropmarks` gives one of the artboards as left, bottom, right and top. `nativeOrigin` names where the first artboard lies: L B R T of `0 0 W H` is `'artboard-bottom-left'` and `0 −H W 0` is `'artboard-top-left'`; an artboard elsewhere on the canvas, with neither corner at 0 0, gives `undefined`. For the first artboard's L and B, x is restored by subtracting L and y by subtracting B, and the result is rounded to native precision, at most ten fractional digits and fifteen significant digits, so a coordinate Illustrator wrote with more digits reads as the number the writer would write. An artboard whose width or height is not above 0 at that precision, several artboards none of which is the cropmarks, and an artboard section the reader cannot parse exactly raise `UnsupportedFeatureError`: document data without its exact end line, a structure it leaves open or closes twice, any other line that names `ArtboardArray` or a second artboard array, an array that holds no artboard or a line other than an artboard dictionary, a structure inside a dictionary, a key named in any other way than its exact line or named twice, a missing position point, default-name flag or name, and position points with no artboard array or outside it. A line names a key by its last word, so a name that spells one is read as a name. The corners and sizes of several artboards are computed from the exact decimals of their edges. More than 1000 artboards raise `ResourceLimitError` with reason `native-artboard-count`, counted before any of them is read. A bleed line written in any other way than `%_value /Real (Bleed<side>Value) ,`, or written twice, raises `UnsupportedFeatureError`. Under `'artboard-top-left'` every y is restored by adding H, and because the native copy keeps both y − H and H rounded to ten decimals, a restored coordinate can differ from the bottom-left reading by one unit in the tenth decimal place. In the package tests, writing a document read that way again with `'artboard-top-left'` gave the same native bytes. The package tests also write a read document again under the origin it was read with and compare the bytes, which are the same when the model first written has at most ten fractional digits in its artboard size, bleed, process colour components and layer and group opacities, whatever the precision of its path coordinates, stroke widths, raster placements and tints. The document read back must also still validate, and a raster's placement reads back as its stored per-pixel scale times its pixel count: on a 100 × 100 artboard, where the canvas ends at x = 8242, three pixels placed two points wide at x = 8240 read back 2.0000000001 wide, so writing them again raises `ValidationError`.
- `header` maps each native header comment through `%%EndComments` to the text after its first colon, and `%AI5_FileFormat` to its version. Values are as written, so `%%BoundingBox` and `%%HiResBoundingBox` stay in native coordinates. The writer computes those two boxes from the numbers the native artwork lines store, not from the model's unrounded numbers, so three pixels at a per-pixel scale of 1/3 end at 0.9999999999, three times the stored scale 0.3333333333.
- `native` is the decompressed native data; `lastModified` holds the bytes of the page's and the Illustrator page-piece dictionary's `/LastModified` strings, which Illustrator compares; `privateDataKeys` lists the keys of the Illustrator `/Private` dictionary in file order; `blockLengths` gives the length of each private-data block in block order, after any stream filter is removed; `privateDataHeader` is block 1, after any stream filter is removed, when it is a text header in front of a wrapper that starts block 2, and `undefined` when the wrapper starts block 1; and `compression` names the wrapper and, for Zstandard, the frame's Frame_Header_Descriptor and Window_Descriptor bytes (RFC 8878, 3.1.1.1), the latter `undefined` for a single-segment frame.

The reader accepts the native grammar this package writes, the layer artwork of the three Illustrator 30.8.2 saves described below, and this layer grammar of files saved by Illustrator 28 to 31:

- Paths with or without an anchor count; curves written with `v` or `V`, whose first control point lies on the current point, and `y` or `Y`, whose second lies on the end point, as the PDF operators of those names do (ISO 32000-1:2008, 8.5.2.1), read as cubic curves. A path ended with `f`, `s` or `b`, or clipped with `h W n`, reads as closed; one ended with `F`, `S` or `B`, or clipped with `H W N`, reads with `closed: false`, since those operators fill, stroke or clip without closing the subpath, whether or not its last point lies on its start. A fill or a clip encloses the same area either way (ISO 32000-1:2008, 8.5.3.1); only a stroke differs.
- Paints beyond the process `k` and spot `x` forms. A gray level `v g` or `v G` reads as the process colour `0 0 0 1−v`, the black ISO 32000-1:2008, 10.3.3 gives a gray level, which the page paints in DeviceCMYK; the black is computed from the level's decimal digits and rounded to native precision as the writer rounds, and a level outside 0 to 1 raises `ParseError`. A named process colour `c m y k (name) 0 0 Xk` or `XK` reads as the process colour `c m y k`, which the page paints in DeviceCMYK without naming a colorant; what the two numbers after the name mean when either is not 0 is not known, so such a line raises `UnsupportedFeatureError`. An RGB-alternate spot fill `c m y k r g b (name) t 1 Xx` or stroke `c m y k r g b (name) t 1 XX` keeps `c m y k` as `alternate.nativeCmyk` and `r g b` as `alternate.components`. The page tint uses the package's existing CMYK spot convention of `1 − t` for native tint operand `t`. A flag other than 1 raises `UnsupportedFeatureError`. A colour name is a PostScript literal string whose unescaped parentheses balance, to one level of nesting, so a second paint command on the same line raises `UnsupportedFeatureError` rather than becoming part of a name.
- The names of plugin art, named appearances and guides and the source path of a raster, each one PostScript literal string whose unescaped parentheses balance, to one level of nesting; a line that holds anything after its operator raises `UnsupportedFeatureError`.
- State lines anywhere among the items: paint, overprint, fill rule, `Xy` transparency, an item-level `0 Xw`, and stroke style lines that set any of the cap `J`, join `j`, width `w`, miter limit `M` and dash `d`, which a stroked path reads as `cap`, `join`, `miterLimit` and `dash` (ISO 32000-1:2008, 8.4.3.3 to 8.4.3.6); spaces or tabs separate their operands. Each value is checked on its decimal digits, so a value that binary floating point would round into the allowed range is still refused. An empty dash array reads as `{ array: [], phase: 0 }` whatever its phase, since it paints a solid line. A cap or join style other than 0, 1 or 2, a miter limit below 1, and dash lengths that are negative or all 0 raise `ParseError`. As observed in files saved by Illustrator 28 to 31, the page strokes each such path with the cap, join, miter limit and dash read here, and leaves open the subpaths read as open.
- Compound paths whose members mix `f` and `F`, or include a group, whose paths become members; the members of a compound path must be stroked with the same width, overprint, cap, join, miter limit and dash.
- A clipping group's clipping path held as the only object of a group that is the clipping group's last object and ends with `9 () XW`, read as the clipping group's clipping path. A clipping path in a group that holds anything else, in a group that is not its clipping group's last object or has a transparency or appearance of its own, or in a group nested in such a group raises `UnsupportedFeatureError`.
- Clipping paths ended with `H W N`; art dictionaries after a clipping path and after a group's `U` or a clipping group's `Q`; `9 () XW` after `U` or `Q`; and `0 0 Xd` with `6 () XW` after them, with state lines between.
- Clipping-group opacity written as `0 a 0 2 0 Xy`, `0 0 Xd` and `6 () XW` after `Q`. When `a` differs from 1, it reads as a non-isolated group of opacity `a` around the clipping group, including when it is the last object in a layer. The page applies the opacity to a transparency form containing the clip, with Normal blending and no knockout (ISO 32000-1:2008, 11.6.6). Both model groups count toward the nesting limit. The opacity operand must be a decimal number from 0 to 1. A clipping group that holds only its clipping path keeps that path with an empty list of items.
- Blend mode codes. The first operand of an `Xy` line is a blend mode code, a decimal integer from 0 to 15, one for each of the sixteen blend modes of ISO 32000-1:2008, 11.3.5, Tables 136 and 137; which mode each code stands for is not read. A code other than 0 leaves what the line applies to out as `object-transparency`: a path or raster under it, or a group or clipping group whose own line it is. After a group's `U` or a clipping group's `Q` that is the last object of a layer, the line is the object's own when it has the shape of that object's opacity line, `b a i 0 0 Xy` with `i` 0 or 1 after `U` or `b a 0 2 0 Xy` after `Q`, followed by `0 0 Xd` and `6 () XW`. On the layer's own `b a 0 2 0 Xy`, `0 0 Xd` and `7 () XW` before `LB`, every object of the layer is left out as one `object-transparency`, counted at the first object, and the layer is kept with its opacity `a`; a layer with no object leaves nothing out. Any other first operand, such as `16`, `01` or `1.0`, raises `UnsupportedFeatureError`.
- An empty hidden layer that ends after `1 Xw`.
- The flag `1 Ae` before a group's `u` or a clipping group's `q`, which is read without effect: the group reads as one opened with `0 Ae`. What the flag records is not known, so `1 Ae` anywhere else raises `UnsupportedFeatureError`.
- Rasters without the `%AI17_Begin_Content_if_version_gt:24 17` block, or with another resolution on its `Xr` line, which records the resolution while the matrix places the pixels; spot rasters whose placement line gives kind 2 rather than the 3 this package writes by default, whose stored bytes are 255 less the ink amounts the page draws, so the samples read are the page's; and the alpha-is-shape line `0 1 0 0 1 Xy` before a raster, which paints as the neutral line does outside a knockout group (ISO 32000-1:2008, 11.6.4.3).
- Rasters that tint a named process swatch, `1 [c m y k /DeviceCMYK (name) /Process] XC`, read with `color.space` `'process'` when the swatch is one plate at full tint with a name in UTF-8 and the fill in effect has the swatch's colour and knocks out. Their samples are read as ink amounts, as those of a spot raster are.

A state line sets its value until another line changes it. Groups and compound paths keep the last state their items set. A clipping group's `Q` keeps the last fill rule. If the paint, stroke or transparency state at `q` differs from what its items last set, the affected value is ambiguous until another state line sets it. The neutral `0 1 0 0 0 Xy` first set inside a clipping group stays in effect after `Q` when there was no earlier transparency to restore. Subsequent clipped artwork on the page uses Normal blending and full alpha in that case. Using any other unset or ambiguous state raises `UnsupportedFeatureError`. A path that is only stroked needs no fill rule. The members of a compound path must be painted with the same paints, fill rule and lock, and a spot raster is read when the fill in effect before it is its colorant at full tint. The page draws a spot raster with overprint when the fill overprint in effect before it is `1 O`, so such a raster is skipped as `raster-overprint`; a CMYK raster, before which neither those files nor this package write an overprint line, knocks out whatever overprint an earlier path set.

A transparency line other than the neutral `0 1 0 0 0 Xy` applies to the next path object or raster. One that another transparency line replaces, or the layer's `LB` ends, before any such object raises `UnsupportedFeatureError`; an object's own line, followed by `0 0 Xd`, replaces none, as does one after a group's `U` or a clipping group's `Q` that no `0 0 Xd` follows, which may belong to the object before it or to the one after it.

Other grammar raises one of the errors below, among it native data without `%%EndSetup` before its first layer, a line other than a comment between `%%EndSetup` and `%%PageTrailer` outside every layer, RGB paints `Xa` and `XA`, a spot raster without its colorant in effect as the fill, and a clipping path inside a group other than the one above; the container of any such file is still read. Native lines may end with CR or with CR LF, and a raster saved without an alpha plane reads back with every alpha byte 255. The reader raises the following errors.

| Error                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ValidationError`           | The PDF has no page, or its first page has no Illustrator page-piece data or no `AIPDFPrivateData<n>` or `AIPrivateData<n>` block, or native data with several artboards has another number of pages, with reason `illustrator-page-count`, or a page of another size than its artboard, with reason `illustrator-page-size`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `IllustratorContainerError` | A `ParseError` with a `containerReason` for malformed private data. Before reading any block, the reader checks for `block-spelling` if the blocks mix the `AIPDFPrivateData` and `AIPrivateData` spellings. It then reads `NumBlock`, raising `ParseError` if a present value is not an integer. When `NumBlock` is present, it checks for `block-numbering` if the keys do not run exactly from 1 through `NumBlock` or a duplicate block-key warning is recorded for the object that holds Private. Next, with or without `NumBlock`, the same reason applies if a block key exceeds 127 decoded bytes. The final key check raises `block-reference` if two block keys name one stream object. A private-data entry whose value is not a stream raises `stream-type`. If `NumBlock` is present and the loaded document's warnings end in `warnings-truncated`, the reader raises `warnings-truncated` after reading every block and before joining them, since a duplicate block-key warning may have been left out. The refusal does not depend on whether a key repeats, so a PDF that reports more than 1,024 load warnings of any kind is refused whenever `NumBlock` is present. That refusal comes after block-read errors and before checking or decoding the compression wrapper, reading `AIMetaData` or reading the native data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ParseError`                | A container object is missing or has the wrong type, the page date is not a PDF date, or the native data has a line without its closing CR, truncated raster data, a raster whose colour plane does not hold one byte for each component of each pixel, a gray level or clipping group opacity outside 0 to 1, an artboard edge or an artwork coordinate or artboard dimension that exceeds native precision when the reader rounds it, a line cap or join style other than 0, 1 or 2, a miter limit below 1, dash lengths that are negative or all 0, or a malformed number or string. An RGB spot paint with the wrong operand count or types carries reason `native-spot-operands`. A component or tint outside 0 to 1 carries reason `native-spot-range`. If two spot definitions used by retained artwork have different alternate spaces or differ in their components at native precision for the same colorant name bytes, or have different literal bytes that decode to the same name, the reader raises `native-spot-identity` at the second retained definition, in either unsupported-content mode. A malformed stream filter chain or decoder parameter carries reason `stream-filter`. Damaged or cut-short encoded data, in a private-data stream's filters or in wrapped zlib data, carries reason `stream-data`, and in a stream its `offset` is the one `decodeStream` in `@pdfwright/core` reports. A Zstandard decoder that throws raises reason `native-zstandard` with the original thrown value as its `cause`. The same reason identifies a decoder result whose length differs from the declared content size of a payload containing exactly one ordinary frame. A truncated content-size field in an ordinary frame header raises `ParseError` at the end of the payload. For malformed wrapped zlib data and Zstandard frame errors, `offset` is relative to the joined blocks. For native data, `offset` is relative to the decompressed native data. |
| `UnsupportedFeatureError`   | Neither block 1 nor block 2 starts with `%AI24_ZStandard_Data` or `%AI12_CompressedData`, a private-data stream uses an image filter, an unknown filter, an unsupported predictor or Crypt requiring decryption (reason `stream-filter`), a private-data stream names an external file (reason `external-stream`), or the native data uses grammar the reader does not support, such as sublayers or RGB paints; for a native line the reader rejects, the message gives its byte offset. One refusal of grammar the reader cannot read carries a `reason`: `native-raster-format` for binary data the reader cannot size, which is a raster that is not 8 bits per component or `%%BeginData` after a line other than a raster size line, and for a raster whose size line gives another pixel size or component count than its placement and colour space. Under `unsupportedContent: 'refuse'`, content of a skipped kind raises it with the reason `native-<kind>`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `InvalidArgumentError`      | `options.zstandard` is not a function, or it returns something other than a `Uint8Array`, or `options.maxNativeBytes` is not a non-negative safe integer (at most 2^53 − 1), or `options.unsupportedContent` is neither `'skip'` nor `'refuse'`, or `loadDocument` of `@pdfwright/core` refuses `options.maxProcessedBytes`, `options.maxHeldBytes` or `options.shouldStop`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ResourceLimitError`        | Reason `max-native-bytes` reports a native payload larger than `options.maxNativeBytes` or private-data blocks that exceed their shared limit of `options.maxNativeBytes` plus 1 MiB. The same reason applies if `AIMetaData` exceeds its separate limit. Reason `max-processed-bytes` reports exhaustion of core's budget for one PDF operation, including raw stream bytes, filter output and PDF syntax. The budget is `options.maxProcessedBytes`, or by default the larger of 1 GiB and 64 times the PDF's size. Reason `max-held-bytes` reports an operation that would hold more than `options.maxHeldBytes`, and reason `stopped` an `options.shouldStop` that returned true. Other [core PDF parsing limits](../core/README.md#document-parsing-limits) retain their reasons, including `max-decoded-bytes` for object streams and `stream-resolution-depth` for nested resolution. Reading the page colorants for a spot name, as described under the model rules, raises what `listColorants` raises at its default options, within the document's limits above. Reason `native-group-depth` reports native or recovered groups and clipping groups nested deeper than 128 levels. Reason `native-artboard-count` reports more than 1000 artboards. Reason `allocation-failed` reports joined private-data blocks within those limits that the engine cannot allocate, with the engine's `RangeError` as `cause` and the bytes asked for as `length`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

When clipping group opacity adds a level that exceeds the limit, `offset` gives the first line of the offending group in the native data.

An error the decoder itself throws reaches the caller unchanged.

### Skipped content

Native content that `IllustratorDocument` cannot hold is left out of `document` and counted in `skipped`, by default, or refused when `unsupportedContent` is `'refuse'`. Nothing is left out without a count, and content the reader does not recognise is still refused. These are the kinds, with the grammar of files saved by Illustrator 28 to 31 each covers:

| Kind                  | Left out                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text`                | A text object: `/AI11Text :`, entry lines through `;`, an empty line, and the art dictionaries and appearance lines after them. The story lies in the document's text data, outside the layers.                                                                                                                                                                                                                                                                                  |
| `plugin-art`          | Plugin art: `0 Ae`, `(name) a b c XP`, and the art dictionaries and appearance lines after it, with the source art and drawn art before it when it is kept with its source art, as below.                                                                                                                                                                                                                                                                                        |
| `guide`               | A path ended with `(op) *`.                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unpainted-path`      | A path ended with `n`, `N` or `H` alone, which neither paints nor clips.                                                                                                                                                                                                                                                                                                                                                                                                         |
| `hidden-object`       | An object, group or clipping group that starts after an item-level `1 Xw` and before the next `0 Xw`.                                                                                                                                                                                                                                                                                                                                                                            |
| `object-transparency` | A path, raster, group or clipping group under an `Xy` line whose blend mode code is not 0, and the objects of a layer whose own `Xy` line has such a code, counted once; a painted path or a raster under any other `Xy` line than the neutral `0 1 0 0 0 Xy` (and, for a raster, the alpha-is-shape `0 1 0 0 1 Xy`); a group whose transparency line after `U` has a knockout or alpha-is-shape operand other than 0; and a clipping group with other unsupported transparency. |
| `appearance`          | An object followed by a named appearance `n (name) XW`, with only art dictionaries between, or a group or clipping group whose `0 0 Xd` is followed by one; an object with an effect, written as a group holding the art the effect draws, its source art commented out with `%_`, and `1 (name) XW`, is one.                                                                                                                                                                    |
| `point-path`          | A path whose subpath is a single point, a move with no segment, or a compound path or clipping group with such a member or clipping path. ISO 32000-1:2008, 8.5.3.2 paints nothing for an open point and a dot only under round caps for a closed one, which Ghostscript draws and MuPDF and poppler do not, and the model has no subpath without a segment.                                                                                                                     |
| `filled-clip`         | A clipping group whose clipping path, or every member of whose compound clipping path, also fills, ended with `h W f`. A clipping group in the model has no fill, so it is left out whole.                                                                                                                                                                                                                                                                                       |
| `raster-colour`       | A raster in a named process colour, `1 [c m y k /DeviceCMYK (name) /Process] XC`, that is not one plate at full tint, has a name that is not UTF-8, or follows a fill of another colour or one that overprints.                                                                                                                                                                                                                                                                  |
| `raster-overprint`    | A spot raster after a fill overprint line `1 O`, which the page draws with overprint.                                                                                                                                                                                                                                                                                                                                                                                            |
| `raster-transform`    | A mirrored, rotated or skewed raster: its placement matrix has a scale that is not above 0 or a rotation or skew that is not 0.                                                                                                                                                                                                                                                                                                                                                  |
| `emptied-group`       | A group or clipping group all of whose items were left out. Its items stay counted under their kinds. An ordinary group with no items, or a clipping group containing only its clipping path, is retained. A clip-only group with opacity is wrapped in an ordinary group carrying that opacity. An emptied group followed by a named appearance counts once, as an `appearance`.                                                                                                |

Plugin art kept with its source art is one object made of exactly these lines: the source art commented out with `%_` as a group, from `%_0 Ae` and `%_u` to `%_U` and `%_9 () XW`; the `A`, `Ap` and `Xw` lines of the drawn art; a group, from `0 Ae` and `u` to `U`, its art dictionaries and `9 () XW`, holding the art the plugin draws, whose state lines set state as kept art's do; then `0 Ae`, the plugin line, its art dictionaries and `9 () XW`. When that group holds only a clipping path that is the last object of its clipping group, the whole clipping group is left out, since a clipping path is never left out alone. It is hidden when it starts after `1 Xw`, whatever `Xw` lines stand inside it. Nothing inside the drawn art is counted, or refused under `unsupportedContent: 'refuse'`, under a kind of its own, and the whole is refused only once its plugin line has been read. Commented-out art that matches neither this form nor an effect's raises `UnsupportedFeatureError`, as does any other line in place of one of these.

Compound clipping path members that fill under different paints, overprints, transparencies, fill rules or locks, a clipping path ended with `H W F`, and one that also strokes raise `UnsupportedFeatureError`.

`skipped` has one entry per kind, ordered by `firstOffset`, the byte offset in `native` of the first line of the first construct of that kind left out. `count` counts constructs left out whole: a group, clipping group or compound path left out counts once, and what it holds is not counted. Its length is bounded by the number of kinds, whatever the number of constructs, and it is empty for this package's output. An object that is several kinds at once counts once, under the kind the reader meets first: hidden before anything else, then in the order of its lines, so a raster in a process colour of two plates that is also mirrored is `raster-colour`.

A construct left out is still read through, so every state line in it sets or invalidates the state of its layer exactly as it would if the construct were kept: a hidden path that sets a paint leaves that paint in effect after it, and a clipping group left out for an unsupported transparency can still leave state ambiguous after `Q`. The lines an effect's source art comments out with `%_` set nothing. A refusal inside a construct still refuses, and comes before the construct is left out: how a hidden or transformed object is drawn, whether compound members are drawn alike and whether a spot raster's colorant is the fill in effect are checked first, and a value the state leaves unset or ambiguous is refused before the reader looks at what it is. A clipping path is never left out alone: a hidden clipping path, or a compound clipping path with a member that is a guide, unpainted or hidden, leaves its whole clipping group out under that kind. A member of a compound path is never left out alone either: the whole compound path is. A named appearance on a clipping path, a named appearance, or a `%_` line that is not plugin art's source art, that follows no object in its group or follows a state line, a second named appearance, and an unsupported transparency line after `Q` or `U`, that no object follows before the layer's `LB` and that an object, read or left out, precedes in the layer, which may be the layer's opacity rather than the object's, whatever appearance line follows it, raise `UnsupportedFeatureError` without a reason, except a line under a blend mode code other than 0 in the shape of the object's own opacity line, which is the object's own, as described above. When no object precedes it either, the group or clipping group is its layer's only object, which paints alike under either reading, and it is left out as `object-transparency`. Every path of a group hidden by a `1 Xw` before it is hidden, whatever `Xw` lines stand inside the group, so a compound path with such a member group is left out whole. A path hidden by a `1 Xw` between its anchor count and its first point is hidden too, as a lock line there locks it.

Under `unsupportedContent: 'refuse'`, the first construct of any of these kinds raises `UnsupportedFeatureError` whose `reason` is `native-` followed by its kind, such as `native-text`, and whose message gives the byte offset of its first line. The construct named is the first the reader finds, so a group with a named appearance that holds text is refused as `native-text`, while the default counts it once as `appearance`.

## Converting PDF page artwork

`convertPageToItems` converts the paths, text, clips and images of one page of a loaded PDF to `IllustratorDocument` items, once for each placement of the page, so that placed designs become editable artwork rather than an embedded page. It reads the page once with `walkGeometry` of `@pdfwright/core` and each image once, however many placements and paints draw it, and copies the result for each placement with only its coordinates mapped.

The following API summary lists the exported function and types; it is not an executable example.

```ts-signature
convertPageToItems(document: LoadedDocument, pageIndex: number, options: ConvertPageToItemsOptions): PageItems

interface PagePlacement {
  readonly matrix: readonly [a: number, b: number, c: number, d: number, e: number, f: number];
  readonly clip: PathGeometry;
}

interface ConvertPageToItemsOptions {
  readonly placements: ReadonlyArray<PagePlacement>;
  readonly box?: BoxName;
  readonly optionalContent?: 'default' | 'ignore' | 'print' | OptionalContentSelection;
  readonly annotations?: 'printable' | 'none' | 'all';
  readonly maxOperations?: number;
  readonly maxContentBytes?: number;
  readonly maxGlyphs?: number;
  readonly maxPathPoints?: number;
  readonly fontProvider?: FontProvider;
  readonly maxFontBytes?: number;
  readonly maxHeldBytes?: number;
  readonly cmapProvider?: CMapProvider;
  readonly maxRowBytes?: number;
  readonly maxFilterOutputBytes?: number;
  readonly maxCoefficientBytes?: number;
  readonly maxScans?: number;
  readonly predictorRows?: 'within-image-row' | 'any';
  readonly maxProcessedBytes?: number;
  readonly maxItemPoints?: number;
  readonly maxRasterBytes?: number;
  readonly maxTintEvaluationBytes?: number;
}

interface PageItems {
  readonly placements: ReadonlyArray<PlacedItems>;
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

interface PlacedItems {
  readonly item: ClipGroup | undefined;
  readonly refused: ReadonlyArray<{ readonly construct: RefusedConstruct; readonly count: number }>;
  readonly approximated: ReadonlyArray<{ readonly approximation: Approximation; readonly count: number }>;
}

type Approximation = 'icc-profile-dropped' | 'tint-transform-linearized';
```

### Placements

- A placement's `matrix` maps the space the form of `placePage` occupies, `[0, 0, width, height]` of `LoadedPage.geometry(box)` after the page's Rotate and UserUnit (ISO 32000-1:2008, 7.7.3.3, Table 30), to model coordinates, so that a design placed with the same matrix lands where the layered-PDF route draws its form. Its entries and determinant must be finite and the determinant not 0. `clip` is the piece's outline in model coordinates.
- `box` is the page boundary the placement is measured from and clipped to, `CropBox` by default, intersected with the MediaBox as `placePage` intersects it (ISO 32000-1:2008, 14.11.2). The box becomes a clipping group inside the placement only when a control point of `clip` lies outside the box mapped by `matrix`, so an outline inside the trim box inside the crop box adds no level.
- Each placement gives one `ClipGroup` of its `clip` holding the converted items, with no `Group` around it, and `item` is `undefined` when nothing it would hold is painted. `refused` and `approximated` are per placement, because whether a stroke or an image converts depends on the composed matrix; each count is how many paints of that placement the construct or approximation applies to, in the order first met.
- Each call reads one `optionalContent` selection, so a caller that keeps each separation layer of a design on an Illustrator layer of its own calls once for each layer, each time with an `OptionalContentSelection` that turns on that layer's groups, and puts each result on its layer.
- Every conversion keeps 0.01 pt at the output. Curves stay exact under an affine map; a stroke converts when the composed pen is within 0.01 pt of a circle and the one scale it is written at moves no miter tip or dash end by more than 0.01 pt, where a miter that reaches at most 0.01 pt past its bevel is not judged and the corners of a cap, a bevel or a dash end can slide sideways by up to about 0.03 pt, and an image when the off-axis terms move no corner by more than 0.01 pt.
- The function throws only past a limit, for a bad option, for a box with no area inside the MediaBox and for a page `walkGeometry` or the image reader cannot read: what it cannot convert it leaves out and lists, never approximating silently.

### What converts

| Source                                                                                                                                                                                                  | Result                                                                          | Listed                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| A fill or stroke of a path in DeviceCMYK                                                                                                                                                                | A path of the process colour, its fill rule and fill or stroke overprint kept   | no                                                                        |
| A colour in DeviceGray                                                                                                                                                                                  | The process colour `0 0 0 1−g` (ISO 32000-1:2008, 10.3.3)                       | no                                                                        |
| A colour in a four-component ICCBased space, or in DeviceCMYK under an ICCBased DefaultCMYK                                                                                                             | The process colour of its components, without the profile                       | `approximated`, `icc-profile-dropped`                                     |
| A Separation whose alternate space is DeviceCMYK or DeviceGray                                                                                                                                          | A spot named by `readColorantName`, its alternate at tint 1.0 and a linear tint | `approximated`, `tint-transform-linearized`, where the tint is not linear |
| A stroke whose pen, under the paint's matrix and the placement, is within 0.01 pt of a circle                                                                                                           | A stroke in its style, width and dash at the mean scale, 0 kept 0               | no                                                                        |
| A clipping path                                                                                                                                                                                         | A clipping group, nested outermost first                                        | no                                                                        |
| A transparency group drawn at an alpha below 1, or a paint at an alpha constant below 1                                                                                                                 | A group of that opacity                                                         | no                                                                        |
| An image or image mask in DeviceCMYK, a four-component ICCBased space, Indexed over one, or a Separation as above, with a soft mask or none, drawn upright, turned a quarter or mirrored within 0.01 pt | A raster whose samples every placement drawing it the same way shares           | as the colours above                                                      |
| Text in render modes 0 to 2 and 4 to 6 whose glyphs all have an outline and a known position, at alpha constants of 1                                                                                   | One path for each glyph with a contour, filled, stroked or both                 | no                                                                        |
| The clip of text in render modes 4 to 7, in a font other than Type 3                                                                                                                                    | A clipping group of every glyph's outline as one compound nonzero clip          | no                                                                        |
| The paints of a Type 3 glyph's procedure                                                                                                                                                                | As any other paint                                                              | as any other paint                                                        |
| Annotations, shadings, tiling patterns, inline images, RGB and anything else below                                                                                                                      | Left out                                                                        | `refused`, under a `RefusedConstruct`                                     |

Each `RefusedConstruct` names why a paint is left out, and its TSDoc gives the exact rule:

| `RefusedConstruct`                                                                 | Paint left out                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `annotation`                                                                       | an annotation's appearance, or an annotation without one                                                                                                                                         |
| `text-outline-` and a reason of `PaintGlyphOutline`                                | text with a glyph whose outline is unavailable, where `renderPage` draws a box; a paint under the clip of such text                                                                              |
| `text-position-unknown`                                                            | text with a glyph whose position is unknown; a paint under the clip of such text                                                                                                                 |
| `text-transparency`                                                                | text, or a Type 3 glyph's paint, at an alpha constant of its own below 1                                                                                                                         |
| `type3-stroke-colour`                                                              | a paint of a d1 Type 3 glyph's procedure in a render mode that strokes, where the stroke colour differs from the fill colour of the text                                                         |
| `tiling-pattern`, `shading`                                                        | a tiling pattern's cell or the area it paints; a shading or shading pattern                                                                                                                      |
| `inline-image`                                                                     | an inline image or image mask                                                                                                                                                                    |
| `image-data`, `image-samples`, `image-alpha`, `image-transform`, `image-overprint` | image data the reader does not decode, samples 8-bit planes cannot hold, a Mask or an unusable soft mask, an image drawn other than upright, turned a quarter or mirrored, an overprinting image |
| `transfer-function`, `soft-mask`, `blend-mode`, `knockout`                         | a transfer function, a soft mask, a blend mode other than Normal, a knockout group                                                                                                               |
| `colour-unresolved`, `none-colorant`, `default-colour-space`, `optional-content`   | a paint renderers disagree on, as `UnknownReason` of `@pdfwright/core` describes                                                                                                                 |
| `geometry-not-finite`                                                              | a matrix or clip point that is not finite, or text of which the walk gives no glyphs                                                                                                             |
| `colour-space`                                                                     | a colour or image the model cannot hold, RGB, CalRGB, CalGray, Lab, DeviceN and Separations with another alternate among them                                                                    |
| `spot-name`, `spot-identity`                                                       | a colorant name the writer refuses; a colorant whose alternate differs from an earlier spot's of that colorant, or whose name reads as another earlier colorant's                                |
| `overprint-mode`                                                                   | an overprinting process paint whose plates the writer's overprint mode 1 would change                                                                                                            |
| `stroke-style`, `stroke-transform`, `stroke-width`                                 | a miter limit or dash the writer refuses, or a round-cap dot; an elliptic pen, or one that moves a miter or dash; a stroke wider than 14400 pt                                                   |
| `off-canvas`                                                                       | a point outside −991 to 8192 pt, the canvas the writer accepts                                                                                                                                   |
| `nesting-depth`                                                                    | groups and clipping groups deeper than the visible page's 28 graphics state levels                                                                                                               |

### Text

Text converts to outlines, never to native text, since the model holds none. The converter reads each glyph's outline with `walkGeometry`'s `glyphOutlines: 'read'`, from the same program `renderPage` draws the glyph from, and maps it to the page by the glyph's matrix and to model coordinates by the placement.

- Each glyph with a contour becomes one path, every subpath closed, filled by the nonzero winding number rule (ISO 32000-1:2008, 9.2.3), with TrueType's quadratic curves kept; a glyph of several contours is one compound path. A glyph with no contour, such as a space, gives nothing.
- Text in render modes 0, 2, 4 and 6 is filled and in modes 1, 2, 5 and 6 stroked (9.3.6, Table 106). Modes 2 and 6 give one path with both a fill and a stroke for each glyph. Colours, overprint and stroke styles follow the rules for paths, and the pen is in user space (8.4.3.2), so a text matrix that scales unevenly converts where the same scaling in the transformation matrix is refused as `stroke-transform`.
- The paths are listed flat, in content order, in the container the text is in, with no group for each string: the walk gives one paint for each text-showing operator and no text object boundary, so a group for each would match neither Illustrator's grouping of outlined text nor the nesting levels.
- A paint that has one glyph the writer cannot place, off the canvas, is left out whole.
- Text whose own alpha constant is below 1 is refused as `text-transparency`, because text knockout, true by default, makes a text object one elementary object (9.3.8), while `renderPage` composites each glyph alone and the walk does not read `TK`. Text at alpha constant 1 inside a transparency group drawn at an alpha below 1 converts inside a group of that opacity.
- The clip of text in modes 4 to 7 becomes a clipping group whose clip is every glyph's outline as one path, clipped by the nonzero rule, as `renderPage` reads a text clip. A clip whose glyphs have no contour hides what it clips, which is dropped, and a clip with a glyph whose outline is unavailable or whose position is unknown is refused with what it clips.
- A Type 3 glyph's procedure gives paints of its own (9.6.5), which convert as any other, a d1 procedure's in the fill colour of the text. Mode 3 paints nothing, and mode 7 in a Type 3 font paints the glyph and adds no clip.
- `fontProvider` gives a program for a font that embeds none, such as one of the standard 14, as `renderPage` takes it, and `maxFontBytes` bounds the programs the call keeps.

The items use only forms the public `writeIllustratorPdf` writes, and every converter test writes its result through it: what the writer refuses, such as a negative dash phase, the converter refuses at conversion time. A stroked path keeps its open subpaths open, also where a fill is painted with it; a fill alone, a clip of the page and a fill whose stroke is refused are written closed, which encloses the same area. Manual-check file `15-placed-artwork.pdf`, written by `scripts/writeIllustratorManualCheckSet.ts`, holds four placements of a generated design, one turned a quarter, each a clipping group holding a CMYK raster in a clipping group of its own, a spot fill, a group at 50 % opacity and an overprinting fill. In a manual check in Illustrator 31.0.1 on 2026-12-20, it opened and was saved without a message, its layer and appearance intact, and the saved copy read back as written apart from its date and title. No package-written file with a compound clip has been opened in Illustrator yet; a text clip of several subpaths is one, a form Illustrator's own saves do not contain, and the `Converted text` layer of `16-outlined-text.pdf`, a converted page of TrueType and CFF text with such a clip, is for that check.

One spot name across several converted designs must keep one alternate: the writer refuses two alternates of one colorant in one document with `ValidationError` reason `illustrator-spot-identity`, and the converter checks only within one call.

### Limits and sizes

Every limit of `walkGeometry` and of `LoadedDocument.imageRows` is forwarded, one budget of `createBudget` bounds the whole call, and three limits of the converter's own bound the result. Each limit but `predictorRows` and `maxFontBytes` is a positive safe integer, `maxFontBytes` a non-negative one, and past one the call throws `ResourceLimitError` with the reason given, but for `maxFontBytes`, past which glyphs are refused.

| Option                   | Default                     | Bounds                                                                                                                                      | Reason                                        |
| ------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `maxOperations`          | 10,000,000                  | the walk's content operations, a form's counted each time it is drawn                                                                       | `max-operations`                              |
| `maxContentBytes`        | 268,435,456                 | the walk's decoded content bytes                                                                                                            | `max-content-bytes`                           |
| `maxGlyphs`              | 1,000,000                   | the glyphs the walk reads, refused text included                                                                                            | `max-glyphs`                                  |
| `maxPathPoints`          | 16,777,216                  | the points of the page's paths and clips, once however many placements copy them, and of each glyph's outline each time a glyph is given it | `max-path-points`                             |
| `maxFontBytes`           | 25,165,824                  | the decoded font programs the walk keeps; a program that alone counts more is not kept                                                      | its glyphs refused as `text-outline-not-kept` |
| `maxHeldBytes`           | the document's              | what the walk and each image read hold at once                                                                                              | `max-held-bytes`                              |
| `maxRowBytes`            | 4,194,304                   | one row of an image or soft mask                                                                                                            | `max-row-bytes`                               |
| `maxFilterOutputBytes`   | none                        | the output of an image's filters                                                                                                            | `max-filter-output-bytes`                     |
| `maxCoefficientBytes`    | 33,554,432                  | a progressive JPEG's coefficients                                                                                                           | `max-coefficient-bytes`                       |
| `maxScans`               | 500                         | a JPEG's scans                                                                                                                              | `max-scans`                                   |
| `predictorRows`          | `within-image-row`          | a predictor row longer than the image row                                                                                                   | `predictor-row-bytes`                         |
| `maxProcessedBytes`      | the document's limits alone | the bytes the walk and every image read process together                                                                                    | `max-processed-bytes`                         |
| `maxItemPoints`          | 2,097,152                   | every point of the result across placements, with each placement's clips, four for a raster, and dash lengths; an `outlineText` label       | `max-item-points`                             |
| `maxRasterBytes`         | 268,435,456                 | the 8-bit planes of the rasters, each shared array and each orientation once                                                                | `max-raster-bytes`                            |
| `maxTintEvaluationBytes` | 268,435,456                 | the evaluations of the tint transforms of Separation images and the function streams they decode, a calculator program's at 37 bytes a byte | `max-tint-evaluation-bytes`                   |

The model holds a point as an array in a segment object, about 118 to 146 bytes of heap on Node, so `maxItemPoints`' default bounds the result's vector heap at about 250 to 300 MiB, where the walk's flat arrays take 16 bytes a point. Neither result limit bounds the native data `writeIllustratorPdf` writes, which grows with every placement of a raster even when the placements share its samples: a placement of a design with one 300 × 300 image adds about 0.5 MB of native data and 0.33 to 0.40 MB of file, so about 510 such placements pass `readIllustratorPdf`'s default `maxNativeBytes` of 256 MiB.

### RGB artwork

The model holds no RGB, so each placement refuses DeviceRGB, CalRGB and ICCBased RGB colours, Separations with an RGB alternate and RGB images as `colour-space`. To convert them, run `convertToCmyk` of `@pdfwright/core` on the loaded source and call `convertPageToItems` again, with `compressedRgbImages: 'transcode'`: the default `'keep-icc-tagged'` keeps an RGB JPEG as ICC-tagged RGB, which stays refused, and `'transcode'` refuses RGB JPEG 2000 data and an RGB JPEG behind any other filter with `UnsupportedFeatureError` reason `compressed-rgb-image`. The `outputProfile` depends on the source's output intents (ISO 32000-1:2008, 14.11.5):

- When the source has output intents and every one of them embeds a `DestOutputProfile` of the same bytes that is a CMYK output profile, that profile is the `outputProfile`, with no `existing` option. The converter passes the source's CMYK through as numbers, so RGB converted into any other printing condition would disagree with the CMYK beside it, and `convertToCmyk` checks every existing intent against its profile, which these all match. The intents are kept, and a GTS_PDFX intent with the identifier given takes the place of the source's GTS_PDFX one, or is added when it has none.
- Otherwise, for a source with no output intent, with intents whose profiles differ, such as a file that is both PDF/X and PDF/A, with an intent that embeds no profile, such as a registered condition, or with an RGB intent only, it is the press's CMYK profile, given with `outputConditionIdentifier` and `info` and with `existing: 'replace'`, which every source with an output intent needs, since `convertToCmyk` refuses each intent of another profile with `ValidationError` reason `output-intent-conflict`, and which changes nothing for a source without one. This replaces the source's intents and relabels its CMYK under the press condition without converting it.

`convertToCmyk` changes the loaded document in place, so load the bytes again to keep the original. It converts and checks every page of the source, so its cost grows with the page count, and a construct it refuses on a page that is never placed stops the route for the placed one too. On one-page sources it processed about 0.41 to 0.74 MB and took 30 to 56 ms, most of it parsing the profiles. It refuses a source that carries PieceInfo (ISO 32000-1:2008, 14.5) with `ValidationError` reason `application-data`, since converting would invalidate that application data, and every file saved by Illustrator with its editing data or by `writeIllustratorPdf` carries it. The example below therefore converts the page first and runs the pass only when some placement refuses a colour space, so that a source whose placements refuse none keeps its PieceInfo and skips the cost of the pass. A source that holds RGB and carries PieceInfo cannot take the route: the pass throws, and `convertToCmyk` has no option that drops the PieceInfo. Lab and DeviceN colours, which the pass keeps, also start it, so a source that carries PieceInfo and holds one of them throws `application-data` from the example as well, and a caller that wants the direct result there catches that error and keeps it.

Some artwork stays refused after the pass:

- `convertToCmyk` keeps Lab colours and images as they are, so they stay refused as `colour-space`.
- It writes the alternate of a Separation with an RGB alternate as DeviceCMYK under a sampled tint transform (ISO 32000-1:2008, 7.10.2), whose values between samples the walk does not take as the ones every renderer computes. A fill or stroke in such a space converts at tint 1 only and stays refused as `colour-unresolved` below it; an image in it converts, with `tint-transform-linearized`.
- An RGB image of 16 bits per component is converted at 16 bits, which the model's 8-bit planes cannot hold, so it is refused as `image-samples`.

```ts
import type { ConvertToCmykOptions, LoadedDocument } from '@pdfwright/core';
import type { PageItems, PagePlacement, PathGeometry } from '@pdfwright/illustrator';

import { convertToCmyk, loadDocument, parseIccProfile, pdfDate, pdfName, srgbProfileBytes } from '@pdfwright/core';
import { convertPageToItems, writeIllustratorPdf } from '@pdfwright/illustrator';

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, index) => byte === b[index]);

// The CMYK output profile every output intent of the source embeds, with the same bytes, or undefined (ISO 32000-1:2008, 14.11.5).
const sourceCmykProfile = (document: LoadedDocument): Uint8Array | undefined => {
  const listed = document.catalog().get(pdfName('OutputIntents').bytes);
  const intents = listed?.kind === 'reference' ? document.read(listed) : listed;
  if (intents?.kind !== 'array' || intents.items.length === 0) {
    return undefined;
  }
  let profile: Uint8Array | undefined;
  // Each profile is decoded once, however many intents repeat its reference.
  const checked = new Set<number>();
  for (const item of intents.items) {
    const intent = item.kind === 'reference' ? document.read(item) : item;
    const embedded = intent.kind === 'dictionary' ? intent.entries.get(pdfName('DestOutputProfile').bytes) : undefined;
    if (embedded?.kind !== 'reference') {
      return undefined;
    }
    if (checked.has(embedded.objectNumber)) {
      continue;
    }
    checked.add(embedded.objectNumber);
    const { data } = document.decodeStream(embedded);
    const { header } = parseIccProfile(data);
    if (header.profileClass !== 'output' || header.colorSpace !== 'CMYK' || (profile !== undefined && !sameBytes(profile, data))) {
      return undefined;
    }
    profile = data;
  }
  return profile;
};

// The source's own CMYK profile where every output intent embeds it, so that converted RGB agrees with the CMYK beside it; otherwise the press profile, replacing the source's intents.
const cmykRoute = (document: LoadedDocument, pressProfile: Uint8Array): ConvertToCmykOptions => {
  const own = sourceCmykProfile(document);
  const common = { sourceRgbProfile: srgbProfileBytes(), compressedRgbImages: 'transcode' } as const;
  return own === undefined
    ? { ...common, outputProfile: pressProfile, outputIntent: { outputConditionIdentifier: 'Press', info: 'Coated sheet press', existing: 'replace' } }
    : { ...common, outputProfile: own, outputIntent: { outputConditionIdentifier: 'Source', info: 'Printing condition of the source' } };
};

// The page's items, converted again after convertToCmyk only when some placement refuses a colour space, so that a source whose placements refuse none skips the pass, which refuses PieceInfo.
const convertPage = (document: LoadedDocument, page: number, placements: ReadonlyArray<PagePlacement>, pressProfile: Uint8Array): PageItems => {
  const direct = convertPageToItems(document, page, { placements });
  if (!direct.placements.some(({ refused }) => refused.some(({ construct }) => construct === 'colour-space'))) {
    return direct;
  }
  convertToCmyk(document, cmykRoute(document, pressProfile));
  return convertPageToItems(document, page, { placements });
};

const outline = (left: number, bottom: number, right: number, top: number): PathGeometry => ({
  subpaths: [
    {
      start: [left, bottom],
      segments: [
        { kind: 'line', to: [right, bottom] },
        { kind: 'line', to: [right, top] },
        { kind: 'line', to: [left, top] },
      ],
    },
  ],
});

const source = loadDocument(sourceBytes);
const { width, height } = source.page(0).geometry('CropBox');
const placements: Array<PagePlacement> = [
  { matrix: [1, 0, 0, 1, 20, 20], clip: outline(20, 20, 20 + width, 20 + height) },
  // Turned a quarter anticlockwise, to the right of the first.
  { matrix: [0, 1, -1, 0, 40 + width + height, 20], clip: outline(40 + width, 20, 40 + width + height, 20 + width) },
];
const converted = convertPage(source, 0, placements, pressProfile);
const sheet = writeIllustratorPdf({
  artboards: [{ width: 60 + width + height, height: 40 + Math.max(width, height) }],
  layers: [{ name: 'Placed artwork', items: converted.placements.flatMap(({ item }) => (item === undefined ? [] : [item])) }],
  lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' }),
});
```

## Outlined text labels

`outlineText` sets a text label in an OpenType font as outlined glyphs: a `Group` holding one path for each glyph with an outline that `show` of `@pdfwright/core` would draw for the string, so that a plate name or a note beside a die line goes into the artwork as editable paths, since the model holds no text.

The following API summary lists the exported function and type; it is not an executable example.

```ts-signature
outlineText(font: OpenTypeFont, text: string, options: OutlineTextOptions): Group | undefined

interface OutlineTextOptions {
  readonly fontSize: number;
  readonly matrix: readonly [a: number, b: number, c: number, d: number, e: number, f: number];
  readonly fill?: Fill;
  readonly stroke?: Stroke;
  readonly marks?: 'place' | 'leave';
  readonly missingGlyph?: 'throw' | 'notdef';
  readonly maxItemPoints?: number;
}
```

- `font.textGlyphs` lays the string out as `show` does, with its `marks` and `missingGlyph` options, and each glyph's `font.glyphOutline` is scaled by `fontSize` divided by unitsPerEm, placed at the glyph's origin and mapped by `matrix` from the run's space, in points with y up and the run's origin at 0 0, to model coordinates. The paths come in the order `show` draws the glyphs, a placed mark before its base. A label none of whose glyphs has an outline, such as one of spaces, gives `undefined`, since the writer refuses an empty group.
- Each path holds one closed subpath for each contour of its glyph, filled by the nonzero winding number rule as glyph outlines are filled (ISO 32000-1:2008, 9.2.3), and keeps TrueType's quadratic curves, which the writer writes as the cubic curves through the same points. The coordinates are exact until the writer rounds them to its `fractionDigits`.
- Every path takes `fill`, `stroke` or both, and one of them is required. The stroke's width and dash are in the run's space and are written times the mean of the two scales of `matrix`; a matrix that would move the edge of the pen by more than 0.01 pt between its axes, or a miter tip or the end of a dash by as much, raises `UnsupportedFeatureError` with reason `illustrator-stroke-transform`, as `convertPageToItems` refuses such a stroke (ISO 32000-1:2008, 8.4.3.2). The writer's other refusals apply when the group is written.
- `maxItemPoints`, 2,097,152 by default as for `convertPageToItems`, bounds the points of the label's paths: each glyph's outline points count each time the label shows the glyph, and a label that holds more raises `ResourceLimitError` with reason `max-item-points` before any path is built (CWE-770). A limit that is not a positive safe integer raises `InvalidArgumentError` naming `options.maxItemPoints`.
- A glyph of two or more contours, such as `o` with its counter, is one path of several subpaths, which the writer writes as a compound path. Manual-check file `16-outlined-text.pdf`, written by `scripts/writeIllustratorManualCheckSet.ts`, holds labels in a TrueType and a CFF font, with counters, placed marks, a stroked label and a turned one, on its layer `Outlined text`. In a manual check in Illustrator 31.0.1 on 2026-12-20, a file of that layer alone opened and was saved without a message, its appearance intact, and the saved copy read back with the same groups, compound paths and paints and every point within 0.00000001 pt; the layer `Converted text` was added since and has not been opened.

## Checked structure

The reference structure was recorded from PDFs saved by Illustrator 30.8.2 with "Preserve Illustrator Editing Capabilities" at Acrobat 4 and Acrobat 8 compatibility. Local structural comparisons cover private-data key sets and versions, 65,536-byte chunking, equal page and application dates, the Zstandard frame header and window, cropmarks, layer and raster counts, path and group operator counts, and layer and object lock fields. `readIllustratorPdf` also reconstructs supported layer artwork from three 30.8.2 saves; writing and reading that artwork again preserves its normalized structure and raster color and alpha bytes. Package-generated PDFs are checked for those container fields, artboard declarations under both native origins, native layer/path/clip/raster round trips, fixed-point numbers without exponent form, and visible separations rendered at 72 dpi. A 10 MB mixed raster payload was decoded byte-for-byte by two independent Zstandard decoders.

The local comparisons run in the oracle project when `PDFWRIGHT_ADOBE_EXPORTS_DIR` names a directory of Illustrator saves holding the export manifest `illustrator-samples.json`, which lists each sample's file, private-data block count and last block length, layer and raster counts, page size in millimetres and path and group operator counts, the sample the diagnostic transplants start from, the labelled acceptance files, and the optional `lockSample`, `strokeSample`, `openPathSample` and `artboardSample` saves; a comparison whose save is not named is skipped, and without the variable all of them are, which the run reports.

Compound paths occur in those saves only in symbol and brush-pattern definitions, not in layer artwork, and a save that has them has eighteen. Each opens with `0 Ae` and `*u` and closes with `*U`; between them every subpath is its own path object with its own anchor count and paint operator, and the paint state is written on the first object only. One of them, which also nests groups and carries a compound-shape art dictionary, has `1 XR` in that paint state; every other `XR` in the saves is `0 XR`. The package writes compound paths in that grammar. Package-generated compound paths and compound clips round-trip through `readIllustratorPdf` under both fill rules, and Ghostscript renders the even-odd hole of a compound fill and a compound clip, and the filled middle of a nonzero compound clip, at 72 dpi.

In Illustrator 30.8.2, package output opened as editable layers with the artboard in view, and View → Fit Artboard in Window fitted the artboard. The Design, White and Primer rasters kept their soft alpha edges. Files using Zstandard frames with a content size or raw blocks, and files written with either `nativeOrigin`, opened with the same editable artwork. When the page and application `/LastModified` dates differed, Illustrator offered to keep editing or accept changes; accepting changes imported the visible page with the White and Primer spot plates intact as Separation images with soft masks. Illustrator 30.8.2 rejected `%AI12_CompressedData` and imported only the visible page.

## Supported features and limits

- CMYK documents, bleed, visible and hidden layers, layer and group opacity, layer and object locks, closed and open filled or stroked paths, spot colors and tints, overprint, clipping groups, and CMYK rasters or CMYK-alternate spot rasters with alpha are supported.
- `info` writes a document information dictionary with an agreeing XMP packet; its `modificationDate` defaults to the model's `lastModified`, and without `info` the PDF has neither. `fractionDigits` (0 to 10, 5 by default) sets the fractional digits of the reals on the visible page, so `fractionDigits: 6` keeps a spot alternate component such as 0.843267 that the default would round to 0.84327. The native copy uses its own number formatting.
- The native copy's coordinate origin is selectable with `nativeOrigin`: the artboard's lower-left corner by default, or its upper-left corner. Package tests check each value's cropmarks, page origin, artboard position points, ruler origin and artwork offset, that the visible page is unchanged, and that output is deterministic.
- Layer and object locks are written in native data and round-trip through `readIllustratorPdf`. In Illustrator 30.8.2, a package-generated file with a locked layer, a locked object on an unlocked layer, and a locked hidden layer opened with those locks set, and they remained set after the file was reopened.
- A path's geometry is one or more subpaths, closed by default, with a fill rule, `'nonzero'` by default or `'evenodd'`, which decides which areas the fill and a clipping group's clip enclose; the stroke follows every subpath under either rule. On the visible page the subpaths form one path painted with `f`, `f*`, `S`, `B` or `B*` or clipped with `W` or `W*`. In the native copy, one subpath is written as an ordinary path and two or more as a compound path, so a one-member compound path cannot be expressed. Segments are lines, cubic curves, or quadratic curves, which are written as the cubic curve that traces the same points and stay exact for exact lengths.
- Compound paths and the even-odd rule in the native copy follow the grammar of compound paths in Illustrator 30.8.2 saves. Package-generated compound paths under the nonzero rule have been opened and saved in Illustrator 31.0.1, as [outlined text](#outlined-text-labels) describes; no package-generated file using the even-odd rule or a compound clip has been opened in Illustrator yet. The fill rule is written as `0 XR` or `1 XR`; those saves write `0 XR` on ordinary paths and `1 XR` only on a compound path, and reading `1` as the even-odd rule is an inference. A clipping path made of several subpaths is written as a compound path whose members each end with `h W n`, a form those saves do not contain; `convertPageToItems` writes every text clip of several contours in that form. The path-direction operator `D` that Illustrator writes on some compound-path members is not written, so each subpath keeps the direction its points give it.
- Stroke styles, `Stroke.cap`, `join`, `miterLimit` and `dash`, default to butt caps, miter joins, a miter limit of 10 and a solid line. The native style line carries the cap and join codes of ISO 32000-1:2008, 8.4.3.3 and 8.4.3.4, Tables 54 and 55, the miter limit, and the dash spelled `[3 2 ]0 d` as in files saved by Illustrator 28 to 31; the page sets `J`, `j`, `M` and `d` only where they differ from their initial values (8.4.1, Table 52); and the ArtBox and the native bounding boxes reach miter tips up to the stroke's own miter limit and, for projecting caps on a dash, half the width times √2 from the path. The page rounds the width, the dash lengths and the phase to `fractionDigits` and the native copy keeps up to ten digits, so the two dashes drift apart along a path by up to the rounding of each length passed, half a unit of 10⁻⁵ pt at the default of 5 digits and half a point at 0.
- A save of manual-check file `09-stroke-styles.pdf`, written by `scripts/writeIllustratorManualCheckSet.ts`, named as `strokeSample` in the export manifest lets the structure comparison check the style of each path against the package's. The file holds each join on closed paths, a miter limit of 2, and each cap on a dash of two lengths with a non-zero phase. In a manual check in Illustrator 31.0.1 on 2026-12-20, that file opened and was saved without a message, its layers and appearance intact, and the saved copy read back with the same caps, joins, miter limits, dash lengths and phases. Not checked: a dash of any other number of lengths, stroke styles in the form of compatibility 17, and any other version of Illustrator.
- Open subpaths, `Subpath.closed: false`: in the native copy one ends with `F`, `S` or `B` in place of `f`, `s` or `b`, or as a clipping path with `H W N` in place of `h W n`, as in files saved by Illustrator 28 to 31, gets no closing line, and counts both its ends as anchors; on the page it is left without `h` (ISO 32000-1:2008, 8.5.2.1), which changes only the stroke, since a fill and a clip enclose the same area either way (8.5.3.1, 8.5.4); and the ArtBox and the native bounding boxes reach the outer corners of projecting caps at its ends, half the width beyond each end along the path and half across it (8.4.3.3), and leave out the joins a closed subpath would have between its last and first segments. Manual-check file `10-open-paths.pdf`, written by `scripts/writeIllustratorManualCheckSet.ts`, holds open stroked paths with each cap and each join, an open filled path, an open filled and stroked path and an open clipping path. In a manual check in Illustrator 31.0.1 on 2026-12-20, that file opened with its layers and appearance intact, and the saved copy read back with every path as written, open ends included, and with the same anchor counts and path-ending operators. Not checked: an open subpath whose ends coincide, a compound path or compound clip with an open member, open subpaths in the form of compatibility 17, and any other version of Illustrator. A save of that file named as `openPathSample` in the export manifest lets the structure comparison check both path by path against the package's.
- A raster can tint a named process swatch, `color: { space: 'process', swatch: { name, cmyk }, samples }`, such as the black swatch Illustrator names `C=0 M=0 Y=0 K=100`. The swatch is one process colorant at full tint, and any other raises `UnsupportedFeatureError` with reason `illustrator-raster-process-swatch`. The page paints the raster as the Separation of that colorant, `Cyan`, `Magenta`, `Yellow` or `Black` (ISO 32000-1:2008, 8.6.6.4), and the native copy as a tint of the swatch, which its palette and `%%CMYKProcessColor` list, so the artwork gains no spot colour. The native raster takes the form of files saved by Illustrator at compatibility 17: the swatch as the fill, kind 2, and 255 less each ink amount, which is how those files relate the native bytes to the page's samples. Manual-check file `12-process-raster.pdf`, written by `scripts/writeIllustratorManualCheckSet.ts`, holds an ink ramp, a plate that shares the design's soft edge and the same plate at 30 %. In a manual check in Illustrator 31 on 2026-12-19, one document of such plates under a design, with a hard edge and one that fades over 8 mm, was opened in this form and in the form of compatibility 17, and both showed the same fade.
- `compatibility: 'illustrator-17'` writes the native form of files saved by Illustrator at compatibility 17. The file is PDF 1.5 and its page draws what the page of the other form draws. The private data has `ContainerVersion 11`, `RoundtripStreamType 1`, `RoundtripVersion 17` and a `NumBlock`; `AIPrivateData1` holds the two bounding boxes and a blank `%AI7_Thumbnail` as text, and the blocks after it hold `%AI12_CompressedData` and one zlib stream, 65,536 bytes a block. Each raster plane is compressed once for the page and the native copy, and a one-component plane once more as the inverted bytes the native copy stores; rasters that share their planes share one page image. The native header names `Adobe Illustrator(R) 17.0` unless `creator` is given and `%AI5_FileFormat 13.0`, and no line is written that newer versions add. Every one-component raster has kind 2 and stores 255 less each ink amount. `ArtboardUUID` is derived from the layers with each raster plane counted as the MD5 digest of its samples. `compression` does not apply and raises `ValidationError`. In manual checks in Illustrator 31 on 2026-12-19, package output in this form opened without a warning as four editable layers in the model's order, its plates that tint the black process swatch showed as ink rather than inverted, a soft edge faded as it does in the other form, a cut path was dragged with its anchors, and a copy was saved at the same compatibility. This package reads that copy with nothing skipped: every colour and alpha byte of its three rasters, thousands of them partly transparent, the swatch, the 30 % layer opacity, the clips, the stroke widths of 0.001 and the spot names in UTF-8 with their Shift_JIS page colorants are as they were written, and only the dragged path has moved. Illustrator replaced the native CMYK components of the two RGB spots with its own conversion of their RGB values, left out the anchor counts and added its own setup section. Not checked: reopening the copy in Illustrator, spot plates in this form, and any other version of Illustrator. Illustrator 30.8.2 rejected zlib data in the container of the other form, as described above.
- Before anything is written, `ValidationError` with reason `illustrator-model` refuses a negative dash phase, which the page cannot write (ISO 32000-1:2008, 8.4.3.6) and which is not reduced to an equivalent phase, dash lengths that all round to 0 at `fractionDigits`, a positive dash length that rounds to 0 there, which the page would draw as an empty dash where the native copy draws one, a miter limit that `fractionDigits` would round, so that the page, the native copy and the bounding boxes hold one limit (8.4.3.5), and a miter limit, dash length or dash phase whose whole part needs more than the 15 significant digits the native copy writes. A point the page rounds can still change the angle of a corner, so a join within that rounding of the limit can be mitered in one copy and beveled in the other.
- RGB documents, text and gradients are outside `IllustratorDocument`. TypeScript rejects these fields in document literals; `UnsupportedFeatureError` rejects extra fields if they reach runtime. A grey of level v is written as the process colour `{ kind: 'process', cmyk: [0, 0, 0, 1−v] }`, which the page paints as the same DeviceCMYK colour Illustrator paints for its own grey `v g` or `v G` (ISO 32000-1:2008, 10.3.3); only the swatch kind differs when Illustrator opens the file, since the native copy holds `0 0 0 1−v k` or `K` in place of `v g` or `v G`. RGB process fills and strokes, the native `Xa` and `XA` paints, have no form in the model, because their native form has not been recorded from a save and the reader refuses them, so a caller converts an RGB colour with `createColorTransform` from `@pdfwright/core` into the CMYK of its print condition, and the RGB of a loaded source PDF on input with `convertToCmyk` before converting its page again, as [RGB artwork](#rgb-artwork) describes; what would record the native form is an RGB fill and stroke in a CMYK document saved by Illustrator 30.8.2 with Preserve Illustrator Editing Capabilities.
- Layer names must differ from one another; two layers with the same name raise `ValidationError`. In the native copy each layer also carries an XMLUID, an XML name made from its layer name: a space becomes `_`, an underscore `_x5f_`, and any other character that cannot stand there its code point in hexadecimal between `_x` and `_`, so `Base 30%` becomes `Base_30_x25_`. Two different names can give the same XMLUID, as `A%` and `A x25 ` both give `A_x25_`. In paint order, the first such layer keeps it and each later one gets the suffix `_n_`, with the smallest n from 1 that no other layer's XMLUID uses, so those two layers get `A_x25_` and `A_x25__1_`. Reordering or renaming layers can therefore change which layer carries a suffix.
- The native copy's artboard and raster identifiers, `ArtboardUUID`, `AI24 ImageRawDataUUID` and `AI24 ImageAlphaRawDataUUID`, are name-based UUIDs (RFC 9562, 5.3), and how they are derived does not change between releases. A raster's two identifiers depend only on its colour or alpha bytes and its position in the layer tree, and the artboard's on the bytes of the native layer data, where the form of compatibility 17 counts each raster plane as the MD5 digest of its samples, so an identifier changes only when those do. The first artboard's identifier is derived with an empty path and each later artboard's with its index in `artboards`, counted from 0, as the path, so adding artboards after the first leaves its identifier as it was.
- `SpotColor.alternate` is `{ space: 'cmyk', components: [c, m, y, k] }` or `{ space: 'rgb', components: [r, g, b], nativeCmyk: [c, m, y, k] }`. All components are in 0 to 1. The visible PDF paints a Separation in the alternate's space, with a linear tint transform from no ink to the full-tint components. The page rounds those components to native precision before applying `fractionDigits`. `nativeCmyk` holds the CMYK values stored beside the RGB alternate in the native copy. When creating a spot without a source file, supply a CMYK approximation of the RGB swatch for the intended print condition. The native copy formats both component sets like CMYK spot components and lists RGB spots in `%%RGBCustomColor` and the palette. One set of colorant name bytes must have one alternate space and matching components, including native CMYK components, at the ten fractional digits the native copy writes. A conflict raises `ValidationError` with reason `illustrator-spot-identity`. A spot raster with an RGB alternate raises `UnsupportedFeatureError` with reason `illustrator-raster-spot-alternate`.
- `SpotColor.name` is the swatch name, which the native copy always holds in UTF-8. `SpotColor.nameBytes`, when given, is the colorant name on the visible PDF page and need not be any encoding of `name`; without it the page holds `name` in UTF-8 too. Illustrator on a Japanese system saves the page colorant in Shift_JIS beside the UTF-8 native name, so the swatch `Ｂｌｕｅ` is `82 61 82 8C 82 95 82 85` on the page and `EF BC A2 EF BD 8C EF BD 95 EF BD 85` in the native copy, and `{ name: 'Ｂｌｕｅ', nameBytes: Uint8Array.of(0x82, 0x61, 0x82, 0x8c, 0x82, 0x95, 0x82, 0x85) }` writes that form. Names must be non-empty and contain no C0 controls, U+007F or lone surrogates. The page colorant name must occupy 1 to 127 bytes, contain no NUL byte, and differ from the special colorants `All` and `None`. One name must go with one page colorant and one alternate, and one page colorant with one name; otherwise `ValidationError` with reason `illustrator-spot-identity`.
- The reader takes `name` from the native literal decoded as UTF-8, with a leading U+FEFF kept and invalid UTF-8 sequences, C0 controls and U+007F replaced by U+FFFD, and returns the literal's bytes as `nameBytes` when `name` does not encode back to them, since such a native copy holds the page colorant bytes there. For a name with a character outside printable ASCII whose literal is UTF-8, it reads the page colorants with `listColorants` from `@pdfwright/core` when the page does not hold the name in UTF-8, and returns as `nameBytes` the one page colorant, among those no other spot names, whose bytes decode to `name` as Shift_JIS or as UTF-8 with the replacements above. Only the artboards' pages are read, so a colorant on another page names no swatch. With no such colorant, with several, or when one of the artboards' pages cannot be read completely, `nameBytes` is absent and writing the document back puts `name` in UTF-8 on the page, so page colorant bytes in any other encoding, or unrelated to `name`, are not read back.
- The page's ArtBox and the native header's bounding boxes take each visible stroke with a width above 0 together with its miter joins, which bevel beyond the stroke's miter limit, and at a corner that carries a segment of zero length, the join is taken between the segments on either side of it. A width of 0 asks for the thinnest line the device can render (ISO 32000-1:2008, 8.4.3.2), and the boxes leave that line's width out. The native header's boxes are computed from the numbers the native artwork lines store: `%%HiResBoundingBox` is rounded outward to the native precision, and each side of `%%BoundingBox` is the first whole point at or beyond both the art and `%%HiResBoundingBox` as written, so binary rounding of an edge the stored numbers put on a whole point can widen it by one point. Before it is rounded outward, each edge of `%%HiResBoundingBox` is taken to the nearest unit one digit finer than the native copy stores, on which every stored point, raster edge and stroke edge falls exactly; an edge that falls between those units, such as a miter tip or the extremum of a curve, can lie outside `%%HiResBoundingBox` by less than half of one, which is 5e-12, but not outside `%%BoundingBox`.
- Group and clipping-group nesting is limited to 128 levels; deeper artwork raises `ValidationError` when written, and native data or recovered artwork that exceeds this depth raises `ResourceLimitError` when read.
- The default Zstandard encoder uses raw literals and predefined FSE sequence tables. On two inspected 30.8.2 native payloads, its frames measured about 1.1 and 1.3 times the size of Illustrator's frames. A caller-supplied compressor must return a `Uint8Array`, and any other value raises `InvalidArgumentError`; its frame header is normalized, and compressed payload corruption is not detected by this package.
- An array of the written native data, its Zstandard frame or block, the private-data blocks or a spot raster's default samples that the engine cannot allocate raises `ResourceLimitError` with reason `allocation-failed`, with the engine's `RangeError` as `cause` and the bytes asked for as `length`, rather than the bare `RangeError` (CWE-755).

Licensed under MIT OR Apache-2.0.
