# @pdfwright/illustrator

`@pdfwright/illustrator` writes a PDF 1.7 page showing composed print artwork and embeds an Illustrator-native copy of its layers, spot swatches, clipping groups, rasters and live strokes in the page-piece data, and reads that native copy back. It depends on `@pdfwright/core` and has no other runtime dependencies. Install both packages with `pnpm add @pdfwright/illustrator @pdfwright/core`.

This package is an independent implementation for interoperability, written from the structure of files saved by Adobe Illustrator. It does not use Adobe code, SDKs or documentation.

Adobe and Illustrator are either registered trademarks or trademarks of Adobe in the United States and/or other countries. This project is not affiliated with, endorsed by or sponsored by Adobe.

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
const white: SpotColor = { name: 'White', alternate: [0, 0, 0, 0.1] };
const primer: SpotColor = { name: 'Primer', alternate: [0, 0, 0, 0.2] };
const cut: SpotColor = { name: 'Cut', alternate: [0, 1, 0, 0] };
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

Layers are supplied in paint order, bottom first; the Layers panel shows the reverse order. Coordinates are points from the first artboard's lower-left corner with y increasing upward. `artboards` lists the artboards in page order, at least one; each has a size, an optional name and its lower-left corner `x` and `y` in those coordinates, which is 0 0 for the first. `bleed` applies around every artboard. The writer writes one artboard and raises `UnsupportedFeatureError` with reason `illustrator-artboards` for a document with more, and writes nothing. `mm`, `inch` and `pt` retain exact rational lengths until PDF serialization.

## Native coordinate origin

The `nativeOrigin` option of `writeIllustratorPdf` chooses where the Illustrator-native copy puts its coordinate origin. It changes only the native copy in the page-piece data; the model's coordinates and the visible PDF page are the same for both values, and each value writes the same bytes on every call.

| `nativeOrigin`                     | Native y | `%AI3_Cropmarks` | `%%PageOrigin` | `PositionPoint1`, `PositionPoint2` | `RulerOrigin`                    |
| ---------------------------------- | -------- | ---------------- | -------------- | ---------------------------------- | -------------------------------- |
| `'artboard-bottom-left'` (default) | 0 to H   | `0 0 W H`        | `0 H`          | (0, H), (W, 0)                     | (⌊8191.5 − W/2⌋, ⌊8191.5 − H/2⌋) |
| `'artboard-top-left'`              | −H to 0  | `0 −H W 0`       | `0 0`          | (0, 0), (W, −H)                    | (8191.5 − W/2, 8191.5 + H/2)     |

W and H are the artboard width and height in points. The structure comparison against Illustrator 30.8.2 saves described below records `%AI3_Cropmarks: 0 0 W H` in every one of those saves, which is the `'artboard-bottom-left'` form, the default. Those saves were made in an Illustrator whose rulers showed y increasing upward. Files saved by Illustrator 28 to 31 include the `0 −H W 0` form of `'artboard-top-left'`, but write the ruler origin as (⌊8191.5 − W/2⌋, ⌊8191.5 − H/2⌋), so the writer's output in that form differs from theirs in `RulerOrigin`. Package output in either form opened in Illustrator 30.8.2 with the same editable artwork; no other Illustrator version has been checked.

## Reading the native data

`readIllustratorPdf` reads the Illustrator-native layer copy of a PDF's first page back into an `IllustratorDocument`, for tests that check what a writer of Illustrator-layered production PDFs put in the native data.

```ts
readIllustratorPdf(pdf: Uint8Array, options: ReadIllustratorPdfOptions): IllustratorPdfContents

interface ReadIllustratorPdfOptions {
  readonly zstandard: ZstandardDecompressor;
  readonly maxNativeBytes?: number;
  readonly unsupportedContent?: UnsupportedNativeContent;
}

type UnsupportedNativeContent = 'skip' | 'refuse';

type ZstandardDecompressor = (frame: Uint8Array) => Uint8Array;

interface IllustratorPdfContents {
  readonly document: IllustratorDocument;
  readonly skipped: ReadonlyArray<SkippedNativeContent>;
  readonly nativeOrigin: NativeOrigin | undefined;
  readonly header: ReadonlyMap<string, string>;
  readonly native: Uint8Array;
  readonly lastModified: { readonly page: Uint8Array; readonly application: Uint8Array };
  readonly privateDataKeys: ReadonlyArray<string>;
  readonly blockLengths: ReadonlyArray<number>;
  readonly privateDataHeader: Uint8Array | undefined;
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
  | 'paint'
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

The decoder receives the frame that follows the 20-byte `%AI24_ZStandard_Data` wrapper. A `%AI12_CompressedData` payload is zlib data, which `@pdfwright/core` inflates without calling the decoder; this package does not write that wrapper. `maxNativeBytes` caps the decompressed native data and defaults to 256 MiB: a zlib payload stops inflating at the cap, while a Zstandard payload is measured after the decoder returns, so a caller that needs to bound the decoder's memory bounds the decoder itself. It also caps the private-data blocks before they are joined, at `maxNativeBytes` plus 1 MiB in total: the allowance covers the wrapper, the framing of incompressible native data (under 0.01 % of its size) and the text header of block 1. Unfiltered blocks count their stored bytes, as do blocks that only pass through Identity Crypt. Filtered blocks count the output of every filter and predictor, including intermediate data and PNG row tags. Each stage can produce only what remains of the total. A block that crosses the limit stops the read before any later block is read. `AIMetaData` has a separate allowance of the same size, so the blocks and metadata together can use at most twice the limit.

Private-data streams support indirect Length and Filter entries, filter chains, Flate and LZW with predictors, ASCIIHex, ASCII85, RunLength and Identity Crypt. Core document limits apply to the PDF reads and filter decoding.

No specification defines the private-data container, so the reader accepts the structures observed in Illustrator files:

- The blocks are the `/Private` entries named `AIPDFPrivateData<n>` or `AIPrivateData<n>`, joined in the order of `n`. Files with `ContainerVersion 9`, and this package's output, use the first spelling; files saved by Illustrator 28 to 31 with `ContainerVersion 11` or `12` use the second. A key is matched on its exact bytes, so a name with a leading byte order mark is not a block.
- The wrapper starts block 1, or block 1 holds only a plain-text header and the wrapper starts block 2. Files saved by Illustrator 28 to 31 with `ContainerVersion 12`, `RoundtripStreamType 2` and `RoundtripVersion 24` have `%AI24_ZStandard_Data` at the start of block 1. Files with `ContainerVersion 11`, `RoundtripStreamType 1` and `RoundtripVersion 17` have a block 1 that holds bounding-box comments and an `%AI7_Thumbnail` whose hex pixel data lies between `%%BeginData` and `%%EndData`, with CR line ends, and `%AI12_CompressedData` at the start of block 2. Only those two block boundaries are compared, and block 2 is tried only when block 1 starts with the `%` of a comment line and block 2 is not empty; the reader never searches the data for a wrapper.

- `document` holds the artwork in model coordinates, points from the first artboard's lower-left corner, whichever origin the native copy declares. `artboards` lists every entry of the native artboard array in its order, which is the order of the PDF's pages. With several entries each gives its own corner, size and name, the name left out where the entry marks it as a default one. With one entry, or in native data that names no artboard array and no position point, the one artboard is the cropmarks, named by the first `Name` entry unless an entry marks the name as a default one. Artboard i is page i of the PDF, so native data with several artboards needs exactly one page for each, each with a TrimBox, scaled by its UserUnit, of its artboard's width and height to within 0.005 point, the limit included and the difference exact, so a page size written with two fractional digits still matches, after the TrimBox is reduced to its intersection with the MediaBox (ISO 32000-1:2008, 14.11.2); otherwise it raises `ValidationError`. Two artboards of one size cannot show their pages' order, which is then taken as the array's. Native data with one artboard is read whatever the pages are. Every optional field is materialized: layers carry `visible`, `locked`, `opacity` and `color`, every item carries `locked`, groups carry `opacity` and `isolated`, fills and strokes carry `overprint`, strokes carry `cap`, `join`, `miterLimit` and `dash`, spot paints carry `tint`, path geometries carry `fillRule`, subpaths carry `closed`, segments carry `anchor`, bleed is given per side, and a subpath the writer closed with a final line keeps that line. Numbers are those of the native copy, which keeps at most ten fractional digits, and quadratic segments come back as the cubic curves they were written as, so a test comparing against its own input compares against the input with the same defaults and rounding applied. `lastModified` is the page's `/LastModified` date, because the native header keeps only the minute.
- The artboard array is the array directly in the document data's root dictionary whose closing line is exactly `%_; (ArtboardArray) ,`. Each artboard in it is a dictionary opened by `%_/Dictionary :` and closed by `%_; ,`, which gives its upper-left corner as `PositionPoint1` and its lower-right one as `PositionPoint2`, in native coordinates, whether its name is a default one as `IsArtboardDefaultName`, and its name as `Name`, each exactly once and written exactly, the name needed unless the flag is 1. `%AI3_Cropmarks` gives one of the artboards as left, bottom, right and top. `nativeOrigin` names where the first artboard lies: L B R T of `0 0 W H` is `'artboard-bottom-left'` and `0 −H W 0` is `'artboard-top-left'`; an artboard elsewhere on the canvas, with neither corner at 0 0, gives `undefined`. For the first artboard's L and B, x is restored by subtracting L and y by subtracting B, and the result is rounded to native precision, at most ten fractional digits and fifteen significant digits, so a coordinate Illustrator wrote with more digits reads as the number the writer would write. An artboard whose width or height is not above 0 at that precision, several artboards none of which is the cropmarks, and an artboard section the reader cannot parse exactly raise `UnsupportedFeatureError`: document data without its exact end line, a structure it leaves open or closes twice, any other line that names `ArtboardArray` or a second artboard array, an array that holds no artboard or a line other than an artboard dictionary, a structure inside a dictionary, a key named in any other way than its exact line or named twice, a missing position point, default-name flag or name, and position points with no artboard array or outside it. A line names a key by its last word, so a name that spells one is read as a name. The corners and sizes of several artboards are computed from the exact decimals of their edges. More than 1000 artboards raise `ResourceLimitError` with reason `native-artboard-count`, counted before any of them is read. A bleed line written in any other way than `%_value /Real (Bleed<side>Value) ,`, or written twice, raises `UnsupportedFeatureError`. Under `'artboard-top-left'` every y is restored by adding H, and because the native copy keeps both y − H and H rounded to ten decimals, a restored coordinate can differ from the bottom-left reading by one unit in the tenth decimal place. In the package tests, writing a document read that way again with `'artboard-top-left'` gave the same native bytes. The package tests also write a read document again under the origin it was read with and compare the bytes, which are the same when the model first written has at most ten fractional digits in its artboard size, bleed, process colour components and layer and group opacities, whatever the precision of its path coordinates, stroke widths, raster placements and tints. The document read back must also still validate, and a raster's placement reads back as its stored per-pixel scale times its pixel count: on a 100 × 100 artboard, where the canvas ends at x = 8242, three pixels placed two points wide at x = 8240 read back 2.0000000001 wide, so writing them again raises `ValidationError`.
- `header` maps each native header comment through `%%EndComments` to the text after its first colon, and `%AI5_FileFormat` to its version. Values are as written, so `%%BoundingBox` and `%%HiResBoundingBox` stay in native coordinates. The writer computes those two boxes from the numbers the native artwork lines store, not from the model's unrounded numbers, so three pixels at a per-pixel scale of 1/3 end at 0.9999999999, three times the stored scale 0.3333333333.
- `native` is the decompressed native data; `lastModified` holds the bytes of the page's and the Illustrator page-piece dictionary's `/LastModified` strings, which Illustrator compares; `privateDataKeys` lists the keys of the Illustrator `/Private` dictionary in file order; `blockLengths` gives the length of each private-data block in block order, after any stream filter is removed; `privateDataHeader` is block 1, after any stream filter is removed, when it is a text header in front of a wrapper that starts block 2, and `undefined` when the wrapper starts block 1; and `compression` names the wrapper and, for Zstandard, the frame's Frame_Header_Descriptor and Window_Descriptor bytes (RFC 8878, 3.1.1.1), the latter `undefined` for a single-segment frame.

The reader accepts the native grammar this package writes, the layer artwork of the three Illustrator 30.8.2 saves described below, and this layer grammar of files saved by Illustrator 28 to 31:

- Paths with or without an anchor count; curves written with `v` or `V`, whose first control point lies on the current point, and `y` or `Y`, whose second lies on the end point, as the PDF operators of those names do (ISO 32000-1:2008, 8.5.2.1), read as cubic curves. A path ended with `f`, `s` or `b`, or clipped with `h W n`, reads as closed; one ended with `F`, `S` or `B`, or clipped with `H W N`, reads with `closed: false`, since those operators fill, stroke or clip without closing the subpath, whether or not its last point lies on its start. A fill or a clip encloses the same area either way (ISO 32000-1:2008, 8.5.3.1); only a stroke differs.
- Paints beyond the process `k` and spot `x` forms. A gray level `v g` or `v G` reads as the process colour `0 0 0 1−v`, the black ISO 32000-1:2008, 10.3.3 gives a gray level, which the page paints in DeviceCMYK; the black is computed from the level's decimal digits and rounded to native precision as the writer rounds, and a level outside 0 to 1 raises `ParseError`. A named process colour `c m y k (name) 0 0 Xk` or `XK` reads as the process colour `c m y k`, which the page paints in DeviceCMYK without naming a colorant; what the two numbers after the name mean when either is not 0 is not known, so such a line raises `UnsupportedFeatureError`. A spot colour `c m y k r g b (name) t 1 Xx` or `XX` is a colorant the page defines with a DeviceRGB alternate made of `r g b`, which `SpotColor` cannot hold, so a path painted with it is skipped as `paint`; the same form with a flag other than 1 raises `UnsupportedFeatureError`. A colour name is a PostScript literal string whose unescaped parentheses balance, to one level of nesting, so a second paint command on the same line raises `UnsupportedFeatureError` rather than becoming part of a name.
- The names of plugin art, named appearances and guides and the source path of a raster, each one PostScript literal string whose unescaped parentheses balance, to one level of nesting; a line that holds anything after its operator raises `UnsupportedFeatureError`.
- State lines anywhere among the items: paint, overprint, fill rule, `Xy` transparency, an item-level `0 Xw`, and stroke style lines that set any of the cap `J`, join `j`, width `w`, miter limit `M` and dash `d`, which a stroked path reads as `cap`, `join`, `miterLimit` and `dash` (ISO 32000-1:2008, 8.4.3.3 to 8.4.3.6); spaces or tabs separate their operands. Each value is checked on its decimal digits, so a value that binary floating point would round into the allowed range is still refused. An empty dash array reads as `{ array: [], phase: 0 }` whatever its phase, since it paints a solid line. A cap or join style other than 0, 1 or 2, a miter limit below 1, and dash lengths that are negative or all 0 raise `ParseError`. As observed in files saved by Illustrator 28 to 31, the page strokes each such path with the cap, join, miter limit and dash read here, and leaves open the subpaths read as open.
- Compound paths whose members mix `f` and `F`, or include a group, whose paths become members; the members of a compound path must be stroked with the same width, overprint, cap, join, miter limit and dash.
- A clipping group's clipping path held as the only object of a group that is the clipping group's last object and ends with `9 () XW`, read as the clipping group's clipping path. A clipping path in a group that holds anything else, in a group that is not its clipping group's last object or has a transparency or appearance of its own, or in a group nested in such a group raises `UnsupportedFeatureError`.
- Clipping paths ended with `H W N`; art dictionaries after a clipping path and after a group's `U` or a clipping group's `Q`; `9 () XW` after `U` or `Q`; and `0 0 Xd` with `6 () XW` after them, with state lines between.
- Clipping-group opacity written as `0 a 0 2 0 Xy`, `0 0 Xd` and `6 () XW` after `Q`. When `a` differs from 1, it reads as a non-isolated group of opacity `a` around the clipping group, including when it is the last object in a layer. The page applies the opacity to a transparency form containing the clip, with Normal blending and no knockout (ISO 32000-1:2008, 11.6.6). Both model groups count toward the nesting limit. The opacity operand must be a decimal number from 0 to 1.
- An empty hidden layer that ends after `1 Xw`.
- The flag `1 Ae` before a group's `u` or a clipping group's `q`, which is read without effect: the group reads as one opened with `0 Ae`. What the flag records is not known, so `1 Ae` anywhere else raises `UnsupportedFeatureError`.
- Rasters without the `%AI17_Begin_Content_if_version_gt:24 17` block, or with another resolution on its `Xr` line, which records the resolution while the matrix places the pixels; spot rasters whose placement line gives kind 2 rather than 3; and the alpha-is-shape line `0 1 0 0 1 Xy` before a raster, which paints as the neutral line does outside a knockout group (ISO 32000-1:2008, 11.6.4.3).

A state line sets its value until another line changes it. Groups and compound paths keep the last state their items set. A clipping group's `Q` keeps the last fill rule. If the paint, stroke or transparency state at `q` differs from what its items last set, the affected value is ambiguous until another state line sets it. The neutral `0 1 0 0 0 Xy` first set inside a clipping group stays in effect after `Q` when there was no earlier transparency to restore. Subsequent clipped artwork on the page uses Normal blending and full alpha in that case. Using any other unset or ambiguous state raises `UnsupportedFeatureError`. A path that is only stroked needs no fill rule. The members of a compound path must be painted with the same paints, fill rule and lock, and a spot raster is read when the fill in effect before it is its colorant at full tint. The page draws a spot raster with overprint when the fill overprint in effect before it is `1 O`, so such a raster is skipped as `raster-overprint`; a CMYK raster, before which neither those files nor this package write an overprint line, knocks out whatever overprint an earlier path set.

A transparency line other than the neutral `0 1 0 0 0 Xy` applies to the next path object or raster. One that another transparency line replaces, or the layer's `LB` ends, before any such object raises `UnsupportedFeatureError`; an object's own line, followed by `0 0 Xd`, replaces none, as does one after a group's `U` or a clipping group's `Q` that no `0 0 Xd` follows, which may belong to the object before it or to the one after it.

Other grammar raises one of the errors below, among it native data without `%%EndSetup` before its first layer, a line other than a comment between `%%EndSetup` and `%%PageTrailer` outside every layer, RGB paints `Xa` and `XA`, a spot raster without its colorant in effect as the fill, and a clipping path inside a group other than the one above; the container of any such file is still read. Native lines may end with CR or with CR LF, and a raster saved without an alpha plane reads back with every alpha byte 255. The reader raises the following errors.

| Error                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ValidationError`           | The PDF has no page, or its first page has no Illustrator page-piece data or no `AIPDFPrivateData<n>` or `AIPrivateData<n>` block, or native data with several artboards has another number of pages, with reason `illustrator-page-count`, or a page of another size than its artboard, with reason `illustrator-page-size`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `IllustratorContainerError` | A `ParseError` whose `containerReason` is `stream-type` for a private-data entry whose value is not a stream, `block-spelling` if the blocks mix the `AIPDFPrivateData` and `AIPrivateData` spellings, `block-reference` if two block keys name one stream object, or `block-numbering` if `NumBlock` is present and the keys are repeated or do not run exactly from 1 through `NumBlock`. The block keys are checked before any block is read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ParseError`                | A container object is missing or has the wrong type, the page date is not a PDF date, or the native data has a line without its closing CR, truncated raster data, a raster whose colour plane does not hold one byte for each component of each pixel, a gray level or clipping group opacity outside 0 to 1, a line cap or join style other than 0, 1 or 2, a miter limit below 1, dash lengths that are negative or all 0, or a malformed number or string. A malformed stream filter chain or decoder parameter carries reason `stream-filter`. When a stream filter reports malformed encoded data, `offset` is relative to that filter's input. For malformed wrapped zlib data and a truncated Zstandard frame header, `offset` is relative to the joined blocks. For native data, `offset` is relative to the decompressed native data.                                                                                                                         |
| `UnsupportedFeatureError`   | Neither block 1 nor block 2 starts with `%AI24_ZStandard_Data` or `%AI12_CompressedData`, a private-data stream uses an image filter, an unknown filter, an unsupported predictor or Crypt requiring decryption (reason `stream-filter`), a private-data stream names an external file (reason `external-stream`), or the native data uses grammar the reader does not support, such as sublayers or RGB paints; for a native line the reader rejects, the message gives its byte offset. One refusal of grammar the reader cannot read carries a `reason`: `native-raster-format` for binary data the reader cannot size, which is a raster that is not 8 bits per component or `%%BeginData` after a line other than a raster size line, and for a raster whose size line gives another pixel size or component count than its placement and colour space. Under `unsupportedContent: 'refuse'`, content of a skipped kind raises it with the reason `native-<kind>`. |
| `InvalidArgumentError`      | `options.zstandard` is not a function, or it returns something other than a `Uint8Array`, or `options.maxNativeBytes` is not a non-negative safe integer (at most 2^53 − 1), or `options.unsupportedContent` is neither `'skip'` nor `'refuse'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ResourceLimitError`        | Reason `max-native-bytes` reports a native payload larger than `options.maxNativeBytes` or private-data blocks that exceed their shared limit of `options.maxNativeBytes` plus 1 MiB. The same reason applies if `AIMetaData` exceeds its separate limit. Reason `max-processed-bytes` reports exhaustion of core's budget for one PDF operation, including raw stream bytes, filter output and PDF syntax. The budget is the larger of 1 GiB and 64 times the PDF's size. Other [core PDF parsing limits](../core/README.md#document-parsing-limits) retain their reasons, including `max-decoded-bytes` for object streams and `stream-resolution-depth` for nested resolution. Reason `native-group-depth` reports native or recovered groups and clipping groups nested deeper than 128 levels. Reason `native-artboard-count` reports more than 1000 artboards.                                                                                                    |

When clipping group opacity adds a level that exceeds the limit, `offset` gives the first line of the offending group in the native data.

An error the decoder itself throws reaches the caller unchanged.

### Skipped content

Native content that `IllustratorDocument` cannot hold is left out of `document` and counted in `skipped`, by default, or refused when `unsupportedContent` is `'refuse'`. Nothing is left out without a count, and content the reader does not recognise is still refused. These are the kinds, with the grammar of files saved by Illustrator 28 to 31 each covers:

| Kind                  | Left out                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `text`                | A text object: `/AI11Text :`, entry lines through `;`, an empty line, and the art dictionaries and appearance lines after them. The story lies in the document's text data, outside the layers.                                                                                                                                                              |
| `plugin-art`          | Plugin art: `0 Ae`, `(name) a b c XP`, and the art dictionaries and appearance lines after it, with the source art and drawn art before it when it is kept with its source art, as below.                                                                                                                                                                    |
| `guide`               | A path ended with `(op) *`.                                                                                                                                                                                                                                                                                                                                  |
| `unpainted-path`      | A path ended with `n`, `N` or `H` alone, which neither paints nor clips.                                                                                                                                                                                                                                                                                     |
| `hidden-object`       | An object, group or clipping group that starts after an item-level `1 Xw` and before the next `0 Xw`.                                                                                                                                                                                                                                                        |
| `object-transparency` | A painted path or a raster under an `Xy` line other than the neutral `0 1 0 0 0 Xy` (and, for a raster, the alpha-is-shape `0 1 0 0 1 Xy`), a group whose transparency line after `U` has a blending mode or knockout, a clipping group with an unsupported transparency, or a clipping group with opacity that holds only its clipping path.                |
| `appearance`          | An object followed by a named appearance `n (name) XW`, with only art dictionaries between, or a group or clipping group whose `0 0 Xd` is followed by one; an object with an effect, written as a group holding the art the effect draws, its source art commented out with `%_`, and `1 (name) XW`, is one.                                                |
| `paint`               | A path filled or stroked with a spot colour whose alternate is RGB, `c m y k r g b (name) t 1 Xx` or `XX`. A paint line sets the paint whether or not a path uses it, so a path that fills with another paint while this one is the stroke paint, or the reverse, is read when it paints only with the other.                                                |
| `point-path`          | A path whose subpath is a single point, a move with no segment, or a compound path or clipping group with such a member or clipping path. ISO 32000-1:2008, 8.5.3.2 paints nothing for an open point and a dot only under round caps for a closed one, which Ghostscript draws and MuPDF and poppler do not, and the model has no subpath without a segment. |
| `filled-clip`         | A clipping group whose clipping path, or every member of whose compound clipping path, also fills, ended with `h W f`. A clipping group in the model has no fill, so it is left out whole.                                                                                                                                                                   |
| `raster-colour`       | A raster in a named process colour, `1 [c m y k /DeviceCMYK (name) /Process] XC`.                                                                                                                                                                                                                                                                            |
| `raster-overprint`    | A spot raster after a fill overprint line `1 O`, which the page draws with overprint.                                                                                                                                                                                                                                                                        |
| `raster-transform`    | A mirrored, rotated or skewed raster: its placement matrix has a scale that is not above 0 or a rotation or skew that is not 0.                                                                                                                                                                                                                              |
| `emptied-group`       | A group or clipping group all of whose items were left out, since a group needs an item and the writer puts one before every clipping path. Its items stay counted under their kinds. A group with no items in the native data is read as one, and an emptied group followed by a named appearance counts once, as an `appearance`.                          |

Plugin art kept with its source art is one object made of exactly these lines: the source art commented out with `%_` as a group, from `%_0 Ae` and `%_u` to `%_U` and `%_9 () XW`; the `A`, `Ap` and `Xw` lines of the drawn art; a group, from `0 Ae` and `u` to `U`, its art dictionaries and `9 () XW`, holding the art the plugin draws, whose state lines set state as kept art's do; then `0 Ae`, the plugin line, its art dictionaries and `9 () XW`. When that group holds only a clipping path that is the last object of its clipping group, the whole clipping group is left out, since a clipping path is never left out alone. It is hidden when it starts after `1 Xw`, whatever `Xw` lines stand inside it. Nothing inside the drawn art is counted, or refused under `unsupportedContent: 'refuse'`, under a kind of its own, and the whole is refused only once its plugin line has been read. Commented-out art that matches neither this form nor an effect's raises `UnsupportedFeatureError`, as does any other line in place of one of these.

Compound clipping path members that fill under different paints, overprints, transparencies, fill rules or locks, a clipping path ended with `H W F`, and one that also strokes raise `UnsupportedFeatureError`.

`skipped` has one entry per kind, ordered by `firstOffset`, the byte offset in `native` of the first line of the first construct of that kind left out. `count` counts constructs left out whole: a group, clipping group or compound path left out counts once, and what it holds is not counted. Its length is bounded by the number of kinds, whatever the number of constructs, and it is empty for this package's output. An object that is several kinds at once counts once, under the kind the reader meets first: hidden before anything else, then in the order of its lines, so a raster in a process colour that is also mirrored is `raster-colour`.

A construct left out is still read through, so every state line in it sets or invalidates the state of its layer exactly as it would if the construct were kept: a hidden path that sets a paint leaves that paint in effect after it, and a clipping group left out for an unsupported transparency can still leave state ambiguous after `Q`. The lines an effect's source art comments out with `%_` set nothing. A refusal inside a construct still refuses, and comes before the construct is left out: how a hidden or transformed object is drawn, whether compound members are drawn alike and whether a spot raster's colorant is the fill in effect are checked first, and a value the state leaves unset or ambiguous is refused before the reader looks at what it is. A clipping path is never left out alone: a hidden clipping path, or a compound clipping path with a member that is a guide, unpainted or hidden, leaves its whole clipping group out under that kind. A member of a compound path is never left out alone either: the whole compound path is. A named appearance on a clipping path, a named appearance, or a `%_` line that is not plugin art's source art, that follows no object in its group or follows a state line, a second named appearance, and an unsupported transparency line after `Q` or `U`, that no object follows before the layer's `LB` and that an object, read or left out, precedes in the layer, which may be the layer's opacity rather than the object's, whatever appearance line follows it, raise `UnsupportedFeatureError` without a reason. When no object precedes it either, the group or clipping group is its layer's only object, which paints alike under either reading, and it is left out as `object-transparency`. Every path of a group hidden by a `1 Xw` before it is hidden, whatever `Xw` lines stand inside the group, so a compound path with such a member group is left out whole. A path hidden by a `1 Xw` between its anchor count and its first point is hidden too, as a lock line there locks it.

Under `unsupportedContent: 'refuse'`, the first construct of any of these kinds raises `UnsupportedFeatureError` whose `reason` is `native-` followed by its kind, such as `native-text`, and whose message gives the byte offset of its first line. The construct named is the first the reader finds, so a group with a named appearance that holds text is refused as `native-text`, while the default counts it once as `appearance`.

## Checked structure

The reference structure was recorded from PDFs saved by Illustrator 30.8.2 with “Preserve Illustrator Editing Capabilities” at Acrobat 4 and Acrobat 8 compatibility. Local structural comparisons cover private-data key sets and versions, 65,536-byte chunking, equal page and application dates, the Zstandard frame header and window, cropmarks, layer and raster counts, path and group operator counts, and layer and object lock fields. `readIllustratorPdf` also reconstructs supported layer artwork from three 30.8.2 saves; writing and reading that artwork again preserves its normalized structure and raster color and alpha bytes. Package-generated PDFs are checked for those container fields, artboard declarations under both native origins, native layer/path/clip/raster round trips, fixed-point numbers without exponent form, and visible separations rendered at 72 dpi. A 10 MB mixed raster payload was decoded byte-for-byte by two independent Zstandard decoders.

Compound paths occur in those saves only in symbol and brush-pattern definitions, not in layer artwork, and a save that has them has eighteen. Each opens with `0 Ae` and `*u` and closes with `*U`; between them every subpath is its own path object with its own anchor count and paint operator, and the paint state is written on the first object only. One of them, which also nests groups and carries a compound-shape art dictionary, has `1 XR` in that paint state; every other `XR` in the saves is `0 XR`. The package writes compound paths in that grammar. Package-generated compound paths and compound clips round-trip through `readIllustratorPdf` under both fill rules, and Ghostscript renders the even-odd hole of a compound fill and a compound clip, and the filled middle of a nonzero compound clip, at 72 dpi.

In Illustrator 30.8.2, package output opened as editable layers with the artboard in view, and View → Fit Artboard in Window fitted the artboard. The Design, White and Primer rasters kept their soft alpha edges. Files using Zstandard frames with a content size or raw blocks, and files written with either `nativeOrigin`, opened with the same editable artwork. When the page and application `/LastModified` dates differed, Illustrator offered to keep editing or accept changes; accepting changes imported the visible page with the White and Primer spot plates intact as Separation images with soft masks. Illustrator 30.8.2 rejected `%AI12_CompressedData` and imported only the visible page.

## Supported features and limits

- CMYK documents, bleed, visible and hidden layers, layer and group opacity, layer and object locks, closed filled or stroked paths, spot colors and tints, overprint, clipping groups, and CMYK or spot rasters with alpha are supported.
- `info` writes a document information dictionary with an agreeing XMP packet; its `modificationDate` defaults to the model's `lastModified`, and without `info` the PDF has neither. `fractionDigits` (0 to 10, 5 by default) sets the fractional digits of the reals on the visible page, so `fractionDigits: 6` keeps a spot alternate component such as 0.960571 that the default would round to 0.96057. The native copy keeps its own fixed precision.
- The native copy's coordinate origin is selectable with `nativeOrigin`: the artboard's lower-left corner by default, or its upper-left corner. Package tests check each value's cropmarks, page origin, artboard position points, ruler origin and artwork offset, that the visible page is unchanged, and that output is deterministic.
- Layer and object locks are written in native data and round-trip through `readIllustratorPdf`. In Illustrator 30.8.2, a package-generated file with a locked layer, a locked object on an unlocked layer, and a locked hidden layer opened with those locks set, and they remained set after the file was reopened.
- A path's geometry is one or more subpaths, closed by default, with a fill rule, `'nonzero'` by default or `'evenodd'`, which decides which areas the fill and a clipping group's clip enclose; the stroke follows every subpath under either rule. On the visible page the subpaths form one path painted with `f`, `f*`, `S`, `B` or `B*` or clipped with `W` or `W*`. In the native copy, one subpath is written as an ordinary path and two or more as a compound path, so a one-member compound path cannot be expressed. Segments are lines, cubic curves, or quadratic curves, which are written as the cubic curve that traces the same points and stay exact for exact lengths.
- Compound paths and the even-odd rule in the native copy follow the grammar of compound paths in Illustrator 30.8.2 saves, but no package-generated file using them has been opened in Illustrator yet. The fill rule is written as `0 XR` or `1 XR`; those saves write `0 XR` on ordinary paths and `1 XR` only on a compound path, and reading `1` as the even-odd rule is an inference. A clipping path made of several subpaths is written as a compound path whose members each end with `h W n`, a form those saves do not contain. The path-direction operator `D` that Illustrator writes on some compound-path members is not written, so each subpath keeps the direction its points give it.
- Open subpaths (`Subpath.closed: false`) and stroke styles other than butt caps, miter joins, a miter limit of 10 and a solid line (`Stroke.cap`, `join`, `miterLimit` and `dash`) are read from files saved by Illustrator; not yet written. Their native form has not been confirmed in Illustrator, so `writeIllustratorPdf` raises `UnsupportedFeatureError` with reason `illustrator-open-path` or `illustrator-stroke-style` for a document that uses one, and writes nothing. A document that leaves these fields out or sets them to their defaults is written as before, byte for byte.
- RGB documents, text and gradients are outside `IllustratorDocument`. TypeScript rejects these fields in document literals; `UnsupportedFeatureError` rejects extra fields if they reach runtime.
- Layer names must differ from one another; two layers with the same name raise `ValidationError`. In the native copy each layer also carries an XMLUID, an XML name made from its layer name: a space becomes `_`, an underscore `_x5f_`, and any other character that cannot stand there its code point in hexadecimal between `_x` and `_`, so `Base 30%` becomes `Base_30_x25_`. Two different names can give the same XMLUID, as `A%` and `A x25 ` both give `A_x25_`. In paint order, the first such layer keeps it and each later one gets the suffix `_n_`, with the smallest n from 1 that no other layer's XMLUID uses, so those two layers get `A_x25_` and `A_x25__1_`. Reordering or renaming layers can therefore change which layer carries a suffix.
- The native copy's artboard and raster identifiers, `ArtboardUUID`, `AI24 ImageRawDataUUID` and `AI24 ImageAlphaRawDataUUID`, are name-based UUIDs (RFC 9562, 5.3), and how they are derived does not change between releases. A raster's two identifiers depend only on its colour or alpha bytes and its position in the layer tree, and the artboard's on the bytes of the native layer data, so an identifier changes only when those do.
- Spot colorants use the same name bytes in the native copy and the visible PDF. `SpotColor.name` is the decoded UTF-8 name, with a leading U+FEFF kept and invalid UTF-8 sequences, C0 controls and U+007F replaced by U+FFFD. When you supply `SpotColor.nameBytes`, `name` must match that decoding exactly. Otherwise the writer encodes `name` as UTF-8. The reader returns `nameBytes` exactly when encoding `name` as UTF-8 would change the original bytes. Distinct colorant bytes can decode to the same name. Text names must be non-empty and contain no C0 controls, U+007F or lone surrogates. Colorant names must occupy 1 to 127 bytes, contain no NUL byte, and differ from the special colorants `All` and `None`.
- The page's ArtBox and the native header's bounding boxes take each visible stroke with a width above 0 together with its miter joins, which bevel beyond the miter limit of 10, and at a corner that carries a segment of zero length, the join is taken between the segments on either side of it. A width of 0 asks for the thinnest line the device can render (ISO 32000-1:2008, 8.4.3.2), and the boxes leave that line's width out. The native header's boxes are computed from the numbers the native artwork lines store: `%%HiResBoundingBox` is rounded outward to the native precision, and each side of `%%BoundingBox` is the first whole point at or beyond both the art and `%%HiResBoundingBox` as written, so binary rounding of an edge the stored numbers put on a whole point can widen it by one point. Before it is rounded outward, each edge of `%%HiResBoundingBox` is taken to the nearest unit one digit finer than the native copy stores, on which every stored point, raster edge and stroke edge falls exactly; an edge that falls between those units, such as a miter tip or the extremum of a curve, can lie outside `%%HiResBoundingBox` by less than half of one, which is 5e-12, but not outside `%%BoundingBox`.
- Group and clipping-group nesting is limited to 128 levels; deeper artwork raises `ValidationError` when written, and native data or recovered artwork that exceeds this depth raises `ResourceLimitError` when read.
- The default Zstandard encoder uses raw literals and predefined FSE sequence tables. On two inspected 30.8.2 native payloads, its frames measured about 1.1 and 1.3 times the size of Illustrator's frames. A caller-supplied compressor must return a `Uint8Array`, and any other value raises `InvalidArgumentError`; its frame header is normalized, and compressed payload corruption is not detected by this package.

Licensed under MIT OR Apache-2.0.
