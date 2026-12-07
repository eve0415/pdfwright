# @pdfwright/core

The core package of pdfwright, a TypeScript PDF library for print production.

It runs on Node, Deno, Bun, browsers and Cloudflare Workers with a compatibility date of 2025-05-05 or later, and relies on globals available from that date, `WeakRef` among them.

The repository gate and CI use `check:runtime-types` to check core and Illustrator sources separately against `lib.dom` and `@cloudflare/workers-types`.

Install with `pnpm add @pdfwright/core`.

Type-checking against this package’s declarations requires TypeScript 5.7 or newer.

See the [repository README](https://github.com/eve0415/pdfwright#readme) for usage and API details.

## Text reading order

Pass glyphs from `extractText` to `groupGlyphs(glyphs, layout)` to get one group per row or right-to-left column, or one group in content order. Empty input returns no groups. `orderGlyphs(glyphs, layout)` flattens those groups. See [Text](https://github.com/eve0415/pdfwright/blob/main/docs/inspecting.md#text) for the layout rules.

## Page boxes

`LoadedPage.boxes()` and `LoadedPage.box(name)` return fresh box objects, rectangle arrays and ancestor references. Changing a returned value does not change another returned box or the document; use `setBox` to edit a page boundary.

`LoadedPage.reference` is a copy of the page's indirect reference. `LoadedPage.resources()`, `LoadedPage.lastModified()` and `LoadedPage.pieceInfo()` return copies of the values they read, including the bytes of any stream they return.

## Saving a created document

`SavedPdf.toBytes()` joins the output into a fresh `Uint8Array<ArrayBuffer>`. Pass it directly to a `Response` or `Blob`, or to an API that takes a `BufferSource`. Buffered and streamed saves both use this return type.

`save({ objectStreams: 'generate' })` packs eligible objects such as the page tree, pages and font dictionaries in ascending object number. Each object stream holds up to 100 members and up to 65,536 bytes of member data, including separators, within the reader's defaults of 100,000 members and 16 MiB of decoded stream data. Streams, the catalog, the Info dictionary, objects named by any stream's indirect Length, objects with nonzero generations, bare references, nulls, values that contain invalid tokens, values nested more than 100 levels and values larger than 65,536 bytes stay top-level.

Both modes write a PDF 1.7 header. The packed layout uses a Flate-compressed cross-reference stream with the PNG Up predictor. The writer only uses this layout if the highest object number, including the cross-reference stream itself, is at most one third of the final file length in bytes, rounded down. `'generate'` reduces the size of documents with many small objects and can make very small files slightly larger. For example, one page with one path grows from 718 to 799 bytes.

Calling `save()` or `save(undefined)` defaults to `objectStreams: 'preserve'`, which writes a classic cross-reference table with every object top-level. As with other options objects, only recognised keys are read. A non-object argument, including `null`, throws `InvalidArgumentError` with reason `invalid-save-options`. An unsupported `objectStreams` value throws the same error class with reason `invalid-object-stream-mode`.

Both modes use the same trailer `ID` when `fileIdentifier` is supplied or an XMP packet is written. The XMP identifier is derived from the objects before packing so it can be used in the packet and the trailer. In other cases the identifier hashes the serialized body and trailer fields, so it depends on the layout written. Repeated saves with the same options produce the same bytes. `toStream()` reads the saved chunks. Each span of segmented stream data is emitted as its own chunk, and a contiguous stream of 16,384 bytes or more remains a view of its stored array.

`OUTPUT_REVISION` tracks changes to written bytes across releases. See [Output revisions](https://github.com/eve0415/pdfwright/blob/main/docs/writing.md#output-revisions) for the cross-runtime guarantee.

## Writing images

`document.image(options)` accepts raw `ImageOptions`: positive integer `width` and `height`, `samples`, and either an 8-bit `colorSpace` (`'DeviceGray'`, `'DeviceRGB'`, `'DeviceCMYK'` or a Separation from this document) or `'ImageMask'` with `bitsPerComponent: 1`.
Eight-bit samples have one byte per component, in pixel order; a stencil packs each row into `Math.ceil(width / 8)` bytes.
An optional `softMask: { width, height, samples }` has one gray byte per pixel and its own dimensions.
Image and soft-mask samples accept `Uint8Array` and `Uint8ClampedArray`; other array types throw `InvalidArgumentError` with reason `invalid-stream-data`.
Invalid dimensions, sample lengths or bit depths throw `ValidationError` without a reason.

Raw images and their soft masks are Flate-compressed during `document.image`, once, and every save reuses those encoded bytes.
Registration does this work in created and loaded documents even when the image is never drawn or the document is never saved.
To share the same encoding across documents, call `prepareImage` once and attach its `PreparedImage` with `document.image({ source, colorSpace })`:

```ts
import { createDocument, prepareImage, pt, rect } from '@pdfwright/core';

const source = prepareImage({
  width: 2,
  height: 1,
  components: 3,
  bitsPerComponent: 8,
  samples: Uint8Array.of(255, 0, 0, 0, 128, 255),
});
const documents = [createDocument(), createDocument()];
for (const document of documents) {
  const image = document.image({ source, colorSpace: 'DeviceRGB' });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    content.image(image, [100, 0, 0, 50, 0, 0]);
  });
}
const saved = documents.map(document => document.save());
```

`PrepareImageOptions` takes the same dimensions, raw samples and optional raw soft mask, with `components` instead of `colorSpace`: 1 for gray or Separation, 3 for RGB, 4 for CMYK, and 1 for a 1-bit stencil.
Attaching requires a matching colour space and bit depth; a mismatch, a forged source handle or a Separation from another document throws `ValidationError` without a reason.
Supplying raw or encoded image fields alongside a prepared source throws `InvalidArgumentError` with reason `invalid-image-options`.
The returned `PdfImage` belongs to the attaching document; the prepared source can be shared by created and loaded documents, including different documents' Separations.
Attaching the same source with the same colour space in one document returns the same `PdfImage` and uses one image XObject.

Encoded data goes through `prepareFlateImage` for a zlib stream and `prepareJpegImage` for a JPEG, each returning the same `PreparedImage`, with `bytes` below holding the complete zlib stream:

```ts
import { createDocument, prepareFlateImage } from '@pdfwright/core';

const source = prepareFlateImage(
  {
    width: 2480,
    height: 3508,
    components: 4,
    bitsPerComponent: 8,
    data: bytes,
  },
  { maxDecodedBytes: 64 * 1024 * 1024 },
);
const document = createDocument();
const image = document.image({ source, colorSpace: 'DeviceCMYK' });
```

`prepareFlateImage` takes `{ width, height, components, bitsPerComponent, data, decodeParms?, softMask? }`, and `prepareJpegImage` the same with `bitsPerComponent: 8` and no `decodeParms`; the function names the image's filter, so a `filter` or `samples` field on the image throws `InvalidArgumentError` with reason `invalid-image-options`.
The soft mask of either is an `ImageInput`: `{ samples }`, `{ data, filter: 'FlateDecode', decodeParms? }` or `{ data, filter: 'DCTDecode' }`, with its own `width` and `height`.
Encoded `data` must be a `Uint8Array`; raw samples also accept `Uint8ClampedArray`.
Raw and encoded fields cannot be combined, even when a field is `undefined` (`InvalidArgumentError`, `invalid-image-options`).
`prepareImage` and `document.image` accept raw samples only, for the image and its soft mask; encoded data there throws `InvalidArgumentError` with reason `invalid-image-options`.
A consumer that only imports `createDocument`, `loadDocument` or `prepareImage` does not bundle JPEG decoding or encoded image validation; one that imports `prepareFlateImage` or `prepareJpegImage` bundles both, since either accepts a Flate or JPEG soft mask.

Flate data is inflated once during preparation, checked for a complete zlib wrapper and checksum, and required to fill exactly the declared byte-aligned rows, including packed 1-bit stencils.
Its Huffman codes must be ones zlib's inflate accepts (RFC 1951, 3.2.2 and 3.2.7): each complete, except that a literal/length or distance code may be a single one-bit code and a distance code may have no codes. A stream with any other incomplete code is refused with `invalid-image-data`, because PDF readers built on zlib cannot inflate it, although `inflateZlib` and the reading of loaded documents decode it as long as it uses only assigned codes.
`ImageDecodeParms` uses `predictor`, `colors`, `bitsPerComponent` and `columns`, with PDF defaults 1, 1, 8 and 1.
Predictor 1 leaves the samples unchanged; 2 reverses TIFF horizontal differences; 10 to 15 use PNG row tags 0–4, including the per-row selection of predictor 15 (ISO 32000-1:2008, 7.4.4.4, Table 10).
All other predictor values are refused with `invalid-image-data`.
For prediction, the components, bit depth and columns must equal the image's layout, and every row must be complete, including its PNG tag.
The same rules apply to a mask's own dimensions and one 8-bit component.

JPEG preparation reads the headers and decodes the scans once to check entropy data, at eighth scale for sequential frames and full scale for progressive frames, whose AC codes are not checked at eighth scale.
The rows that decode yields, width × height × components bytes at that scale, are checked against what is left of `maxProcessedBytes` before any scan is decoded, so a JPEG whose output cannot fit is refused with `max-processed-bytes` before its coefficient buffer is allocated.
It accepts 8-bit sequential and progressive frames and checks the frame dimensions and component count: 1 for gray or Separation, 3 for RGB and 4 for CMYK (ISO 32000-1:2008, 7.4.8 and 8.9.5.1).
Drawing a progressive JPEG in a loaded file that declares less than PDF 1.3 raises the catalog `/Version` to `/1.4` on save and reports a `version-raised` warning.
A JPEG cannot be a 1-bit stencil.
Four-component JPEGs with Adobe APP14 get `/Decode [1 0 1 0 1 0 1 0]`, following the reader's `invertedCmyk` hint; other JPEGs keep their normal decode range.
DNL segments are refused with `image-jpeg-dnl`, including a DNL that replaces a nonzero SOF height, because PDF readers do not consistently support them.
Three-component JPEGs labelled R, G, B without Adobe APP14 are refused with `image-jpeg-color-transform`: PDF readers disagree on their colour transform even with an explicit `/ColorTransform`.
Four-component JPEGs whose Adobe APP14 transform is 1, the three-component YCbCr transform, are refused with `image-jpeg-color-transform`, because libjpeg warns about it and `qpdf --check` reports the warning as damaged data; transforms 0 and 2 (YCCK) are accepted.
Re-encode these JPEGs, or supply decoded samples with the intended colour transform instead.
Frames wider or taller than 65,500 pixels are refused with `image-jpeg-dimensions`: T.81 allows 65,535, but libjpeg, which many PDF readers use, decodes at most 65,500.
Sampling factors that do not divide the frame's largest factor in the same direction, such as 3 × 1, 2 × 1 and 1 × 1, are refused with `image-jpeg-sampling`, because libjpeg upsamples only by whole ratios.
A JFIF APP0 segment of a major version other than 1, anywhere in the file, is refused with `image-jpeg-jfif-version`, because libjpeg warns about it as it does about the Adobe transform above.
`decodeJpeg` still decodes the JPEGs refused here, so decoded samples remain an option.
Bytes after the first EOI marker, including a second JPEG, are refused with `image-jpeg-trailing-data`.
EXIF orientation and embedded ICC profiles are ignored when writing a JPEG image: apply orientation and colour conversion before preparation if needed.
APP segments are retained and count against the processed-bytes budget.

For JPEGs from a trusted source, `prepareJpegImage(options, { validateJpeg: false })` skips the scan decode; the default is `true`.
Headers, layout, dimensions, DNL, component labels, colour transforms, JFIF versions, sampling factors and trailing bytes are still checked.
With validation disabled, entropy data that does not match its tables can produce a PDF that readers cannot decode correctly.

`prepareFlateImage(options, limits)` and `prepareJpegImage(options, limits)` set validation limits independently of the document that later attaches the source.
`maxDecodedBytes` defaults to 16 MiB per encoded image or mask, measured at the declared full size; raise it for larger images, as in the A4 300 dpi CMYK example above (34,799,360 decoded bytes).
`maxProcessedBytes` defaults to 1 GiB across image and mask and counts encoded bytes once before copying, inflated bytes including PNG row tags, predictor output bytes and rows produced by JPEG validation.
Both must be non-negative safe integers; exceeding them throws `ResourceLimitError` with reason `max-decoded-bytes` or `max-processed-bytes`.
JPEG validation also accepts `maxRowBytes` (4 MiB), `maxCoefficientBytes` (32 MiB), `maxScans` (500) and `maxDecodeSteps` (16 steps per coefficient plus 65,536 for sequential frames, 96 per coefficient for progressive frames), as documented under image decoding limits below.
These JPEG limits must be positive safe integers, checked for Flate input too, and an invalid one throws `InvalidArgumentError` with reason `invalid-image-options`; exceeding one keeps its existing `ResourceLimitError` reason. An absent or `null` limit, here and for `validateJpeg`, `maxDecodedBytes` and `maxProcessedBytes`, takes its default.
`maxCoefficientBytes` applies to the buffer the validation decode actually allocates; header-only reading allocates no coefficient buffer and does not enforce that limit.
For an A4 300 dpi progressive CMYK JPEG without subsampling, both `maxDecodedBytes: 64 * 1024 * 1024` and `maxCoefficientBytes: 128 * 1024 * 1024` allow validation.
That validation holds the whole coefficient buffer: a 2,480 by 3,508 progressive CMYK JPEG needs about 70 MB of coefficients and about 100 MB in all, so in a runtime with less memory the choice is a lower `maxCoefficientBytes`, which refuses such a file, or `validateJpeg: false` for a trusted one.
Raw sample compression and attachment of an already validated source do not spend the validation budget.

Encoded length mismatches throw `InvalidArgumentError` with reason `image-data-length`, predictor layout mismatches use `image-predictor-layout`, and JPEG frame mismatches use `image-jpeg-layout`.
Malformed or unsupported encoded data uses `invalid-image-data`.

Encoded arrays are copied before validation, and decode parameters are snapshotted.
The copied stream bytes are written unchanged, without recompression; validation never runs again on attachment or save.
The caller can change or release the input after preparation, just as with raw samples.
During Flate validation the encoded copy, inflater scratch and decoded output coexist; predictor reversal may also allocate an output array, all released when validation finishes.
JPEG validation holds one MCU row at a time, plus coefficients for progressive frames or sequential frames coded in several scans; these buffers are released before preparation returns.

Encoding reads the caller's arrays synchronously without retaining or copying the raw samples.
During encoding, the input, compression scratch and encoded output coexist; after the call returns, the library keeps only the encoded image and soft-mask arrays plus their dimensions and component layout.
The caller can then change or release the input arrays.
Every save and every document that attaches a prepared source uses the same encoded arrays.
Save chunks containing contiguous stream data of at least 16,384 bytes borrow those arrays, as do stream spans returned by `encodedStream` for an appended image.
Keep returned chunks and spans unchanged and their buffers attached.
Transferring a shared image buffer makes subsequent saves that write it throw `InvalidArgumentError` with reason `detached-input`, including saves from other documents that attached the source.
Use `toBytes()` for an independent copy.

## Placing a PDF page

Use `placePage` to copy a loaded page's artwork and resources into a form, then draw it with `content.form`. The form occupies `[0, 0, width, height]` in PDF points after the source page's rotation and UserUnit. The placement matrix applies in the target's user space under the current transform and clip. The draw starts the form with page-initial colours, line, text and transparency settings and restores the surrounding graphics state afterwards.

The form inherits device settings such as stroke adjustment, smoothness, flatness, halftone and transfer from the caller.

A placement reads only the chosen box, the MediaBox it is intersected with, and the boxes the chosen box defaults to: the CropBox for a box the page does not set itself, which defaults to the MediaBox (ISO 32000-1:2008, 7.7.3.3, Table 30). It also reads Rotate and UserUnit. A malformed box outside that set is not read and does not fail the placement, and `placement` reports no warning for it. A malformed box that is read throws `ParseError`.

Resource names such as `/FT`, `/T` and `/Kids` are preserved in the category dictionaries of page, form XObject, tiling pattern and Type 3 font resources. Elsewhere, the copy leaves out dictionaries with `/FT` equal to `/Btn`, `/Tx`, `/Ch` or `/Sig`, and dictionaries without `/FT` that have a string `/T` and either `/Kids` or `/Parent`. An `/FT` entry that resolves to null counts as absent. The copy identifies those shapes from the dictionaries the artwork reaches.

```ts
import { createDocument, loadDocument, placePage, pt, rect } from '@pdfwright/core';

const source = loadDocument(sourceBytes);
const target = createDocument();
const form = placePage(target, source, 0, { box: 'TrimBox' });
const page = target.addPage({ mediaBox: rect(pt(0), pt(0), pt(form.width + 20), pt(form.height + 20)) });
page.draw(content => {
  content.form(form, [1, 0, 0, 1, 10, 10]);
});
const pdf = target.save();
```

A loaded target uses `target.page(index).appendContent` to draw the form. The target may be the source document. A form belongs to its target, where later placements can reuse unchanged copied objects.

| Option              | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `box`               | `CropBox` by default. `MediaBox`, `BleedBox`, `TrimBox` and `ArtBox` are also accepted. The chosen boundary is intersected with MediaBox.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `group`             | `isolated` by default. It isolates transparency from the target backdrop and keeps the source group's blending colour space and knockout setting. `as-page` copies the Group unchanged, so a non-isolated form blends with the target backdrop.                                                                                                                                                                                                                                                                                                                                                          |
| `optionalContent`   | `merge` by default. Carries the source default layer configuration for the groups the form reaches. `refuse` rejects a page with a registered optional content group or a membership dictionary in its copied artwork or resources.                                                                                                                                                                                                                                                                                                                                                                      |
| `streamData`        | `view` by default. Changing the source input bytes after placement can change what the target saves, so keep those bytes unchanged while using the target. `copy` gives the target its own stream bytes. One content stream keeps its encoding. Multiple content streams are decoded, joined and compressed together under the source's `maxDecodedBytes` limit.                                                                                                                                                                                                                                         |
| `maxCopiedObjects`  | Up to 1,000,000 new objects by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `maxCopiedBytes`    | Estimated heap bytes for newly copied objects and direct roots. The default is the greater of 1 GiB and the source file length.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `report`            | Every field is true by default. Setting `outputIntents`, `printableAnnotations`, `alternateConfigurations` or `resources` to false leaves that field out of `placement` and skips the source reads only it needs: the catalog's OutputIntents array and each intent it lists, the page's Annots array and each annotation, the OCProperties Configs array, and the Resources of every page of the source. A field left out is absent, not empty. `leftBehind.sourceHasStructureTree` is a key test on the catalog the copy reads anyway and has no setting. Any other key throws `InvalidArgumentError`. |
| `maxStructureBytes` | Bytes, counted as `maxProcessedBytes` counts them, that the call processes reading source objects it does not copy. The default is the source's `maxProcessedBytes`.                                                                                                                                                                                                                                                                                                                                                                                                                                     |

On the first draw into a loaded target, or on save for a created target, the form's registered groups are added to the target catalog's `OCProperties`. The target keeps its default configuration and its existing groups' states. New groups get explicit `ON` or `OFF` entries, including when the target specifies `BaseState /OFF` or `/Unchanged`. The merge carries usage applications for View, Print and Export, locked groups and radio groups restricted to placed layers. A new default configuration lists the placed groups in source catalog order. An existing default configuration appends them to its `Order` array if it has one. Membership policies and visibility expressions keep their group references through the copy. Placement into the same document uses its original registered groups. Each target alternate configuration gets the same explicit states and appends the placed groups to its `Order` array if it has one. The alternate configuration keeps its own usage applications, locked groups and radio groups. Placement uses the source's default configuration (ISO 32000-1:2008, 8.11.4.3), so a reader displaying the source by an alternate configuration will show the placement by the default configuration.

A placed group can gain an indirect `/Usage` dictionary when its dictionary equals another registered group. The new reference lets readers that compare group dictionaries by value distinguish the groups. The dictionary retains the group's usage entries and is empty if the group had none.

`maxStructureBytes` bounds the source reads that the copy caps do not count: the boxes, the page and the ancestors it inherits Resources from, an indirect Contents array, the trailer and the catalog, the page list, each object that is document structure which the copy reads and leaves behind, each read the copy makes to look through a reference, as for a Type, Subtype or font name, whatever becomes of the object it reads, the bytes around the value of each object it copies, from its cross-reference offset to its end, such as white space and comments before its header and after its value, which the copy does not hold, the indirect Length of each stream the copy reads, the object stream that holds each object it reads, a listing of the source's fonts when the target is the source, the optional content configuration the merge reads, and the reads of the report fields above. The configuration reader counts the bytes it parses here, and the entries it visits stay bounded by `optional-content-entries`. Past it the call throws `ResourceLimitError` with reason `max-structure-bytes`, and `placement.structureBytes` reports what the call counted. As for `maxProcessedBytes`, a parse is counted when it ends, so a refused call can have processed one object past the limit, whichever read parses it, an object stream's header included; an object the copy reaches is parsed whole before it is known to be document structure or how many bytes around its value it holds. In that object `maxObjectValues` bounds the values and `maxTokenBytes` each name, number and keyword, while its strings, white space and comments are bounded only by the length of the file. Decoding an object stream stops as soon as its output would pass the limit. A source keeps what one placement read for the next, so a later placement from the same source counts only what it reads anew. The `resources` field reads the Resources of every page of the source, so its cost grows with the page count; a caller that caps placements from long files can set `report.resources` to false. Four reads count against neither this limit nor the copy caps, only against `maxProcessedBytes`: when the page's Contents is a reference, the read that tells a stream from an array, which parses a stream once more without its data before the copy parses it and counts the bytes around its value, and so costs one more parse of that object, bounded as every parse is; on every placement the copy revisits each object an earlier placement into the same target copied, and parses it again when `parsedObjectCacheBytes` does not keep it, though it reuses the earlier copy; multiple content streams are decoded, joined and compressed under `maxDecodedBytes`, as the `streamData` option says; and finding where a copied stream whose Length is wrong ends reads the source after its data starts, each byte at most once for keywords and once for white space however many placements or calls on the document need it. Every byte the limit counts also counts against the operation's `maxProcessedBytes`, so at its default it refuses nothing that limit allows; a caller that sets the copy caps for untrusted files sets this one beside them. Inside an entry of a [budget](#one-budget-across-several-calls) on the source these reads count against the budget as well: the budget bounds them across every call in its entries, and `maxStructureBytes` bounds them in one placement. A placement made inside a call on the same source that sets its own `maxProcessedBytes`, such as from a `walkPaints` callback, counts all its work against that cap as well. Reads of a loaded target other than the source, its optional content and its fonts, count against the target's own budget, and the optional content merge on the first draw or on save is outside the call.

Placement throws `UnsupportedFeatureError` with reason `optional-content` for optional content rejected by `refuse`, an unreadable source layer configuration or a page dictionary's own `OC` entry. The reason is `optional-content-conflict` in these cases.

- The source uses optional content without a configuration, or its configuration does not list a group the page reaches.
- A source `ON` or `OFF` array has an entry other than a listed group before a listed group. Readers can stop at that entry, so one merged order cannot preserve the source state in all readers.
- The source has equal group dictionaries with different states or usage applications, and the page reaches one of those groups.
- The target catalog or optional content configuration cannot be read or merged, its default configuration uses an unknown base state, or its optional content references an absent object.
- A target configuration applies a placed group's intent differently from the source's default configuration. A new target uses the `View` intent.
- A previously registered group is placed with a different state, lock status or usage applications.
- An equal group needs to be separated but its `Usage` cannot be read as a dictionary, or the new dictionary still cannot be distinguished from another group.

External-file streams (`external-stream`) and streams whose data is generated on save (`produced-stream`) also raise `UnsupportedFeatureError`. Save and reload the source to place a page with a generated stream. Exceeding a copy limit or `maxStructureBytes` throws `ResourceLimitError`. A box with an empty intersection throws `ValidationError` with reason `page-box-empty`.

With either group option, a page whose transparency group specifies a blending colour space requires a target page with the same blending space to match its appearance. For a created target, set `group.colorSpace` in `addPage` when the source uses a device blending space.

`content.form` throws `ValidationError` with reason `foreign-form` for a form from another target, or `text-object` when drawing inside an open path or text object. A non-finite or singular matrix, including one that is singular at the written precision, throws `InvalidArgumentError` with reason `invalid-form-matrix`.

`form.placement` reports the chosen box, transparency, resources, colour space declarations, the copy counts and `structureBytes`, the bytes counted against `maxStructureBytes`. The fields the `report` option leaves out are absent. `form.placement.optionalContent` lists the names of group copies first prepared for this target, the number of reached groups hidden by the source's default configuration before usage overrides, and the number of source alternate configurations left behind. First preparation counts even if the form is never drawn. Colorant names are returned as bytes, as in `listColorants`. Annotations, document structure, source output intents and page metadata stay in the source. The copy drops XMP metadata and application data, structure links, OPI data, reference XObject targets and associated files from copied image and form XObjects. Device colour values are preserved and print in the target's output condition.

## Saving a loaded document

`save({ objectStreams: 'generate' })` writes a full rewrite even with the default `mode: 'auto'`. Explicit `mode: 'incremental'` throws `InvalidArgumentError` with reason `object-streams-incremental`. The default `objectStreams: 'preserve'` follows the requested save mode. A `mode` other than `'auto'`, `'incremental'`, `'full'` or `undefined` throws `InvalidArgumentError` with reason `invalid-save-options`.

Automatic generation checks the document's current signature state, including edits, and requires `invalidateSignatures: true` when signature protection is present. Explicit `mode: 'full'` can rewrite a signed source with either object stream mode without that acknowledgement. If an earlier edit required an incremental save to preserve signatures, any full rewrite requires `invalidateSignatures: true`.

A full rewrite writes its cross-reference stream with Flate compression and PNG Up prediction and raises a header below PDF 1.5 to 1.5 when it writes a stream. With `'generate'`, the rewrite keeps untouched object streams and packs eligible top-level objects and members of unpacked streams under the same rules as a created save, including the 100-member and 65,536-byte bounds. When the highest object number, including the new cross-reference stream, would exceed one third of the final file length in bytes, rounded down, it writes the `'preserve'` full-rewrite bytes and reports `object-streams-skipped` in `warnings`. Buffered saves still carry source views, and saves with produced streams still generate those streams on each read.

## Decoding images

JPEG rows and reassembled ICC profiles, PNG palettes and inflated ICC profiles, and the output of `pngToRgba8` each use `Uint8Array<ArrayBuffer>`. PNG samples use `Uint8Array<ArrayBuffer>` or `Uint16Array<ArrayBuffer>` according to the bit depth.

`decodeJpeg` and `decodePng` decode image files with web-standard APIs only, so the same bytes decode to the same samples in browsers, Workers, Node, Deno and Bun. Neither converts colour: each returns the file's samples together with the colour information the file carries, for the caller to apply.

### JPEG

```ts
import { decodeJpeg } from '@pdfwright/core';

const jpeg = decodeJpeg(bytes, { maxDecodedBytes: 64 * 1024 * 1024 });
const samples = new Uint8Array(jpeg.width * jpeg.height * jpeg.components);
let offset = 0;
for (const row of jpeg.rows()) {
  samples.set(row, offset);
  offset += row.length;
}
```

`decodeJpeg(data: StreamBytes, options?: DecodeJpegOptions): DecodedJpeg` reads the headers at once and decodes samples one MCU row at a time as `rows()` is iterated; each call to `rows()` decodes from the start again. It accepts a `Uint8Array` or segmented stream bytes and reads markers, metadata and scan data directly from the encoded spans. Other array-like values, including number arrays and `Uint8ClampedArray`, throw `InvalidArgumentError` with reason `invalid-stream-data`. Keep the input arrays intact and their buffers attached while the row decoder is in use. A read that reaches a detached buffer or one shrunk below its retained range throws `InvalidArgumentError` with reason `detached-input`. Both contiguous and segmented JPEG input borrow their buffers, including shared and resizable memory; growing a buffer does not extend its retained range. It reads baseline, extended sequential and progressive 8-bit Huffman JPEG (ITU-T T.81, Annexes F and G), in one, three or four components with any horizontal and vertical sampling factors from 1 to 4 that T.81 allows. Each component is upsampled to the frame's largest factors by replication: output pixel (x, y) takes the component's sample (⌊x × Hi / Hmax⌋, ⌊y × Vi / Vmax⌋). Where each factor divides the largest one, that is what libjpeg produces with fancy upsampling off (`djpeg -nosmooth`), and libjpeg's default interpolates 2:1 chroma and can differ by a few levels near colour edges; libjpeg refuses the other ratios, such as 2 under a largest factor of 3.

A DNL (Define Number of Lines) segment immediately after the first scan supplies the frame height and is mandatory when SOF specifies height 0 (T.81, B.2.5). Some viewers display JPEGs with a SOF height of 0 as blank. DNL can change a nonzero SOF height only if the SOF height also passes every applicable limit. Before reading DNL, `decodeJpeg` checks byte limits against the nonzero SOF height and uses that height to set the default step budget for the first scan. Both sequential and progressive frames support DNL. The height and memory limits are resolved before `decodeJpeg` returns. The `rows()` iterator checks that the encoded MCU rows agree with that height. A sequential frame in one scan still has `coefficientBytes: 0` because DNL adds no sample or coefficient buffer.

The components may be coded in one scan or in several, each scan holding one component or interleaving several. A sequential frame in one scan is decoded one MCU row at a time. A sequential frame in several scans, and a progressive frame, are decoded scan by scan into a buffer of quantized coefficients, 128 bytes per block of every component padded to whole MCUs, before the first row is yielded; each scan uses the Huffman tables and restart interval in effect at its SOS marker, and each component the quantization table in effect when its first scan starts (T.81, B.2.2). Application segments between scans are skipped. A component coded in no scan, a table or miscellaneous segment after the last scan, and in a sequential frame a component coded in two scans or a scan parameter other than Ss 0, Se 63, Ah 0 and Al 0, are malformed. A DC Huffman table that a scan selects, sequential or progressive, is malformed when it lists a category above 11, the largest of 8-bit samples (T.81, F.1.2.1.1 and Table F.1), even if the scan never codes it; a table no scan selects is not checked for that. Likewise a Huffman table whose code lengths oversubscribe the code tree is malformed where a scan selects it (T.81, C.2), and a table no scan selects is not checked for that, as libjpeg checks the lengths only of the tables a scan uses. A Huffman table of more than 256 values is malformed wherever it is defined, selected or not. Each value is one byte (T.81, B.2.4.2 and Table B.5), which set no limit on how many a table lists, so such a table must repeat a value; libjpeg, whose tables hold 256 values, refuses it, and the other readers checked, qpdf, MuPDF and djpeg, fail on it.

A progressive frame's scans must follow T.81's progression, and a scan that breaks it is malformed: the Ss, Se, Ah and Al ranges of Table B.3; an AC scan of one component only and a band within DC or within AC (G.1.1.1.1); a component's first DC scan before its AC scans; one first scan (Ah 0) for each coefficient of each component; each refinement with Ah equal to the Al of the scan before it for every coefficient of its band and Al one less (G.1.1.1.2); a first DC scan for every component by the end of the image; and no change to a component's quantization table between its scans (B.2.4), where redefining a table with the same values is not a change. A DC first scan needs its DC Huffman table, an AC scan its AC table, and a DC refinement neither. AC scans and refinements may be left out, so a file that ends after its DC scans decodes to the coarser image. While rows are iterated, an EOB run that continues past a restart marker or the end of its scan (G.1.2.2), a run that passes the end of its band, a refinement coefficient of a size other than 1 (G.1.2.3), and a coefficient whose value falls outside the 16-bit range of the coefficient buffer are malformed.

Pass `{ scale: 'eighth' }` to get ⌈frameWidth / 8⌉ × ⌈frameHeight / 8⌉ pixels. Each 8 × 8 block supplies one sample from its dequantized DC term divided by eight, level-shifted and clamped (T.81, A.3.3, F.2.1.4 and F.2.1.5). Component upsampling and colour conversion use the same rules at both scales. A sequential scan still reads its AC codes. A progressive frame decodes its DC first and refinement scans and walks the bytes of its AC scans. A buffered decode uses two bytes per padded block at eighth scale. The default is `scale: 'full'`.

A successful eighth-scale decode does not show that the JPEG is valid. A file that decodes at eighth scale may be refused at full scale. Both scales check progressive AC scan headers, byte stuffing, and the numbering and maximum count of restart markers. Only full scale checks the AC Huffman codes and magnitude bits, run lengths and bands, refinement sizes and coefficient ranges, EOB runs crossing a restart or scan boundary, missing or misplaced restarts, padding before restarts or at scan end, and entropy data that ends too early or has bytes after the final block. Sequential scans and progressive DC scans have the same entropy checks at both scales.

| Field                        | Contents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `width`, `height`            | The output size in pixels at the requested scale.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `byteLength`                 | Encoded bytes through the first EOI marker, excluding trailing bytes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `hasDnl`                     | Whether a DNL segment is present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `frameWidth`, `frameHeight`  | The frame size in pixels at every scale, with height resolved from DNL when present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `sofHeight`                  | The original Y value from the SOF segment, including 0, before any DNL resolution.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `frameComponents`            | Original SOF descriptors in frame order: `id` (Ci), `horizontal` (Hi), `vertical` (Vi) and `quantizationTable` (Tqi). Sampling factors remain as encoded, including for grey frames, at either output scale. Component labels do not override the PDF colour transform rules.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `scale`                      | The output scale, `'full'` or `'eighth'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `components`                 | 1, 3 or 4, the samples per pixel in each row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `colorSpace`                 | `'gray'`, `'rgb'` or `'cmyk'`. Under a nonzero colour transform, three-component YCbCr is converted to RGB and four-component YCCK to CMYK, whose C, M and Y are 255 minus the YCbCr-to-RGB result. An Adobe APP14 transform flag decides, then the `colorTransform` option, then the default of 1 for three components and 0 otherwise (ISO 32000-1, 7.4.8, Table 13).                                                                                                                                                                                                                                                                                                                                                             |
| `adobeColorTransform`        | The APP14 transform flag, or `undefined`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `unexpectedJfifMajorVersion` | The major version byte of the first JFIF APP0 segment that holds all 14 bytes of fixed fields and has a major version other than 1, counting segments between scans, or `undefined` when there is none. JFIF 1.02 is major version 1.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `invertedCmyk`               | `true` when the image has four components and an Adobe APP14 segment, the files in which Adobe applications store CMYK inverted, 0 meaning full ink. The segment carries no polarity of its own, so this is a hint, not a fact the file proves. The samples are never inverted, as libjpeg leaves them: as stored under transform 0, and from YCCK, C, M and Y are 255 minus the YCbCr-to-RGB result and K is as stored. A PDF processor renders DCTDecode DeviceCMYK samples as decoded unless the image's `/Decode` inverts them, so a caller that keeps such an image as DCT and trusts the hint gives it `/Decode [1 0 1 0 1 0 1 0]`. `false` for grey and three-component images, and for four components without the segment. |
| `iccProfile`                 | The profile reassembled from APP2 `ICC_PROFILE` segments (ICC.1, Annex B.4) in sequence-number order, as bytes, or `undefined`. A missing, repeated or inconsistent chunk throws `ParseError`, and a profile longer than `maxDecodedBytes` throws `ResourceLimitError` before it is reassembled. Pass it to `parseIccProfile` or `createColorTransform` to use it.                                                                                                                                                                                                                                                                                                                                                                  |
| `orientation`                | The Orientation value (1 to 8) from IFD0 of the first APP1 Exif segment (TIFF 6.0 structure), or `undefined`. Exif never makes a file fail: an unreadable directory, a tag of the wrong type or count, or a value outside 1 to 8 gives `undefined`. The samples are not rotated.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `progressive`                | `true` for a progressive frame (SOF2), `false` for a sequential one (SOF0 or SOF1).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `scans`                      | The number of scans in the frame.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `coefficientBytes`           | The bytes of coefficients each started `rows()` iteration allocates, 0 for a sequential frame in one scan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `rows()`                     | A generator of rows, top first, each `width × components` interleaved 8-bit samples.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### PNG

```ts
import { decodePng, pngToRgba8 } from '@pdfwright/core';

const png = decodePng(bytes, { maxDecodedBytes: 64 * 1024 * 1024 });
const rgba = pngToRgba8(png);
```

`decodePng(data: Uint8Array, options?: DecodePngOptions): DecodedPng` decodes every colour type and bit depth of PNG (W3C PNG Third Edition, which ISO/IEC 15948 standardises), PLTE and tRNS, and Adam7 interlacing. It verifies every chunk's CRC and the image data's Adler-32 check value, enforces the chunk-ordering rules for the chunks it reads, and inflates with this package's own inflater.

- `samples` holds one element per sample: rows top to bottom, pixels left to right, the channels of a pixel adjacent (grey; grey, alpha; red, green, blue; or red, green, blue, alpha). Bit depths 1 to 8 give a `Uint8Array` of unscaled values from 0 to 2^depth − 1, and bit depth 16 gives a `Uint16Array`. Indexed-colour images hold palette indices, every one of which is checked against `PLTE`. The layout is the same for interlaced files.
- `colorType` (`'gray' | 'rgb' | 'indexed' | 'gray-alpha' | 'rgba'`), `bitDepth`, `channels` and `interlaced` describe the header.
- `palette` (RGB byte triples), `paletteAlpha` (an indexed image's `tRNS` table, which may be shorter than the palette) and `transparentColor` (a grey or truecolour image's `tRNS` key, in stored sample values) describe transparency.
- `iccProfile` (`{ name, profile }`, the inflated `iCCP` profile as bytes), `srgbIntent` (the `sRGB` rendering intent), `gamma` (the `gAMA` value as stored, gamma × 100,000) and `chromaticities` (the eight `cHRM` values as stored, × 100,000) are passed through as data and never applied.

`pngToRgba8(png: DecodedPng): Uint8Array` converts a decoded PNG to 8-bit RGBA with straight (unassociated) alpha, four bytes per pixel. 1-, 2- and 4-bit samples are scaled exactly (× 255, × 85, × 17), 16-bit samples are reduced to their high byte (`v >> 8`, which can differ by one from the rounding PNG Third Edition, 13.12 describes), palette entries and `tRNS` supply colour and alpha, and a colour key is matched at the stored sample depth.

An unknown ancillary chunk and bytes after `IEND` are ignored.

### Errors and limits

| Condition                                                                    | Error                     | Reason                                                                                                   |
| ---------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------- |
| The file ends early                                                          | `ParseError`              | `'image-truncated'`                                                                                      |
| A PNG chunk CRC does not match                                               | `ParseError`              | `'image-crc-mismatch'`                                                                                   |
| A zlib Adler-32 check value in a PNG does not match                          | `ParseError`              | `'image-checksum-mismatch'`                                                                              |
| Any other malformed structure, value or chunk order                          | `ParseError`              | `'image-invalid'`                                                                                        |
| Lossless, arithmetic-coded, 12-bit, hierarchical or other JPEG process       | `UnsupportedFeatureError` | `'jpeg-lossless'`, `'jpeg-arithmetic'`, `'jpeg-12-bit'`, `'jpeg-process'`                                |
| A JPEG frame of 2 or more than 4 components                                  | `UnsupportedFeatureError` | `'jpeg-components'`                                                                                      |
| An Adobe APP14 transform flag above 2, or of 2 on fewer than four components | `UnsupportedFeatureError` | `'jpeg-color-transform'`                                                                                 |
| A PNG critical chunk this decoder does not know                              | `UnsupportedFeatureError` | `'png-critical-chunk'`                                                                                   |
| A size or count past a limit below                                           | `ResourceLimitError`      | `'max-decoded-bytes'`, `'max-row-bytes'`, `'max-coefficient-bytes'`, `'max-scans'`, `'max-decode-steps'` |
| A limit that is not a positive integer                                       | `InvalidArgumentError`    |                                                                                                          |
| A JPEG `scale` other than `'full'` or `'eighth'`                             | `InvalidArgumentError`    |                                                                                                          |

| Limit                                                                                                |                                                 Default | Option                |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------: | --------------------- |
| JPEG output width × height × components, and its reassembled ICC profile, each                       |                                                  16 MiB | `maxDecodedBytes`     |
| JPEG working storage for one MCU row                                                                 |                                                   4 MiB | `maxRowBytes`         |
| JPEG coefficients of a progressive frame or a frame in several scans, per started `rows()` iteration |                                                  32 MiB | `maxCoefficientBytes` |
| JPEG scans                                                                                           |                                                     500 | `maxScans`            |
| JPEG work steps in reading the headers, and in each `rows()` iteration                               | 16 per coefficient + 65,536, 96 for a progressive frame | `maxDecodeSteps`      |
| PNG inflated image data and returned sample bytes, each; an inflated ICC profile                     |                                                  16 MiB | `maxDecodedBytes`     |

Both decoders check their size limits against the headers before decoding any sample, except `maxCoefficientBytes`, which JPEG checks when `rows()` starts, before allocating the coefficient buffer. JPEG memory limits use the output scale, and both scales charge the same scan count and work steps. A JPEG's scan count is checked at each SOS marker. Its work steps are counted while `decodeJpeg` reads the headers (1 per marker segment, 1 per fill byte before a marker, 64 per quantization table, 16 plus the value count per Huffman table, and every entropy-coded byte, refused as soon as the count passes the limit) and, separately, in each `rows()` iteration before it allocates or decodes anything (the coefficient positions of each scan's band in every block it codes, 64 for a sequential scan, plus the scan's entropy-coded bytes and restart markers, and for a frame decoded through coefficients 64 per block of the padded grids it dequantizes). The default allows 16 steps per coefficient of the padded frame for a sequential frame and 96 for a progressive one, plus 65,536; until the frame header is read the limit is 65,536. For a frame of height 0, the first scan temporarily uses the largest height allowed by `maxDecodedBytes` and by the 65535-line format limit; DNL then rechecks all charged steps against the resolved frame. Non-entropy header steps keep the 65,536 base limit until DNL. Under the default, the header steps other than entropy-coded bytes also count on their own against the sequential default, so a progressive frame's larger default goes only to its entropy-coded data. A sequential frame needs about 2 steps per coefficient plus its entropy-coded bytes. A progressive frame visits each coefficient in at most 14 scans, a first scan at Al 13 and 13 refinements, so its coefficients need at most 15 steps each, and its entropy-coded bytes and restart markers grow with its scans times their blocks: 500 scans of one coefficient each, restarted after every block, with a 16-bit code in stuffed bytes in every block, take about 66 steps per coefficient in all, and the longest data such scans can hold without fill bytes about 74. T.81 places no limit on the number of segments or fill bytes, and the entropy-coded data of each scan can be longer still, so a file with more of them than the default allows, which libjpeg reads, needs a larger `maxDecodeSteps`. The colour converters iterate an image several times, each iteration finishing before the next starts, and each holds its own coefficient buffer.

## Locating loaded objects

`LoadedDocument.objectLocation(reference): ObjectLocation` queries the loaded cross-reference index without reading any object or decoding any stream. It works inside and outside an operation, spends none of its budget, and leaves warnings and caches unchanged. It accepts every reference a parse can produce, whatever its numbers: object 0, object numbers past 2,147,483,647, negative numbers and any generation are looked up like the rest, and the answer matches what `get` of the reference does. It throws `InvalidArgumentError` for a value that is not a PDF reference, or whose object number or generation is not a safe integer.

| Result                                     | Meaning                                                                                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `{ kind: 'file', offset }`                 | Byte offset from the start of the input.                                                                    |
| `{ kind: 'object-stream', stream, index }` | Object number of the containing stream and the member's zero-based index within it.                         |
| `{ kind: 'free' }`                         | The index marks the object number free, regardless of the reference's generation.                           |
| `{ kind: 'other-generation', generation }` | The object number is in use with another generation, `generation`. Object-stream members have generation 0. |
| `{ kind: 'absent' }`                       | The index has no entry for the object number.                                                               |

A generation mismatch returns `other-generation` under either `generationMismatch` policy; reading that reference throws a `ParseError` named `GenerationMismatchError` under the default policy and reads as null under `'null'`. Neither policy applies to a stream's indirect Length: one held in an object of the file that names another generation is not used, and the stream's end is searched for with a `stream-length-recovered` warning, while one held in an object stream is used whatever generation the reference names, since object-stream members have generation 0. The query reports the newest cross-reference entries, or the reconstructed index after recovery of a damaged file, even if reading an indexed object would fail. It describes source storage rather than cache contents or pending edits: edited and deleted objects keep their original locations, and newly added objects return `absent`. Saving does not change these results; load the saved bytes to query their locations.

## Reading loaded objects and streams

`LoadedDocument.read(reference)` borrows a `ReadonlyPdfObject` from the loaded document or its edits. The value stays valid while the document is in use. Leave the value, its contents and its byte arrays unchanged, and keep their buffers attached. Reading the same reference again reuses the parsed object while it is cached. After eviction the next read parses it again. Free, absent and deleted references read as null, and generation mismatches follow the same policy as `get`.

Changing a cached value can make later reads and inspections silently wrong, even when a full save still copies the object's untouched source bytes.
The read-only types allow some values taken from a borrowed object to be assigned to mutable types, so use `get(reference)` for a copy you can change.

For streams, `read` returns the dictionary and stored bytes without interpreting `/F`, `/Filter` or `/DecodeParms`. It can return streams that `encodedStream` refuses because of those entries. Parsing still resolves an indirect `/Length`, which can require decoding an object stream. A converted image generates fresh stream bytes on each read.

`decodeStream(reference).data` is a `Uint8Array<ArrayBuffer>` owned by the caller. `encodedStream(reference).data` can share the document’s backing buffers. `contiguousStreamBytes` preserves the backing type of a contiguous input and allocates an `ArrayBuffer` when joining spans.

`LoadedDocument.encodedStream(reference)` returns the stream dictionary, stored bytes and filter chain. It follows references to the filter names and parameter dictionaries one step per entry. The returned dictionary and filter parameter dictionaries are copies. The dictionary holds the entries as written, including edits, so `Length` may differ from `data.byteLength`. Each read checks the retained spans before returning them, including when the stream is cached.
For an appended image made from a prepared source, `data` shares the encoded bytes with later saves and with other documents that attach that source.

`PdfObject` stream data, `ReadonlyPdfObject` stream data and `EncodedStream.data` use `StreamBytes`. Data held by one span is a `Uint8Array`. `SegmentedStreamBytes` has a `byteLength` and at least two nonempty `spans` in stream order, which may share a backing buffer. A loaded stream can point directly into the input segments. Edited data may share its arrays with the document, and generated streams return fresh bytes. Leave these arrays intact and keep their buffers attached by avoiding transfers. An operation that reaches a borrowed buffer that was detached or resized below its retained byte range throws `InvalidArgumentError` with reason `detached-input`. `get(reference)` returns a fresh copy of the object, including a fresh array for each span. Use `contiguousStreamBytes(data)` when an API needs one array. It borrows a contiguous array and joins segmented data into a new one.

`createDocument().object(value)`, loaded-document object additions and replacements, and page resource additions take a snapshot of the span list and create a fixed-length view of each span over the same buffer, including shared or resizable buffers. Growing a buffer does not extend a retained span. A stream supplied as a single array in shared or resizable memory is copied. Segmented data without at least two nonempty `Uint8Array` spans or whose lengths do not add up to `byteLength` throws `InvalidArgumentError` with reason `invalid-stream-data`. `serializeObject` checks the same rules and returns contiguous PDF syntax and stream bytes.

An array or dictionary that contains itself, directly or through other values, throws `InvalidArgumentError` with reason `cyclic-object` when it is copied or written, and an array with a hole or an `undefined` item throws `InvalidArgumentError` with reason `sparse-array`. A value shared by several places is copied or written at each of them, whatever the number of places. To stop a few shared containers from expanding into unbounded work, a write of one value that has met more than 4,194,304 items and keys starts recording the arrays and dictionaries it meets; from then on, each one met again counts its items, or its keys including those with null values, and more than 16,777,216 such values throw `ResourceLimitError` with reason `repeated-values`. A copy, which keeps every value it makes, starts recording past 1,000,000 items and keys and allows 65,536 values met again, so an expansion is refused within about 64 MB. Copies and writes keep open arrays and dictionaries more than 256 levels deep on a stack of their own rather than the call stack, so a caller's value may nest to any depth. When the save of a created document refuses an object, the message names its object number.

`LoadedDocument.decodeStream(reference, { maxDecodedBytes, maxFilterOutputBytes, imageFilters })` decodes Flate and LZW with predictors, ASCIIHex, ASCII85, RunLength and Identity Crypt. It follows references to decoder parameters one step and returns `{ data, filterOutputBytes, remainingFilters, warnings }`. The contiguous data belongs to the caller. The first byte filter reads segmented input directly, and each later filter reads the previous filter’s output. An unfiltered stream is checked against the decoded size cap before its bytes are copied into the caller’s array. Warnings from decoding this stream are returned with the result.

The default `imageFilters: 'refuse'` throws `UnsupportedFeatureError` with reason `stream-filter` for DCTDecode, JPXDecode, CCITTFaxDecode or JBIG2Decode. With `'stop'`, the result holds the bytes before the first image filter and the remaining filter chain, including copies of its decode parameters. Both methods refuse an external-file stream with reason `external-stream`.

In `'stop'` mode the whole chain is checked before any filter is applied. The same checks apply to the filters before and after the image filter. A malformed filter entry, malformed byte-decoder parameter or Crypt outside the first position throws `ParseError` with reason `stream-filter`. An unknown filter or unsupported predictor throws `UnsupportedFeatureError` with reason `stream-filter`. A first-position Crypt that needs decryption throws `UnsupportedFeatureError` with reason `crypt-filter`.

A reference to a free, absent, deleted or non-stream object throws `InvalidArgumentError` with reason `not-a-stream`. A mismatched reference into the source file throws a `ParseError` whose `name` is `'GenerationMismatchError'` by default; the subclass is not exported. With `generationMismatch: 'null'`, it reads as absent. A mismatched reference to an object that was set follows the same policy, while one to an added object, which names a number the file holds no object for, and one to a deleted object at any generation read as absent. Malformed filter names or parameter dictionary entries throw `ParseError` with reason `stream-filter`. The encoded read leaves decoder-specific checks to the decoder.

Each decoded filter's output and the final result must fit `maxDecodedBytes`, even when no filter was applied. The option accepts a non-negative safe integer and defaults to the document's limit (16 MiB by default). The caller can set it higher or lower for a read. Invalid options throw `InvalidArgumentError` with reason `stream-options`. Past the byte limit the read throws `ResourceLimitError` with reason `max-decoded-bytes`. PNG predictors count the sample bytes after stripping row tags. Flate or LZW output before prediction is separately capped at the sample limit plus the possible row tags. Both stages count against `maxProcessedBytes`. The read can allocate buffers up to the requested limit plus space for row tags and decoder work.

`filterOutputBytes` counts all bytes produced by the filters and predictors that ran, including the output before and after prediction and any row tags. Raw input and bytes passed through unchanged by Identity Crypt do not count. Set `maxFilterOutputBytes` to a non-negative safe integer to cap this sum. The decoder checks each stage against what remains before it produces output. Past the cap it throws `ResourceLimitError` with reason `max-filter-output-bytes`. When both have the same number of bytes left, the operation budget takes precedence over the filter allowance. By default the sum has no additional cap, and `maxDecodedBytes` and `maxProcessedBytes` still apply.

## Byte outputs

`md5`, `deflateRaw`, `deflateZlib`, `inflateRaw`, `srgbProfileBytes` and `serializeObject` return `Uint8Array<ArrayBuffer>`. The chunks from `createDeflateStream().push()`, `createDeflateStream().finish()` and `inflateChunks()`, and the `data` from `inflateZlib()`, have the same backing type. So does `encodePng` from `@pdfwright/core/render`, and the `rgba` of the page `renderPage` returns is a `Uint8ClampedArray<ArrayBuffer>`.

`pdfName`, `pdfNameFromBytes`, `pdfString` and `pdfLiteralString` return objects with owned `Uint8Array<ArrayBuffer>` bytes. So do the keys from `PdfDictionaryEntries.entries()`, the name from `LoadedPage.addResource()`, and the colorant names from `listColorants()` and `form.placement.colorants`. In `@pdfwright/core/testing`, `latin1Bytes()` and `buildPdf().bytes` also return `Uint8Array<ArrayBuffer>`.

`parseIccProfile()` and `srgbColorSource().profile` expose `IccProfile<ArrayBuffer>`. This covers the copied profile bytes, its ID and identity, and samples held in its curves and lookup tables. General ICC types can describe profiles backed by other buffers.

## Reading content

`readContentOperations(content, options)` reads the operations of decoded content ([ISO 32000-1:2008, 7.8.2](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)) with their parsed operands, one operation each time its generator is asked for one, through the same reader that the content interpreter and `appendContent` use. It accepts one stream's decoded `StreamBytes`, or an array of those values for a page's Contents array. It throws `InvalidArgumentError` at the call if the argument or any item in the array is invalid. Tokens can cross spans within a stream. Each distinct stream has its own lexical boundary and byte offsets, and the streams share an operand stack as Table 30 requires.

```ts
import { readContentOperations } from '@pdfwright/core';

const content = new TextEncoder().encode('q 1 0 0 1 10 20 cm /Im1 Do Q');
for (const { operator, operands } of readContentOperations(content)) {
  if (operator === 'Do') {
    console.log(operands); // [{ kind: 'name', bytes: Uint8Array [73, 109, 49] }]
  }
}
```

Operators are yielded as written, BX, EX and unknown operators included. An inline image comes as one BI operation whose `inlineImage` holds its parameters and its data as stored, not decoded; unfiltered data is measured from its parameters, data whose first filter is DCTDecode ends after the JPEG's end marker when white space and `EI` follow it, and other data ends at the first `EI` between white-space characters (8.9.7). Operands left after the last operator are the generator's return value.

| `ReadContentOptions` option |    Default | Past it                                                                 |
| --------------------------- | ---------: | ----------------------------------------------------------------------- |
| `maxNesting`                |        256 | `ResourceLimitError` `max-nesting`                                      |
| `maxOperations`             | 10,000,000 | `ResourceLimitError` `max-operations`, before that operation is yielded |

Fixed caps also apply: 16,384 operands before one operator (`content-operands`), 16,384 values in one operand (`object-values`) and 65,536 bytes in one name, number or operator (`max-token-bytes`). Content that cannot be read, such as an unterminated string, throws `ParseError` with the offset of what cannot be read; malformed numbers and closing delimiters with nothing open are kept as operands. Options are checked when the function is called: undefined or null takes the default, as in `LoadOptions`, and any other value that is not a non-negative integer throws `InvalidArgumentError`.

The reader borrows the input and keeps an index of its spans, and stopping early reads nothing further. A name, number or operator that crosses a span can use up to 65,536 bytes of scratch for its spelling. Inline image end tables, when needed, take up to a quarter of the stream's length. The public result borrows inline image data held in one span and copies an inline image that crosses spans into a single array. Keep input arrays intact until iteration ends and while a borrowed view is in use. Segmented input borrows shared and resizable buffers; a read that reaches a detached or shortened span throws `InvalidArgumentError` with reason `detached-input`. A stream supplied as a single array in shared or resizable memory is copied when the reader is called. The interpreter reads inline images and unfiltered page, form and glyph content directly over their spans.

## Rendering pages

The subpath `@pdfwright/core/render` exports `renderPage(document, pageIndex, options?)`, which draws a page of a loaded document to 8-bit sRGB pixels with straight alpha, `encodePng(page, options?)`, which encodes them as a PNG, and `RENDER_REVISION`, with the types `RenderPageOptions`, `RenderSize`, `RenderBox`, `RenderedPage`, `RenderWarning`, `RenderWarningKind`, `FontProvider`, `MissingFont`, `MissingFontReason` and `EncodePngOptions`. `renderPage` runs inside one document operation and is bounded by `maxPixels`, `maxRenderBytes`, `maxProcessedBytes`, `maxFontBytes`, `maxOperations`, `maxContentBytes`, `maxGlyphs` and `maxCoefficientBytes`, and the document's `maxImageBytes` and `maxDecodedBytes` bound the images it draws; [Rendering pages](https://github.com/eve0415/pdfwright/blob/main/docs/rendering.md) gives what it draws and approximates, its options, limits, charges and warnings.

## Document parsing limits

`loadDocument(input, options)` applies these limits when reading file objects, including objects read on demand, during reconstruction, or again during save or comparison.

`maxNesting` defaults to 256. Reading file objects honours a larger value, subject to `maxObjectValues`. `convertToCmyk` caps operand nesting at 256 when it rewrites content and uses the document's `maxNesting` when it scans a Type 3 `d1` glyph procedure for its shape.

A full save puts trailer values in a cross-reference stream dictionary. The probe counts that dictionary toward its 64-level limit, so a trailer value nested 63 levels can reload directly and a value nested 64 levels requires reconstruction. A successful reconstruction reports `xref-reconstructed`. Reconstruction computes value digests recursively, so reloading a file with values nested thousands of levels deep can exhaust the runtime's call stack and throw a `RangeError`.

| `LoadOptions` option     |                                                       Default | What it counts                                                                                                                                                                                                                                                          |
| ------------------------ | ------------------------------------------------------------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxObjectValues`        |                                                       100,000 | Values and dictionary keys in one indirect object, object-stream member or trailer. The root, nested containers and repeated keys count. A reference counts once. A stream counts its dictionary.                                                                       |
| `maxTokenBytes`          |                                                        65,536 | Source bytes in one name, number or keyword, including the slash and escape bytes in a name. Literal and hexadecimal strings are exempt. Content lexers use the default token cap.                                                                                      |
| `maxObjectStreamMembers` |                                                       100,000 | Members declared by one object stream.                                                                                                                                                                                                                                  |
| `maxRecoveredObjects`    | 1,000,000 or one per 9 bytes of the file, whichever is larger | Readable copies of objects, top-level objects and object-stream members alike, that a reconstruction of a damaged file finds. An object written twice counts twice. The shortest readable top-level object takes 9 bytes, so only object streams can reach the default. |

`parsedObjectCacheBytes` (default 8 MiB) bounds each of two caches a loaded document keeps between reads: one of parsed objects, and one of decoded object streams that are no longer among the four read last. A parsed object counts 40 bytes per byte of syntax plus 128. Segmented data adds 128 bytes for the wrapper and 256 per span. Borrowed input buffers add nothing, and copied payload bytes count in full. A joined array that has no parsed object adds 256 bytes for its cache entry. A decoded object stream counts 320 bytes, plus its decoded bytes unless they are a view of the file, plus 64 per member. The cache of parsed objects is trimmed to its budget each time an object is added, and always keeps that object. An object added again by a parse nested in its own parse keeps its earlier place, so the objects added after that place can stay over the budget until the next object is added. The cache of decoded object streams takes none that costs more than its whole budget, and the two caches never evict each other's entries. The four object streams read last always stay decoded, whatever their size, outside both caches, as they did before the second cache existed. Counted the same way, the memory these caches keep between reads is therefore at most twice `parsedObjectCacheBytes`, plus the parsed object added last, plus four decoded object streams of at most `maxDecodedBytes` of data and `maxObjectStreamMembers` members each: about 105 MiB at the defaults, of which the member tables of those four streams are about 24 MiB. Objects left over the budget by a nested parse, as above, come on top until the next object is added. A decode in progress needs its output on top of that. A value of 0 turns both caches off; the four streams read last still stay decoded. A caller with little memory lowers all three limits, for example `parsedObjectCacheBytes: 2 * 1024 * 1024`, `maxDecodedBytes: 4 * 1024 * 1024` and `maxObjectStreamMembers: 10_000` for about 23 MiB. Warnings that decoding an object stream raises are reported when it is decoded, so a stream read again without decoding it, from the four read last or from the cache of decoded object streams, reports none of them again. An object or object stream dropped from its cache is parsed or decoded again when it is next read, which counts toward `maxProcessedBytes` again: one operation that reads members of five or more object streams in rotation, when those not among the four read last do not fit their cache, decodes them again at each turn. `walkPaints` also keeps the tint transforms it builds until the call ends, counted as at most four times `maxDecodedBytes`, 64 MiB at the defaults, whatever `parsedObjectCacheBytes` is (see [Kept transforms](https://github.com/eve0415/pdfwright/blob/main/docs/paints.md#kept-transforms)). The transform used last counts inside that bound but is kept even when it alone counts more, as one can that holds several tables of up to `maxDecodedBytes` each through a stitching function.

Resolving a stream's `Length`, `Filter` or `DecodeParms` can parse objects and decode object streams nested in one another, as when an object stream's `DecodeParms` names a member of another object stream. Past 32 such parses and decodes in progress, a read throws `ResourceLimitError` with reason `stream-resolution-depth`. The limit counts resolution in progress, not the length of a chain, so whether a read of a chain of more than 32 links stays within it depends on what the caches hold. A link whose member is still a cached parsed object, or whose object stream is among the four read last, ends the resolution there; a link whose object stream is only in the cache of decoded object streams does not, because reading a stream from that cache reads the same objects a decode reads, so that the cached objects and every error are those a decode would leave. A read that succeeded can therefore refuse later in the same document, once the parsed members of its chain leave their cache, and a chain read from its last link to its first can succeed where the same chain read from its first link refuses.

### Observing reads of the source

`LoadOptions.beforeRead(read: SourceRead)` is called before the document parses an object of the source and before it decodes an object stream, from the first read of the catalog during loading through every later call, however deep in a resolution: a stream's indirect `Length`, `Filter`, `DecodeParms` and decoder values, the object stream that holds a member, and the reads a walk or a save makes again to check how objects are written. A caller can count reads, or refuse them, before any of their work is done:

```ts
import type { SourceRead } from '@pdfwright/core';

import { loadDocument } from '@pdfwright/core';

const decodes = new Set<number>();
const document = loadDocument(bytes, {
  beforeRead: (read: SourceRead) => {
    if (read.kind === 'object-stream' && decodes.add(read.objectNumber).size > 64) {
      throw new Error('too many object streams');
    }
  },
});
```

| `SourceRead`                                      | Reported before                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `{ kind: 'object', objectNumber, location }`      | Parsing object `objectNumber`; `location` is its `file` or `object-stream` location, as `objectLocation` gives it. |
| `{ kind: 'object-stream', objectNumber, offset }` | Decoding object stream `objectNumber`, whose stream object is at `offset` in the file.                             |

A member read reports the member, then the object stream's own object when it is parsed, then the object stream's decode, so a refusal at the member comes before anything of the object stream is read. Reads the caches serve are not reported, so what a call reports depends on what the caches hold, as its charges do: a call repeated while the caches keep what it read reports nothing, except the parses that no cache keeps, such as the content streams a placement reads again without their data and the objects a full save parses again to copy them. Reading an object's syntax again, to check how it is written or to copy it verbatim, is reported only when the cache does not hold its parsed object: a walk or a save that re-reads the syntax of an object the cache holds builds no object and reports nothing, though any object-stream decode it needs is reported. Reading the cross-reference data and the scan that reconstructs a damaged file's index run before the index exists and are not reported; `maxRecoveredObjects` and `maxProcessedBytes` bound them.

Throwing refuses the read before any of it is parsed or decoded: the call throws `ResourceLimitError` with reason `read-refused` and the thrown value as its `cause`. Every reader that tolerates damage lets a refusal through, as it lets an exhausted budget through, so an inspection such as `walkPaints` or `extractText` throws it instead of reporting an incomplete page, and `convertToCmyk` throws it instead of reporting an unreadable resource. The callback bounds the number and kind of reads, not their size, which `maxProcessedBytes` bounds.

The callback must not read or change the document it observes. A read of its objects from inside the callback, whether a cache would serve it or not, and including one made by `compareDocuments` or on a reference to an absent object, throws `InvalidArgumentError` with reason `read-observer-reentry`; that error leaving the callback refuses the read as any other throw does. `objectLocation`, which reads only the index, may be called. An edit made from the callback is not refused, and it can leave the read in progress inconsistent. The callback is synchronous, and refuses a read by throwing before it returns. An async callback, or one that returns another thenable or an iterator, would refuse nothing, since its work runs after the read it was asked about. Its result therefore throws `InvalidArgumentError` with reason `read-observer-callback` at the first read, and a `beforeRead` that is not a function throws it from `loadDocument`. Without a callback, a parse or decode checks for one and allocates nothing for it.

## Work per operation

Two limits bound the work of one operation on a document, each with its own reason: `maxProcessedBytes` (`max-processed-bytes`) bounds the bytes decoded and parsed, and `maxImageBytes` (`max-image-bytes`) bounds the decoded image bytes that colour conversion reads. Past either, the operation throws `ResourceLimitError` with that reason.

An operation is `loadDocument` itself, or one later call that reads the document: a `LoadedDocument` or `LoadedPage` method, `save`, or a function that takes the document, such as `convertToCmyk`, `listFonts`, `extractText`, `readMetadata` or `checkPdfX4`. Each call starts with its whole budgets, not with what earlier calls left. Parsed objects and decoded object streams that an earlier call left in the document's caches cost nothing to read again, so a repeated call can cost less than the first, or as much again once the caches have dropped what it reads. A streamed save generates its converted images again on every read, so each read (`chunks`, `byteLength`, `toBytes`, `measureByteLength`, or one stream from `toStream`) has budgets of its own. To bound the total of several calls, run them in [one budget](#one-budget-across-several-calls).

A call made inside another call shares the outer call's budgets only when it works on the same document, as `convertToCmyk` does when it writes its output intent. When the budgets it shares count against a [budget](#one-budget-across-several-calls) entered on the document or a [cap](#a-cap-on-one-call) on it, once they, or a cap or budget they count against, have run out of processed bytes, such a call, as from a callback that caught the refusal, is refused with `max-processed-bytes` before it starts. Otherwise such a call starts, and only a charge refuses it, so a read the caches serve or an edit that charges nothing still succeeds, whatever budget or cap runs on another document. A call on another document, such as one made from a content callback (`appendContent`) or a `cmapProvider` of a call on a first document, or a `loadDocument` made there, runs under its own document's limits, and the outer call's budgets resume unchanged after it. `compareDocuments` reads both of its documents under one set of budgets, the smaller of their two limits.

### A cap on one call

`walkPaints`, `extractText`, `listFonts` and `listColorants` take `maxProcessedBytes`, a non-negative safe integer that caps the bytes the whole call processes, counted as the document's `maxProcessedBytes` counts them. An absent or `null` option leaves the call under the document's budget as before. A walk can then run as a cheap, tightly capped check on a document that is placed and saved under a larger budget, without loading a second copy:

```ts
import { loadDocument, walkPaints } from '@pdfwright/core';

declare const bytes: Uint8Array;

const document = loadDocument(bytes, { maxProcessedBytes: 512 * 1024 * 1024 });
const walk = walkPaints(document, 0, () => undefined, { maxProcessedBytes: 16 * 1024 * 1024 });
```

- **Limit.** The call runs under the smaller of the option and the document's own limit, so a larger cap never raises the document's budget. Past it the call throws `ResourceLimitError` with reason `max-processed-bytes`. Unlike `maxOperations` and `maxContentBytes`, which apply to each page, the cap applies to the whole call, across every page `listFonts` and `listColorants` read. A callback that catches a refusal does not make the call succeed: once the call has processed more than the cap, even when the refusal the callback caught was another limit's, such as a budget's or `maxStructureBytes`, the call throws the cap's refusal when it would return, since the refused work counts in full against the cap.
- **What it covers.** Every byte the call charges counts against the cap, and so does every byte charged by a call on the document, or a synchronous read of a streamed save of it, made while the call runs: a paint callback's or a `cmapProvider`'s own reads of the document count against the call's cap, including those made through a call on another document. Building the fonts appended content shows, which every call does first, runs inside the cap and charges no processed bytes. Only processed bytes are capped: the call's budgets, `maxImageBytes` and the images already charged are what they are without the option. A read from a call on another document, or of a streamed save, runs under budgets of its own without the option and counts against the cap with the call under any cap, so even a cap at or above the document's limit stops a walk whose callback reads the document that way once the two together pass that limit.
- **Inside a budget.** Inside an entry of a [budget](#one-budget-across-several-calls) on the document, or a call on it, the capped call is charged to that budget or call as it is without the option, so it also stops where that has no bytes left, and every byte it spends counts against both once.
- **Refusals.** A value that is not a non-negative safe integer throws `InvalidArgumentError` before the call does any work.

### One budget across several calls

`createBudget(documents, options)` makes a budget over the listed loaded documents, and its `run(fn)` runs `fn` with every call on them charged to the budget. The budget outlives each run, so that a job of several calls, such as reading a page's resources, decoding its content and placing it, cannot process more than the caller allows in total, even when the job awaits something between calls:

```ts
import type { PaintWalk, PdfDocument } from '@pdfwright/core';

import { createBudget, loadDocument, placePage, walkPaints } from '@pdfwright/core';

declare const bytes: Uint8Array;
declare const sheet: PdfDocument;
declare const review: (walk: PaintWalk) => Promise<void>;

const source = loadDocument(bytes);
const budget = createBudget([source], { maxProcessedBytes: 64 * 1024 * 1024 });
const walk = budget.run(() => walkPaints(source, 0, () => undefined));
await review(walk);
const form = budget.run(() => placePage(sheet, source, 0));
const { spent, remaining } = budget.processedBytes;
```

- **What it charges.** Every call on a listed document made while `run`'s callback runs: `LoadedDocument` and `LoadedPage` methods, `save`, the functions that take a document, and the synchronous reads of a streamed save of one of them (`chunks`, `byteLength`, `toBytes`, `measureByteLength`). A call made from a callback of a call on another document, such as a content callback or a `cmapProvider`, is charged too. The list is read once, when `createBudget` is called, so changing the array afterwards changes nothing. Each call still returns its own warnings, and the call that runs a budget out throws `ResourceLimitError` with reason `max-processed-bytes` or `max-image-bytes`. The budget counts work, not calls, so a read the document's caches serve costs nothing. A function that takes no document but charges the running operation, such as `createPdfFunction` joining segmented sample data, counts against the budget when an entry calls it.
- **Entries and readings.** Each `run` is one synchronous entry, and the budget can be entered any number of times: the work of every entry is charged to the same allowance. `processedBytes` and `imageBytes` read `{ limit, spent, remaining }` whenever they are read, inside an entry or between entries. `spent` is everything charged so far across all entries; after a `ResourceLimitError` inside an entry it can count more than the work done, so read it then as an upper bound. `remaining` is the budget's own room, not counting any budget or call an entry runs inside. Once the processed bytes have run out, every later entry throws `ResourceLimitError` with reason `max-processed-bytes` before its callback runs. Once the image bytes have run out, later entries still run, and only their image conversions are refused. Two promise chains that enter one budget share its allowance: whichever entry runs it out throws, which one depends on how the chains are scheduled, and every later entry of either chain is refused. Chains that should not affect each other take a budget each.
- **Limits.** `maxProcessedBytes` and `maxImageBytes` each default to the smallest of the listed documents' own limits, and a larger value is silently capped at it, so a budget can never let a document process more than its own limit allows; `limit` reads the value in force, and the exhaustion message names it. Each call inside an entry keeps its own set of images already charged, so an image converted again in another call, in another entry, or in another read of a streamed save, counts again.
- **Several documents.** All listed documents share the budget; list both documents of a placement into a loaded target. A call on a document that is not listed runs under its own budgets, as outside a budget. `loadDocument`, and anything that loads a document internally, is never charged to a budget, since the document it loads cannot be listed before it exists. `placePage(target, source)` runs one operation on each side: the source side charges a budget that lists the source, the target side one that lists a loaded target, and a side whose document is not listed runs under that document's own budgets; a created target's save runs under budgets of its own. `compareDocuments(a, b)` reads both documents in one operation, so with only one of them listed it runs under the smaller of the two documents' limits inside the entry and charges all of its work, both documents' reads included, to the budget.
- **Nesting.** An entry made inside a running call or entry on any of its documents lies inside the nearest such call or entry on each of them, as a call made there would: every charge counts against both at once, so the inner entry can never spend more than the outer has left, and what it spent stays charged to the outer when it throws. An entry made inside another entry of the same budget charges the budget once. Work already done counts in full against every budget even when it runs one out, so catching an inner refusal and trying again in another inner budget cannot do more work than the outer allows; a size declared before any work starts, such as an image's decoded size, that does not fit is refused and counts one byte past the tightest limit. A draw that reads form content its page keeps (see [processed bytes](#processed-bytes)) counts what the decode that kept that content charged at once and in full, so when it runs a budget out, every enclosing budget has counted that whole charge, which can be more or less than what decoding the stream again would have counted before it stopped. Once the processed bytes of an entry's budget, or of a budget or call it lies inside, have run out, a later call or entry on its documents inside it is refused before it starts. Once its image bytes have run out, only a later image conversion is refused, so a call that converts no image, such as `decodeStream` or `extractText`, still runs. Such a conversion is refused when it reaches its image charge, after whatever processed bytes it spends before that, which count against the budget, so with little processed-bytes room left it can run out of that budget first and be refused with `max-processed-bytes` instead. Outside any entry, calls nest as described above.
- **Work done before `run` returns.** An entry ends when its callback returns, so the callback must not return a value whose work runs when it is consumed: a promise or other thenable (calls after its first `await` would run outside the entry), an iterator such as a generator, or an async iterable such as an async generator or a stream. Such a result throws `InvalidArgumentError` with reason `budget-callback` after the callback returns, and TypeScript refuses such a callback. Work that any other returned value does later, such as a returned function called after the entry, is outside the budget unless it runs in another entry. Only a native promise's rejection is absorbed: another thenable is never called, and a rejection of a dropped promise subclass or of a promise from another realm still surfaces as unhandled.
- **Streamed saves.** A synchronous read of a streamed save of a listed document made in an entry is charged to the budget, in whichever entry it is made. Each read made outside an entry, and every stream from `toStream` wherever it is read, has budgets of its own of the document's limits: regenerating the converted bytes then is outside the budget. When the job's cap must cover writing the output, consume the save inside an entry with `toBytes` or `chunks`. A streamed save holds its document weakly, so the save alone does not keep it alive; a generated stream that reads the document as it is written, such as a converted image XObject, still does. Once a document has been collected, every later read of its save has budgets of its own.
- **Refusals.** An empty list or a value `loadDocument` did not return throws `InvalidArgumentError` with reason `budget-documents`; options that are not a plain object (one made by a literal or with a null prototype, so not an array, a date, a map or a class instance), or a limit that is not a non-negative safe integer, throw it with reason `budget-options`; a callback that is not a function throws it with reason `budget-callback`.
- **Memory.** A budget keeps its documents alive for as long as the caller keeps the budget.

### Processed bytes

`maxProcessedBytes` defaults to 1 GiB or 64 times the file's length, whichever is larger. What counts:

- Decoding any stream charges its raw input and the bytes each filter and predictor produces. Output produced before a decoder fails counts too, and a decoder stops as soon as its output would pass the budget; the output it produced counts once, so a decode the budget stops counts one byte past the room it started with. A parse is charged when it ends, so it can pass the budget by up to one object before it stops.
- Page inspection (`walkPaints`, `extractText`, `listColorants`, and `listFonts` with `shownOn`) decodes a form XObject, soft-mask group or annotation appearance each time it draws it, except that a stream decoded a second time on a page, under the same object number and generation, keeps its decoded content until the page's interpretation ends, so its later draws do not decode it again but charge what that decode charged for the raw data and each filter's output. This keeps the budget a bound on the content a call or a budget entry interprets across pages; only the objects that Filter and DecodeParms name are not read again, so with a parsed-object cache too small to keep them, neither they nor the objects the cache would drop to make room for them, such as the form's own dictionary, are parsed or charged again. Since those draws do not read the objects that Filter and DecodeParms name, the cache can also drop them sooner, and a later read of one then parses and charges it again. The content kept never exceeds the page's `maxContentBytes`, since each kept stream is lexed and counted there, and an edit of the document from a callback drops it. A stream that cannot be decoded, a stream an edit set or added, whose array the caller may still change, a tiling pattern's cell and a Type 3 glyph procedure are decoded and charged each time. A draw of a form that `walkPaints` with `forms: 'once-per-state'` skips decodes and charges nothing of the form.
- Creating segmented stream descriptors charges 128 bytes plus 256 per span. Use segments of ordinary buffer sizes because descriptors alone can exhaust the budget when each segment holds only a few bytes. Copying stream bytes for an object read, an edit or a caller-owned identity decode is charged by the number of bytes copied. Page inspection, image reads and colour conversion read the input spans directly. Readers that require a contiguous array, including decoded object streams and embedded profiles, charge the join once and reuse the bytes while the parsed-object cache holds them, counting each byte against that budget. A read after eviction joins and charges the bytes again. With a cache budget of 0, each such read joins and charges the bytes.
- Parsing file syntax (objects, object-stream members, trailers, cross-reference sections, recovery's scan and re-parses): 128 per value or dictionary key, plus 1 per byte lexed, including a failed parse up to where it failed.
- Finding where a stream ends when its Length is missing, unusable or wrong: 1 per byte read. A loaded document keeps one index of its `endstream` keywords and of the runs of white space it has read, which the cross-reference streams and every later call share. The first search reads backward from the end of the file to the last keyword, once and without a charge. Each search then reads forward in blocks of 1,024 bytes, from the block that holds its stream's data to the block that holds the keyword that decides it, skipping blocks an earlier search read, and reads the white space after the first keyword it finds, to see whether `endobj` follows it, and after the second only when `endobj` does not follow the first. A run of white space where a wrong Length points is read once however many streams meet it, apart from the part of a block at each end of the run, which each read reads again without a charge; the white space and comments after a shared `endstream` are read and charged once for the document. So a search costs about the bytes from its data to its keyword, and all searches together read each block at most once for keywords and once for white space. Each read is charged to the call that makes it, and a later call that needs only what is already indexed is charged nothing for it. A block is charged before it is read for keywords, and white space, and the white space and comments after a shared `endstream`, are read no further than the budget can charge, so a refused read has read at most the bytes its budget had left, besides 64 bytes read directly and the part of a block re-read at each end of a run; when a call is refused, the blocks it read stay read and the one it was refused on is read again by the next search, so a call retried under the same budget reads on as long as that budget leaves at least 1,024 bytes for the search. A refused read of the white space and comments after a found `endstream` keeps how far it got, and the next call goes on from there, charged only for what it reads beyond. The index holds about 11 bytes for each `endstream` keyword in the blocks it has read, about 200 for each of those blocks that holds a keyword, 1 byte for every 128 bytes of the file, and 30 to 55 bytes for each offset whose white space and comments it has read after a keyword that ends a stream, one for each such keyword or three when `endobj` does not follow it, for the life of the document, and about 80 bytes instead for such an offset while a read from it that was refused has not ended, of which each refused call leaves at most one. That is about 1.2 times the file's size for a file of nothing but keywords and about 3.4 times for a file of nothing but minimal streams with neither a Length nor `endobj`; a caller with little memory should count it beside `parsedObjectCacheBytes`. The index is kept for the document, so changing borrowed input after loading is not supported for streams whose ends were searched. A reconstruction, which cannot resolve an indirect Length, keeps an index of its own and reads its blocks and runs of white space without a charge, each at most once; what follows a searched `endstream` is lexed and charged on every parse, as all object syntax is.
- A full rewrite charges for reading and annotating the original syntax of each object it rewrites. With `objectStreams: 'generate'`, those reads are charged in the same order as with `'preserve'`, and reading the same objects again to write the layout or fall back is included in that charge.
- Copies of objects in recovery: recovery parses a span that several members of one object stream share once, and charges another member that reports that parse's warnings again the smaller of what the parse cost and 128 per warning plus the bytes of each repeated key it copies. It keeps a digest of each copy's value, which charges nothing, since the parse already counted what the digest walks; a stream digests as its dictionary and the length of its data, so its data is never read for the digest. Two top-level copies of an object are first compared by their bytes, charging 1 per byte compared. Copies whose digests differ differ. Copies whose digests are equal are read again: each object stream that holds one of them is decoded once more, in file order, and their spans are parsed again, both charged as above. They are compared once however many members share them, charging 1 per byte compared and, when their bytes differ, 1 per value visited and per null dictionary entry walked past, plus the bytes of each key, string and name compared.
- The content that `compareDocuments` tokenises and the Type 3 glyph procedures that font inspection reads, by the same rule. Page comparison decodes each referenced content stream once, compares matching stream bytes before lexing, and reads differing streams in order with a line feed at each division. Where a division may end inline image data, comparison reads the image in its own stream, as `readContentOperations` does. If the operation counts differ, a second pass may read from the first differing operation to compare their ends. Page comparison uses the same 16,384 pending operand and operand value limits as `readContentOperations`.
- Testing glyphs and opaque fills against the clipping path in `extractText`: 8 bytes for each path of the clip a test visits and for each edge a point test walks, and for a glyph's or fill's box, 128 more bytes for each path whose bounds it meets and 32 for each edge of that path it tests when its corners and centre agree. A clip path of 16 edges or more is indexed once, at 8 bytes per edge, per edge for each division into horizontal bands it tries and per band, and 16 per entry of its edges listed by band, and then a point test walks only the edges of its band, and a box with horizontal and vertical sides tests only the edges listed in the bands its height spans, at 8 more bytes for each band and entry it reads. A point outside the bounds of any path of the clip, or farther than 10⁻⁶ inside an axis-aligned rectangle or inside every path of a clip made only of them, costs 8 bytes. A subpath of one point is left out of its path and of the path's bounds, so no test walks it. A clip of more than 10,000 vertices is not tested and costs nothing.
- Reading a simple font's `Differences` array, each time an operation reads the font's glyph names: 1 for each entry and 1 for each byte of the glyph names it gives.
- The encoded data of each image colour conversion reads, every time it reads it. The decoded rows of a Flate, unfiltered or JPEG image stream through conversion with bounded memory and are not counted here: `maxImageBytes` bounds them.

What does not count, and what bounds it instead:

- Content that the interpreter reads, for text extraction, colorant listing and conversion, apart from the clip tests above, is bounded per page by `maxOperations` and `maxContentBytes`; the decode that precedes it counts, and so does each draw of a form whose decoded content the page keeps, by what decoding its data charged.
- Building paths and clipping paths: flattening each curve into up to 4,096 chords, and collecting the bounds of each clipping path, are bounded only by `maxOperations` and `maxContentBytes`.
- Content that `checkPdfX4` and `preparePdfX4Pages` lex outside the interpreter, and CMap programs, are lexed without the per-value charge; decoding them counts.
- `inflateZlib`, `inflateChunks`, `decodeJpeg`, `decodePng`, `parseIccProfile`, `parseOpenTypeFont`, `readXmp`, `createPdfFunction` and `readContentOperations` called directly are bounded by their own caps. Decompressing the Illustrator native payload after joining the private-data blocks is bounded by `maxNativeBytes`. `readContentOperations` reads no document: its `maxOperations` counts the operations it reads, where the interpreter's counts the operations a page executes, counting a form's again each time it is drawn, and it has no byte cap, since the caller holds the bytes and the work is linear in them.
- Writing a save's output is not counted; the objects it parses and the streams it decodes are.
- Borrowed payload bytes returned by `encodedStream` are uncharged. Resolving the dictionary and filters and running a converted image's producer still use the operation's budgets.
- Building an embedded font's objects (`embedFont`) is not counted, since it reads the font, not the document: `maxFontBytes` bounds the font, and each build is linear in it. The first `embedFont` in a loaded document lists the file's fonts as `listFonts` does, and that counts; the append that shows the font reads the page as any append does, and the font's streams count like any other once a later call decodes them.

### Image bytes

`maxImageBytes` defaults to 4 GiB or 64 times the file's length, whichever is larger. Colour conversion charges it once for each image it converts in an operation, with the decoded size the image's dictionary declares (rows times bytes per row), before it decodes any of the image; however many times the operation reads the image's rows (to check them, to measure the converted stream, to write it, or to derive a colour-key stencil from them), the image counts once. A soft mask with Matte counts as an image of its own, an inline image counts each time it is converted, and an image converted again in another call or another read of a streamed save counts again. Since conversion reads an image a fixed number of times, this bounds its pixel work to a constant multiple of the limit; the image's dimensions also fix how many rows the decoder may produce.

A caller converting untrusted files in a runtime with little memory or time sets both limits to what the runtime affords, for example `maxProcessedBytes: 256 * 1024 * 1024` and `maxImageBytes: 512 * 1024 * 1024`; a file's declared images then cannot make one call decode more than those bytes, whatever its size.

### What stays unbounded

A processed byte counts bytes decoded, parsed and copied, not time; rendering also counts cells swept and pixels written. By call, the charges are:

- `loadDocument`: the cross-reference data, trailer and objects it parses, and the file a recovery scans.
- `get`, `read`, `decodeStream` and the other `LoadedDocument` and `LoadedPage` methods: the objects they parse, the raw input and the output of each filter and predictor of the streams they decode, the `endstream` searches of streams whose Length is wrong, and the bytes they copy.
- `walkPaints`, `extractText`, `listColorants` and `listFonts`: the objects they parse, the content streams, forms, Type 3 glyph procedures and Indexed lookups they decode, each draw of a form whose decoded content the page keeps, each tint transform evaluation and lookup, a font's `Differences`, the inline image data scanned for its end, the `endstream` searches of streams whose Length is wrong, and in `extractText` the tests against the clipping path.
- `placePage`, `convertToCmyk`, `checkPdfX4`, `compareDocuments` and `save`: the objects they parse and the streams they decode, in `placePage` 128 for each value it walks or copies and the length of a page's content streams joined into one, in `compareDocuments` the content it tokenises, and in colour conversion the encoded data of each image it reads, whose decoded bytes count against `maxImageBytes` instead.
- `renderPage`: what the page inspection calls charge for the page it reads, its font programs and ICC profiles included; 16 for each point of a path and 544 for each clipping path the interpreter keeps for drawing, and 48 for each glyph it adds to a text clip; 16 for each segment flattening or stroking emits, the one that passes a limit included, 16 for each dash step and each entry of a dash array read, and 16 for each segment of a fill clipped to a rectangle; 1 for each step of the coverage mode test of a fill or clip; 1 for every 4 cells the scan converter sweeps and every 4 pixels it composites or intersects with a clip mask, 1 for every 2 sample-edge visits in the overlapping scan mode, and k × (8 + ⌊log₂ k⌋) before each full sort of the k crossings active on one sample; 16 for each point and each component record a glyph outline read adds, and 16 for each point of an outline on every draw that fills or strokes it, on both passes over a text clip's glyphs, with the clip mask's pixels as cells and the coverage mode test of each outline, and for a text clip built glyph by glyph each glyph's scan and the pixels of its box as cells once more as it is united; an embedded font program read again after `maxFontBytes` made the call drop it, as its first read; the length of each program `fontProvider` returns, once for each font; each evaluation of a tint transform or of a shading's Functions, with the reading of those Functions once for each shading; for each image and its mask, its declared size against the image budget once for each image object, its encoded bytes, each byte a lone FlateDecode inflates, a JPEG's coefficient bytes for each scan and each row's bytes, 8 for each predictor row beside its output, 8 for each row read, 1 for every 4 samples of each row its grid reaches, 32 for each colour its row converter converts and 1 for every 64 slots of the cache of two to four components, its coverage as a fill's and 1 for every 4 pixels sampled; 256 for each transparency group at an alpha between 0 and 1 or under a built soft mask and for each soft mask set, 1 for every 4 pixels of a group's or soft mask's buffer as it is allocated, of a group's written box as it is composited back and again for its soft mask, and of a soft mask as it is reduced, with 256 for the mask kept, and 1 for every 4 pixels of each band composited through a soft mask; for a soft mask's transfer function, its build as a tint transform's and each of its 256 evaluations; 16 for each parent field walked to find an annotation's field type; and 1 for each UTF-16 code unit of the detail of each content interpreter warning a render warning reports. `encodePng` charges nothing. [Rendering pages](https://github.com/eve0415/pdfwright/blob/main/docs/rendering.md#charges) lists them.

Interpreting decoded content is not charged: executing its operators, building paths and clipping paths, resolving colours other than through a tint transform, and placing glyphs are bounded per page by `maxOperations`, `maxContentBytes` and `maxGlyphs` (see [processed bytes](#processed-bytes)). So the time one charged byte stands for varies with the content by more than an order of magnitude: a page of short operators makes far more interpretation per content byte than the data of an inline image does. Nor is `maxProcessedBytes` a bound on memory: the structures the library keeps are bounded by limits of their own, such as `parsedObjectCacheBytes`, `maxDecodedBytes`, `maxContentBytes` and `maxGlyphs`, and peak heap also depends on when the runtime collects garbage.

To bound the work of a walk, set both: `maxProcessedBytes`, on the call or on a budget around several calls, bounds what it decodes and parses, and `maxOperations` bounds the operations it executes on its page, counting each draw of a form, pattern cell or glyph procedure again. Neither bounds the other's work.

Each call has its own budgets, so a caller that loops over streams sets any combined limit with `createBudget`. `@pdfwright/illustrator` uses `maxFilterOutputBytes` and `filterOutputBytes` to cap the combined unfiltered block bytes and output from all filter and predictor stages across its private-data blocks at `maxNativeBytes` plus 1 MiB. Recovery lexes an unclosed token to the end of the file once per candidate object, which stays quadratic up to the budget. Heap is not counted directly: names take about 5 bytes per decoded byte and strings about 3 per source byte, bounded by `maxDecodedBytes` or the file's length, and recovery keeps one joined copy of a file held in segments. A reconstruction keeps neither the parsed copies of objects nor the decoded object streams beyond the one it is reading. Measured, it keeps 40 bytes for each readable copy of an object (about 42 MB at 1,000,000 copies) and about 140 bytes of heap for each object in the index it returns. While it compares copies with equal digests, it also keeps about 60 bytes of heap for each pair of copies compared, and the bytes of each such copy's span in an earlier object stream until the stream of the copy compared with it is decoded. Those bytes are at most the decoded bytes of the spans, and they peak when many streams share objects with streams found later.

### Charge revision

`CHARGE_REVISION` is a positive integer, starting at 1. For the calls listed below, identical input and options charge identical processed bytes, and so are refused at identical points, in Node, Chromium, Cloudflare Workers, Bun and Deno while the revision stays the same. Each figure is read from `createBudget(...).processedBytes` on freshly loaded documents, which the budget lists, except the `loadDocument` figures, which no budget is charged and which are the smallest `maxProcessedBytes` the file loads under, the `prepareFlateImage` and `prepareJpegImage` figures, which are the smallest `maxProcessedBytes` limit the preparation runs under, and the figures named after what they read instead.

| Pinned charge                      | What it charges                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadDocument.paints`              | Loading a file with a classic cross-reference table.                                                                                                                                                                                                                                |
| `loadDocument.objectStreams`       | Loading a file with a cross-reference stream and an object stream.                                                                                                                                                                                                                  |
| `loadDocument.wrongLength`         | Loading a file with a cross-reference stream whose Length is wrong, which searches for its `endstream`.                                                                                                                                                                             |
| `loadDocument.recovered`           | Loading a file whose `startxref` is wrong, which reconstructs the cross-reference data, compares two copies each of a shallow and a 300-level object, reads a stream whose Length points at white space, and repeats the warnings of two object-stream members that share one span. |
| `loadDocument.segments`            | Loading the object-stream file held as segments, cut inside its content stream, a stream, its object stream and its cross-reference stream.                                                                                                                                         |
| `get.stream`                       | `get` of a Flate stream object, which copies its data.                                                                                                                                                                                                                              |
| `get.compressed`                   | `get` of an object in an object stream.                                                                                                                                                                                                                                             |
| `read.stream`                      | `read` of a Flate stream object.                                                                                                                                                                                                                                                    |
| `get.segments`                     | `get` of a Flate stream object whose data spans two segments.                                                                                                                                                                                                                       |
| `get.compressedSegments`           | `get` of an object in an object stream whose data spans two segments.                                                                                                                                                                                                               |
| `set.segments`                     | `set` of a stream whose data is given as two spans.                                                                                                                                                                                                                                 |
| `set.resizable`                    | `set` of a stream whose data is an array in a resizable buffer, which it copies.                                                                                                                                                                                                    |
| `decodeStream.none`                | `decodeStream` of an unfiltered stream.                                                                                                                                                                                                                                             |
| `decodeStream.flate`               | `decodeStream` with FlateDecode.                                                                                                                                                                                                                                                    |
| `decodeStream.flatePng`            | `decodeStream` with FlateDecode and a PNG predictor.                                                                                                                                                                                                                                |
| `decodeStream.lzw`                 | `decodeStream` with LZWDecode.                                                                                                                                                                                                                                                      |
| `decodeStream.lzwTiff`             | `decodeStream` with LZWDecode and the TIFF predictor.                                                                                                                                                                                                                               |
| `decodeStream.asciiHex`            | `decodeStream` with ASCIIHexDecode.                                                                                                                                                                                                                                                 |
| `decodeStream.ascii85`             | `decodeStream` with ASCII85Decode.                                                                                                                                                                                                                                                  |
| `decodeStream.runLength`           | `decodeStream` with RunLengthDecode.                                                                                                                                                                                                                                                |
| `decodeStream.chain`               | `decodeStream` with ASCIIHexDecode followed by FlateDecode.                                                                                                                                                                                                                         |
| `decodeStream.crypt`               | `decodeStream` with the Identity crypt filter followed by FlateDecode.                                                                                                                                                                                                              |
| `decodeStream.wrongLength`         | `decodeStream` of a stream whose Length is wrong, which searches for its `endstream` across several blocks.                                                                                                                                                                         |
| `decodeStream.blankRun`            | `decodeStream` of a stream whose Length is wrong and whose data holds an `endstream` followed by 2,000 spaces, which the search reads to see whether `endobj` follows.                                                                                                              |
| `decodeStream.paddedLength`        | `decodeStream` of a stream whose Length holds, with 3,000 spaces between its data and its `endstream`, which the index reads partly in blocks.                                                                                                                                      |
| `decodeStream.segments`            | `decodeStream` of a Flate stream object whose data spans two segments.                                                                                                                                                                                                              |
| `decodeStream.converted`           | `decodeStream` of an image that `convertToCmyk` converted, which generates its data.                                                                                                                                                                                                |
| `walkPaints.everyDraw`             | `walkPaints` of a page with clips, Indexed and ICCBased colours, tint transforms of function types 0, 2, 3 and 4, a shading, a form drawn four times, an image, an inline image and Type 3 text.                                                                                    |
| `walkPaints.oncePerState`          | The same walk with `forms: 'once-per-state'`.                                                                                                                                                                                                                                       |
| `walkPaints.longNames`             | `walkPaints` with `forms: 'once-per-state'` of a page whose two content streams draw a form 20 times each in a Separation space named by a long ColorSpace resource name: one of 65 bytes after 130 other names, and one of 128 bytes.                                              |
| `walkPaints.tintsRebuilt`          | `walkPaints`, under a `maxDecodedBytes` of 4,096, of a page that selects two Separation spaces in turn, whose tint transforms are built again after the bound on kept transforms dropped them.                                                                                      |
| `walkPaints.stitchingRange`        | `walkPaints` of a page that fills in three tints of a Separation space whose tint transform is a stitching function with a Range of four outputs over another.                                                                                                                      |
| `walkPaints.wrongLength`           | `walkPaints` of a page whose content stream has a wrong Length.                                                                                                                                                                                                                     |
| `walkPaints.inlineFilter`          | `walkPaints` of a page with an inline image whose ASCIIHexDecode filter decides where its data ends.                                                                                                                                                                                |
| `extractText.clips`                | `extractText` of standard and Type 3 text under a rectangular and a curved clip and behind an opaque fill.                                                                                                                                                                          |
| `listColorants.paints`             | `listColorants` of the `walkPaints` page.                                                                                                                                                                                                                                           |
| `listFonts.text`                   | `listFonts` of the `extractText` page, with its fonts' Differences.                                                                                                                                                                                                                 |
| `placePage.paints`                 | `placePage` of the `walkPaints` page into a created document.                                                                                                                                                                                                                       |
| `placePage.structureBytes`         | The `structureBytes` that placement reports, which count against `maxStructureBytes`.                                                                                                                                                                                               |
| `placePage.parts`                  | `placePage` into a created document of a page with content in two streams, a page group, annotations, subset fonts that share a tag, optional content, a structure tree, an output intent and Resources another page inherits.                                                      |
| `placePage.partsStructureBytes`    | The `structureBytes` that the `placePage.parts` placement reports, which count the annotation its resources reach.                                                                                                                                                                  |
| `placePage.arrayStructureBytes`    | The `structureBytes` that `placePage` into a created document reports for a page whose Contents is an array held in an object of its own, which the placement reads and does not copy.                                                                                              |
| `placePage.segments`               | `placePage` of the `walkPaints` page held as segments into a loaded document, and drawing the result there.                                                                                                                                                                         |
| `placePage.loadedTarget`           | `placePage` of the `placePage.parts` page into a loaded document with optional content of its own, and drawing the result there.                                                                                                                                                    |
| `convertToCmyk.paints`             | `convertToCmyk` of the `walkPaints` page.                                                                                                                                                                                                                                           |
| `convertToCmyk.imageBytes`         | The image bytes that conversion charges, from `createBudget(...).imageBytes`.                                                                                                                                                                                                       |
| `save.full`                        | A full rewrite of the `walkPaints` file after replacing its content stream and its page's MediaBox, read with `toBytes`.                                                                                                                                                            |
| `save.fullPacked`                  | The same rewrite with generated object streams.                                                                                                                                                                                                                                     |
| `save.incremental`                 | An incremental save after the same edits.                                                                                                                                                                                                                                           |
| `checkPdfX4.paints`                | `checkPdfX4` of the `walkPaints` file.                                                                                                                                                                                                                                              |
| `compareDocuments.pages`           | `compareDocuments` of two two-page files whose first pages divide the same content between two streams differently and whose second pages and catalogs differ.                                                                                                                      |
| `prepareFlateImage.png`            | `prepareFlateImage` of a Flate image with a PNG predictor.                                                                                                                                                                                                                          |
| `prepareJpegImage.rgb`             | `prepareJpegImage` of a baseline three-component JPEG.                                                                                                                                                                                                                              |
| `budget.firstEntry`                | A budget entered once for `walkPaints` of the `walkPaints` page.                                                                                                                                                                                                                    |
| `budget.bothEntries`               | The same budget after a second entry for `extractText` of that page.                                                                                                                                                                                                                |
| `budget.refusedInside`             | A budget whose entry holds an entry of a second budget with a limit 100 bytes below the charge of `decodeStream` with FlateDecode, which refuses the decode part-way and charges the first budget one byte past the second's limit.                                                 |
| `renderPage.rectangleFill`         | `renderPage` at 72 pixels per inch of a page that fills a rectangle of 29 by 17 pixels: 4 recorded points, 4 flattened segments and 986 cells swept and composited.                                                                                                                 |
| `renderPage.curveFill`             | `renderPage` of a page that fills a path of four curves, 13 recorded points flattened into 33 segments.                                                                                                                                                                             |
| `renderPage.overlappingFill`       | `renderPage` of a page that fills two crossing rectangles wound the same way, scanned in the overlapping mode with 4,352 sample-edge visits.                                                                                                                                        |
| `renderPage.rectangleClips`        | `renderPage` of a page that fills within two nested rectangular clips, 2 clipping paths kept for drawing.                                                                                                                                                                           |
| `renderPage.maskClips`             | `renderPage` of a page that fills within a curved clip and a triangle clip inside it, each scanned into a mask and the triangle's mask intersected with the curve's.                                                                                                                |
| `renderPage.trueTypeText`          | `renderPage` of a page that shows three glyphs of an embedded TrueType font, two of them the same, whose outlines are read once each.                                                                                                                                               |
| `renderPage.compositeGlyph`        | `renderPage` of a page that shows a composite TrueType glyph of two component records, scanned in the overlapping mode.                                                                                                                                                             |
| `renderPage.textClip`              | `renderPage` of a page that adds two TrueType glyphs to a text clip in render mode 7 and fills within it.                                                                                                                                                                           |
| `renderPage.cffText`               | `renderPage` of a page that shows three glyphs of an embedded CFF font, two of them the same.                                                                                                                                                                                       |
| `renderPage.providedFont`          | `renderPage` of the `renderPage.trueTypeText` page with the font program left out and given by `fontProvider`, charged its length once.                                                                                                                                             |
| `renderPage.tintTransforms`        | `renderPage` of a page that fills in two tints of a Separation space with a Type 2 tint transform and one of a space whose Type 4 tint transform fails.                                                                                                                             |
| `renderPage.shading`               | `renderPage` of a page that paints an axial shading, whose Function is evaluated for the flat colour it is drawn in.                                                                                                                                                                |
| `renderPage.repeatedShading`       | `renderPage` of a page that paints a shading three times with `sh` whose Function is a calculator program, built and evaluated at the first paint, each later paint charging its evaluation again without running it.                                                               |
| `renderPage.clipPathsGlyphs`       | `renderPage` of a page that adds 28,772 glyphs of a font with no program to a text clip, past the 4,718,592 bytes of path and glyphs a page's clips may keep, so that the show is refused with `clip-paths` before its glyphs are charged.                                          |
| `renderPage.clipPathsNode`         | `renderPage` of a page that adds 28,771 such glyphs to a text clip and then a clipping path of 9 points, which passes the same bound, so that the path is refused with `clip-paths` before it is charged.                                                                           |
| `renderPage.stroke`                | `renderPage` of a page that strokes a right angle 2 pixels wide, whose outline the stroker emits as segments that filling flattens and scans.                                                                                                                                       |
| `renderPage.dashedStroke`          | `renderPage` of the `renderPage.stroke` page dashed `[3 2]` from a phase of 1, charging the two dash array entries and a step for each dash and gap along the two sides.                                                                                                            |
| `renderPage.segmentLimit`          | `renderPage` of a page that fills a closed curve 3e8 pixels across, whose flattening emits 65,537 segments, each charged, before the segment limit skips the paint.                                                                                                                 |
| `renderPage.flateRgbImage`         | `renderPage` of a page that draws a Flate RGB image of 4 by 4 samples, each a colour of its own, enlarged over 30 by 20 pixels: its inflated bytes, rows and samples, a conversion for each miss of its cache, the cache, and the pixels it reaches.                                |
| `renderPage.reducedGrayImage`      | `renderPage` of a page that draws an unfiltered DeviceGray image of 12 by 6 samples reduced onto 4 by 3 pixels, charging its encoded bytes, each row and its 12 samples, and the 256 codes its converter converts as it is built.                                                   |
| `renderPage.reducedGrayImageBytes` | The image bytes of `renderPage.reducedGrayImage`, its declared size of 72 bytes.                                                                                                                                                                                                    |
| `renderPage.oneBitImage`           | `renderPage` of a page that draws an unfiltered DeviceGray image of 8 by 3 samples of 1 bit enlarged, whose converter converts its 2 codes rather than 256.                                                                                                                         |
| `renderPage.predictorImage`        | `renderPage` of a page that draws a Flate DeviceGray image whose 4 rows carry the PNG Up predictor, charging each predictor row before it is undone and the output undoing it charges.                                                                                              |
| `renderPage.tiffPredictorImage`    | `renderPage` of a page that draws a Flate DeviceRGB image whose 3 rows carry the TIFF predictor, charging each predictor row before it is undone and the output undoing it charges.                                                                                                 |
| `renderPage.cmykImage`             | `renderPage` of a page that draws a Flate DeviceCMYK image of 24 by 16 samples in three colours enlarged, which converts a colour for each of its 3 misses of its cache of 1,024 slots.                                                                                             |
| `renderPage.jpegScans`             | `renderPage` of a page that draws a DeviceRGB JPEG of 16 by 8 samples coded in three scans of one component each, charging its coefficient bytes for each scan before its first row and each row's bytes.                                                                           |
| `renderPage.jpegScansImageBytes`   | The image bytes of `renderPage.jpegScans`, its declared size of 384 bytes.                                                                                                                                                                                                          |
| `renderPage.chainedJpeg`           | `renderPage` of a page that draws a grey JPEG behind ASCIIHexDecode, which the stream decoding decodes whole before the JPEG is read.                                                                                                                                               |
| `renderPage.chainedJpegImageBytes` | The image bytes of `renderPage.chainedJpeg`, its declared size of 64 bytes.                                                                                                                                                                                                         |
| `renderPage.hexImage`              | `renderPage` of a page that draws an ASCIIHexDecode DeviceGray image of 5 by 3 samples, decoded as chunks as its rows are read.                                                                                                                                                     |
| `renderPage.hexImageBytes`         | The image bytes of `renderPage.hexImage`, its declared size of 15 bytes.                                                                                                                                                                                                            |
| `renderPage.streamedImage`         | `renderPage` of a page that draws a RunLengthDecode DeviceGray image of 256 by 512 samples under a clip of its top thirtieth, of whose 131,072 decoded bytes only the first 64 KiB chunk is decoded.                                                                                |
| `renderPage.softMask`              | `renderPage` of a page that draws a Flate RGB image of 6 by 4 samples with a Flate SMask of its size, which is read row by row beside it.                                                                                                                                           |
| `renderPage.softMaskImageBytes`    | The image bytes of `renderPage.softMask`, the declared sizes of the image and its SMask, 72 and 24 bytes.                                                                                                                                                                           |
| `renderPage.smallSoftMask`         | `renderPage` of the `renderPage.softMask` page with an SMask of 3 by 2 samples, which is read and reduced onto a grid of its own, charged its rows and samples.                                                                                                                     |
| `renderPage.damagedSoftMask`       | `renderPage` of the `renderPage.softMask` page with an SMask of 3 by 2 samples whose FlateDecode data has a zlib header of compression method 0, so that no row of the mask is read and the image is drawn as the placeholder.                                                      |
| `renderPage.damagedImageSoftMask`  | `renderPage` of the `renderPage.softMask` page unfiltered, the image's data cut after its first row and its SMask's after its third, so that after the image's damage the mask is read on, each row charged and none drawn, up to its own damage.                                   |
| `renderPage.undecodableSoftMask`   | `renderPage` of the `renderPage.softMask` page with an SMask behind JPXDecode, which draws the placeholder before the image or its mask is read.                                                                                                                                    |
| `renderPage.rgbSoftMask`           | `renderPage` of the `renderPage.softMask` page with an SMask in DeviceRGB, which draws the placeholder before the image or its mask is read.                                                                                                                                        |
| `renderPage.rgbSoftMaskEntries`    | `renderPage` of the `renderPage.rgbSoftMask` page with the SMask's Decode `[0 1]` and Matte `[0 0 0]`, whose items are read and charged before the placeholder is drawn.                                                                                                            |
| `renderPage.d1ColourImage`         | `renderPage` of a page that shows a Type 3 glyph whose `d1` procedure paints a DeviceRGB inline image, which is not read or drawn.                                                                                                                                                  |
| `renderPage.cutJpeg`               | `renderPage` of a page that draws a grey JPEG of 16 by 24 samples whose data ends inside its third MCU row, short of its EOI marker, charging and drawing the two MCU rows decoded before the end and charging the third before its decoding fails.                                 |
| `renderPage.reducedSubsampledJpeg` | `renderPage` of a page that draws a DeviceRGB JPEG of 32 by 32 samples with 2 by 2 subsampled chroma onto 3 by 3 pixels, a reduction past eightfold but short of the sixteenfold its chroma needs for an eighth of its size, so that it is decoded and charged at full scale.       |
| `renderPage.eighthJpegSoftMask`    | `renderPage` of a page that draws a grey JPEG of 16 by 16 samples onto 2 by 2 pixels, at an eighth of its size, with a FlateDecode SMask of its declared size reduced onto a grid of its own from its one opening, its encoded bytes charged once.                                  |
| `renderPage.parentChain`           | `renderPage` with `annotations: 'printable'` of three printing NoView widgets with no appearance: two find their field type Sig through two parents, read through references or direct, and the third through a parent the first kept, without a charge.                            |
| `renderPage.parentCycle`           | `renderPage` with `annotations: 'printable'` of a printing NoView widget with no appearance whose Parent chain returns to a parent field it read, which ends the walk after 3 steps, and which is reported as not drawn.                                                            |
| `renderPage.keptParents`           | `renderPage` with `annotations: 'printable'` of three printing NoView widgets over a chain of 1,025 parent fields, of which the field types of the first 1,024 are kept: the widget that enters at the last one kept takes no step, and the one that enters past them takes one.    |
| `renderPage.offPageImageArrays`    | `renderPage` of a page that draws, a thousand times through nested forms, an image whose indirect Filter and DecodeParms arrays hold 20,000 items each, wholly off the page, so that nothing of its dictionary is read.                                                             |
| `renderPage.offPageImage`          | `renderPage` of a page that draws an image XObject of 2 by 1 samples with a Decode array wholly off the page, so that only the image object is resolved and parsed.                                                                                                                 |
| `renderPage.matteJpeg`             | `renderPage` of the `renderPage.eighthJpegSoftMask` page with a Matte on the SMask, so that the JPEG is decoded and charged at its full size, read row by row with its mask.                                                                                                        |
| `renderPage.clippedImageRows`      | `renderPage` of a page that draws a DeviceGray image of 80 by 24 samples under the clip `0 0 4 2 re W n`, whose 21 rows above the clip are read and charged as rows but not as cells.                                                                                               |
| `renderPage.reducedOneBitImage`    | `renderPage` of a page that draws an unfiltered DeviceGray image of 24 by 12 samples of 1 bit reduced onto 6 by 3 pixels, whose converter converts 256 codes rather than its 2.                                                                                                     |
| `renderPage.reducedIndexedImage`   | `renderPage` of a page that draws an Indexed image of 12 by 8 samples of 2 bits reduced onto 4 by 2 pixels, whose converter converts its 4 indices and whose rows charge one cell a sample.                                                                                         |
| `renderPage.stencilImage`          | `renderPage` of a page that paints a stencil mask of 16 by 8 samples enlarged, each row charging its samples as cells.                                                                                                                                                              |
| `renderPage.twiceDrawnImage`       | `renderPage` of a page that draws an image with a Decode array twice, whose dictionary is read and charged at the first paint only and whose Decode array is read and charged at each paint.                                                                                        |
| `renderPage.colourKeyImage`        | `renderPage` of a page that draws an image with a colour key Mask array twice, whose colour key is read and charged at each paint.                                                                                                                                                  |
| `renderPage.twiceDrawnImageBytes`  | The image bytes of `renderPage.twiceDrawnImage`, its declared size of 12 bytes, charged once for the two paints.                                                                                                                                                                    |
| `renderPage.deviceNImage`          | `renderPage` of a page that draws a DeviceN image of 3 by 1 samples of five colorants, each of whose 3 cells is converted and charged with no cache.                                                                                                                                |
| `renderPage.largeRowCache`         | `renderPage` of a page of 200 by 200 points that draws a Flate RGB image of 200 by 200 samples at its size, whose 40,000 cells size its row converter's cache at its most, 65,536 slots.                                                                                            |
| `renderPage.damagedHexImage`       | `renderPage` of a page that draws an ASCIIHexDecode DeviceGray image whose data turns invalid after 3 rows, whose 120 bytes decoded before the failure are charged and drawn.                                                                                                       |
| `renderPage.damagedFlateImage`     | `renderPage` of a page that draws a FlateDecode DeviceGray image whose data is cut after 70 of its 80 rows, whose 70,000 bytes inflated before the failure, a full chunk among them, are charged and drawn.                                                                         |
| `renderPage.repeatedGlyph`         | `renderPage` of a page that shows one TrueType glyph eight times, whose outline is read once and taken from the cache seven times, each draw charging its points.                                                                                                                   |
| `renderPage.sharedFontProgram`     | `renderPage` of a page that shows two glyphs of an embedded TrueType font and one of a second font dictionary naming the same FontFile2 stream, whose program is read once for both fonts.                                                                                          |
| `renderPage.textClipGlyphs`        | `renderPage` of a page that adds six copies of a composite TrueType glyph to a text clip in render mode 7, each copy's points charged as the union of the boxes is measured and again as it is flattened, and fills a corner within it.                                             |
| `renderPage.textClipMask`          | `renderPage` of a page that adds two TrueType glyphs 30 points apart to a text clip in render mode 7, whose mask over the union of their boxes is charged as cells while the glyphs cover little of it, and fills a corner within it.                                               |
| `renderPage.textClipApproximated`  | `renderPage` of a page that adds 16,385 stacked copies of a TrueType glyph to a text clip in render mode 7, 65,540 segments together, past the 65,536 one path holds, so that the clip is built glyph by glyph, each copy's box charged as cells as it is united into the mask.     |
| `renderPage.failedShadingFunction` | `renderPage` of a page that paints a shading twice with `sh` whose Function names itself, so that the build fails and is charged once, and each paint charges a failed evaluation.                                                                                                  |
| `renderPage.refusedShadingBuild`   | `renderPage` of a page that paints a shading twice with `sh` whose sampled Function decodes past the 4 MiB one shading's build may count, so that the build is refused and charged once, and each paint charges a failed evaluation.                                                |
| `renderPage.clippedFillLimit`      | `renderPage` of a page that fills 13,108 triangles under a clip with a fractional right side, so that clipping the fill to the rectangle would hold 65,540 segments and gives up after charging what it emitted.                                                                    |
| `renderPage.clippedKnockout`       | `renderPage` of a rectangle filled and stroked with `B` under a clip whose right side cuts pixels in half, so that both parts are scanned unclipped and the clip's coverage over the union of their bands is charged as cells.                                                      |
| `renderPage.shadingFunctionArray`  | `renderPage` of a page that paints with `sh` an RGB shading whose Function array names one indirect function twice and another once, and one whose array names four functions for three components and is skipped before any is built.                                              |
| `renderPage.evictedFontProgram`    | `renderPage` with `maxFontBytes` room for two of three embedded TrueType programs of different lengths, shown A, B, A, C, B, so that C's read drops B, the least recently used, which is read again, charged again.                                                                 |
| `renderPage.evictedClipProgram`    | `renderPage` of a page that adds A in an embedded TrueType font and A in a font `fontProvider` gives to a text clip, with `maxFontBytes` room for the provided program alone, which drops the embedded one; each glyph is looked up once, so the dropped program is not read again. |
| `renderPage.forwardedWarnings`     | `renderPage` on a page of 40 `Tw` operators without operands, each forwarded as a `content-unreadable` warning and charged its detail's length.                                                                                                                                     |
| `renderPage.keptFontEntries`       | `renderPage` of a page that shows a glyph in each of 1,025 simple fonts with no program, so that the last font's entry is made while 1,024 are kept and is charged 1 for each of the five entries of its Differences array.                                                         |
| `renderPage.longFilterName`        | `renderPage` of a page that draws a DeviceGray image whose Filter is two references to a name of 300 bytes that names no filter, each item charged 16 bytes and the 256 bytes of the name it spells, drawn as the placeholder.                                                      |
| `renderPage.rowCacheMisses`        | `renderPage` of a page that draws a Flate RGB image of 200 by 4 samples at its size, each row the same 200 colours, whose 800 cells size its row converter's cache at 2,048 slots, each colour that misses the cache charged.                                                       |
| `renderPage.nonNumberDecode`       | `renderPage` of a page that draws a DeviceGray image whose Decode is two names, its two items charged before the first is found not to be a number.                                                                                                                                 |
| `renderPage.nonNameFilter`         | `renderPage` of a page that draws a DeviceGray image whose Filter's second item is a number, its two items charged before the chain is read and refused.                                                                                                                            |
| `renderPage.nullDecodeParms`       | `renderPage` of a page that draws an ASCIIHexDecode DeviceGray image whose DecodeParms refers to a null object, which counts as no item.                                                                                                                                            |
| `renderPage.uncoveredImage`        | `renderPage` of a page that draws an image turned 45° about a pixel corner, its square covering no pixel centre of its box, whose centres are charged and tested, its dictionary read and no sample row read.                                                                       |
| `renderPage.tintTransformBuilds`   | `renderPage` of a page that draws an image in a Separation space it cannot draw at 3 bits a sample and an image whose soft mask is in another Separation space, read as grey, each space's tint transform charged for its build and none evaluated.                                 |
| `renderPage.groupBuffer`           | `renderPage` of a transparency group at `ca 0.5` composited as a unit: 256 bytes for its frame, its buffer of 600 pixels as it is allocated and its dirty box of 70 pixels as it is composited back, one byte for every 4 pixels.                                                   |
| `renderPage.maskedGroup`           | `renderPage` of the `renderPage.groupBuffer` group at alpha 1 under the `renderPage.alphaMask` mask, which buffers it, its dirty box charged again as it is composited back for its multiplication by the mask.                                                                     |
| `renderPage.alphaMask`             | `renderPage` of a fill of 153 pixels under an alpha soft mask of 900: 256 bytes for the mask's frame, its buffer as it is allocated and as it is reduced to bytes, 256 bytes for the mask kept, and the fill's pixels again for their multiplication by it.                         |
| `renderPage.maskedKnockout`        | `renderPage` of a rectangle filled, stroked and knocked out under the `renderPage.alphaMask` mask, the union of the fill's and the stroke's bands charged again for its multiplication by the mask.                                                                                 |
| `renderPage.emptyMask`             | `renderPage` of the `renderPage.alphaMask` mask set under a clip off the page: 256 bytes each for its frame and for the mask kept with no pixels, its group's content discarded.                                                                                                    |
| `renderPage.luminosityMask`        | `renderPage` of a fill of 600 pixels under a luminosity soft mask whose DeviceRGB group of 704 pixels starts filled with its BC, converted at no charge, and whose BC's luminosity multiplies all the fill's pixels by the mask.                                                    |
| `renderPage.iccLuminosityMask`     | `renderPage` of the `renderPage.luminosityMask` page with its group in an ICCBased space, whose profile the colour resolver charges as it reads it.                                                                                                                                 |
| `renderPage.transferFunction`      | `renderPage` of two alpha soft masks sharing one Type 2 transfer function, charged once for its build and for each of its 256 evaluations as a tint transform's, the second mask reading the table kept.                                                                            |
| `renderPage.failedTransfer`        | `renderPage` of an alpha soft mask whose Type 4 transfer function leaves no output, its first evaluation charged with the failure's charge beside it before the mask fails and the fill is drawn unmasked.                                                                          |
| `renderPage.directTransfer`        | `renderPage` of an alpha soft mask whose Type 2 transfer function is a direct dictionary, its values charged as it is built and each of its 256 evaluations charged as a tint transform's.                                                                                          |
| `renderPage.keptFailedTransfer`    | `renderPage` of two alpha soft masks sharing the `renderPage.failedTransfer` transfer function, the first charged for its build and its failed evaluation and the second refused by the failure kept, building and charging nothing more.                                           |

The revision is raised whenever identical input and options are charged differently, including to correct an undercount or an overcharge; a change to a charge that no pinned figure reaches adds a figure with it. A caller that has measured its limits against the library measures them again when the revision changes.

### When a call is refused part way

A refused call leaves the document as it was: `setMetadata`, `writeGtsPdfxOutputIntent`, `preparePdfX4Pages`, `convertToCmyk` and `appendContent` undo the edits they made before the refusal. `set`, `delete`, `object`, `replaceStreamData`, `setBox` and `setLastModified` read what they need before their one edit; `addResource` numbers a new stream before it reads other pages' resources, which loading has already read once.

## Reading font files

```ts
import { parseOpenTypeFont } from '@pdfwright/core';

const font = parseOpenTypeFont(bytes, { maxFontBytes: 32 * 1024 * 1024 });
const width = font.textWidth('Proof 校正', 9);
const lineHeight = ((font.ascent - font.descent + font.lineGap) * 9) / font.unitsPerEm;
```

`parseOpenTypeFont(data: Uint8Array, options?: ParseOpenTypeFontOptions): OpenTypeFont` reads an OpenType font with TrueType or CFF outlines from a raw sfnt (`.ttf` or `.otf`), a WOFF 1.0 file (W3C WOFF File Format 1.0), or one face of a font collection (`.ttc`), inflating compressed WOFF tables with this package's own inflater. `glyphId` searches the decoded `cmap` ranges, with one additional two-byte read for a format 4 segment that uses glyphIdArray. `advanceWidth` reads a decoded array. The handle and its metadata are immutable. `table(tag)` returns a mutable copy of a table's bytes. Every length is in font units unless stated otherwise.

| Member                                 | Contents                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`                               | `'sfnt'`, `'woff'` or `'collection'`, the container read.                                                                                                                                                                                                                                                                                                                              |
| `outlines`                             | `'truetype'` for `glyf` outlines or `'cff'` for a `CFF ` table.                                                                                                                                                                                                                                                                                                                        |
| `unitsPerEm`, `glyphCount`, `bbox`     | `head` unitsPerEm, `maxp` numGlyphs, and the `head` bounding box `[xMin, yMin, xMax, yMax]`.                                                                                                                                                                                                                                                                                           |
| `ascent`, `descent`, `lineGap`         | The default line metrics, with `descent` negative: `OS/2` sTypoAscender, sTypoDescender and sTypoLineGap when fsSelection bit 7 (USE_TYPO_METRICS) is set in a version 4 or later `OS/2` table, otherwise `hhea` ascender, descender and lineGap. When `hhea` gives an ascender and descender of 0, the typo values are used, then usWinAscent and −usWinDescent with a line gap of 0. |
| `lineMetrics`                          | The source of the three values above (`'hhea'`, `'typo'` or `'win'`), the raw `hhea`, typo and Windows values, and whether USE_TYPO_METRICS applies.                                                                                                                                                                                                                                   |
| `xHeight`, `capHeight`, `weightClass`  | `OS/2` sxHeight and sCapHeight (version 2 and later) and usWeightClass, or `undefined`.                                                                                                                                                                                                                                                                                                |
| `italicAngle`, `isFixedPitch`          | From `post`, or `undefined` without one.                                                                                                                                                                                                                                                                                                                                               |
| `postScriptName`, `familyName`         | `name` IDs 6 and 1, from the Windows English (United States) record first, then any other Windows record except the code-page encodings 3, 4 and 5, then the Unicode platform, then ASCII Macintosh Roman.                                                                                                                                                                             |
| `embedding`                            | `OS/2` fsType as `{ fsType, permission, noSubsetting, bitmapOnly }`, where `permission` is `'installable'`, `'restricted'`, `'preview-and-print'` or `'editable'` (the least restrictive bit set). It is reported, never enforced.                                                                                                                                                     |
| `tableTags`, `table(tag)`              | The sorted table tags, and an owned `Uint8Array<ArrayBuffer>` copy of one table (inflated for WOFF) or `undefined`.                                                                                                                                                                                                                                                                    |
| `glyphId(codePoint)`                   | The glyph the Unicode `cmap` subtable (format 12 before format 4) maps a code point to, 0 when it maps nothing or a glyph past `glyphCount`.                                                                                                                                                                                                                                           |
| `hasGlyph(codePoint)`                  | Whether `glyphId(codePoint)` is nonzero, as a boolean.                                                                                                                                                                                                                                                                                                                                 |
| `advanceWidth(glyphId)`                | The `hmtx` advance width; glyphs at or past numberOfHMetrics take the last one listed.                                                                                                                                                                                                                                                                                                 |
| `verticalMetrics(glyphId)`             | `{ advanceHeight, topSideBearing, originY }` from the vertical tables, or `undefined` when both `vhea` and `vmtx` are absent.                                                                                                                                                                                                                                                          |
| `verticalAlternate(glyphId, options?)` | The glyph the `GSUB` `vert` feature substitutes for the glyph under `options.script` and `options.language`, or the glyph itself; see [vertical alternates](#vertical-alternates).                                                                                                                                                                                                     |
| `textWidth(text, fontSize, options?)`  | The sum of the advance widths of the string's glyphs, divided by `unitsPerEm` and multiplied by `fontSize`.                                                                                                                                                                                                                                                                            |

`textWidth` measures base-and-mark clusters as `show` draws them, including canonical composition where the composed glyphs exist. Attached nonspacing and enclosing marks that remain after composition have zero advance by default and nominal advance with `{ marks: 'leave' }`. An unmapped character that advances adds the width of glyph 0 (.notdef). Variation selectors U+FE00–U+FE0F, U+E0100–U+E01EF and Mongolian free variation selectors U+180B–U+180D and U+180F add no advance and can substitute a format 14 variant for the preceding glyph. See [combining marks](#combining-marks).

`verticalMetrics` reads the unsigned `vmtx` advance height and signed top side bearing. Glyphs at or past `vhea` numOfLongVerMetrics share the last advance height and have their own bearings. For TrueType outlines, `originY` adds the bearing to `glyf` yMax, using zero for yMax when a glyph has no outline data. For composite TrueType glyphs with `USE_MY_METRICS`, the values still come from the composite’s own `vmtx` metrics and `glyf` bounds. OpenType limits the flag to horizontal metrics, so a rasteriser that applies it vertically can report different values. See the [OpenType `glyf` chapter](https://learn.microsoft.com/en-us/typography/opentype/spec/glyf#composite-glyph-description).

For CFF outlines, `VORG` supplies the origin through its glyph override or default value. Without `VORG`, the origin is the top of the glyph’s charstring box after its FontMatrix, in font units, plus its top side bearing; a tolerated shear of y by x moves that top by the shear times the box’s left or right edge, whichever gives the higher top, so the origin is taken from the sheared box and can lie above the sheared outline’s top by at most the shear’s magnitude times the box’s width. An empty outline uses zero for yMax. The origin falls back to the `OS/2` typographic ascender (sTypoAscender), then the `hhea` ascender, for a refused charstring walk, a charstring that uses `random`, a scaled box wider or taller than 16 ems, a top more than 16 ems above or below the baseline, or a FontMatrix that translates, has an axis scale that is not positive, or shears by more than a thousandth of 1 / unitsPerEm, the tolerance `embedFont` admits. Each parsed font keeps at most one walk result per glyph, up to 65,535 entries, shared by vertical metrics and mark placement until the parsed font and its embedded handles are released.

When either vertical metrics table is present, both are required. The reader accepts `vhea` versions 1.0 and 1.1 with one to `glyphCount` long metrics. For CFF, the reader uses the `VORG` 1.0 fields for any minor version of major version 1, with at most `glyphCount` overrides in strictly increasing glyph ID order. Short vertical tables throw `ParseError` with reason `font-truncated`. Invalid fields and a missing member of the `vhea` and `vmtx` pair throw `ParseError` with reason `font-invalid`. `verticalMetrics` throws `InvalidArgumentError` with reason `glyph-id` for an ID outside the integer range `0` to `glyphCount − 1`.

The `ascent` rule follows the OpenType `OS/2` chapter: its fsSelection entry recommends the typo values when USE_TYPO_METRICS is set, and its version notes say to ignore that bit before version 4. The fallbacks when `hhea` holds zeros are the ones FreeType applies. FreeType also honours the bit in an `OS/2` table older than version 4; this reader follows the specification there.

The tables are checked as the OpenType chapters lay them out: tables begin on 4-byte boundaries (except in a collection, whose files in circulation place tables at any offset, as WenQuanYi Zen Hei does) and no two tables of one font overlap, `maxp` is version 1.0 and 32 bytes for TrueType outlines and version 0.5 for CFF outlines, an `OS/2` table holds every field of its version (a version 0 table may stop at usLastCharIndex, as legacy fonts do), and the `post` header is 32 bytes. `OS/2`, `post` and `name` may be absent, as they are in some Apple TrueType fonts that FreeType reads; their values are then `undefined`.

A font with CFF outlines takes its advance widths from `hmtx` as a TrueType font does, and its `CFF ` table is checked as Adobe Technical Note #5176 lays it out, without reading any charstring: a header of major version 1 with a hdrSize of at least 4, a Name INDEX and a Top DICT INDEX of one entry each, which OpenType requires, every INDEX with an offSize from 1 to 4, a first offset of 1, offsets that never decrease and data inside the table, a CharStrings INDEX of one charstring per glyph, CharstringType 2, DICT operands that end inside their DICT, with real numbers a double can hold, the operand count of each operator that takes a fixed number, every offset of a structure it reads inside the table, and an Encoding offset of a name-keyed font, a charset whose identifiers cover every glyph (a predefined charset names at most 229, 166 or 87 glyphs and only a name-keyed font may use one, a name-keyed font's SIDs name a standard string or one of its String INDEX, and a CID may not pass 65535), and the Private DICT of a name-keyed font or the FDArray, FDSelect (format 0, or format 3 with ranges from glyph 0 that increase to a sentinel equal to the glyph count) and each Font DICT's Private DICT of a CID-keyed one, with every local Subr INDEX. Private DICTs and local Subr INDEXes that several Font DICTs name are read once, and ones that overlap without coinciding are refused, so the work is linear in the table.

| CFF format limit                                                      | Value | Error                       |
| --------------------------------------------------------------------- | ----: | --------------------------- |
| Operands before one DICT operator (Adobe Technical Note #5176, 4)     |    48 | `ParseError` `font-invalid` |
| Font DICTs in an FDArray, since FDSelect stores an FD index in a byte |   256 | `ParseError` `font-invalid` |

| Condition                                                                                                          | Error                     | Reason                                                                                 |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------- | -------------------------------------------------------------------------------------- |
| A structure or table runs past the end of the file                                                                 | `ParseError`              | `'font-truncated'`                                                                     |
| A required table (`cmap`, `head`, `hhea`, `hmtx`, `maxp`, and `glyf` and `loca` or `CFF `) is absent               | `ParseError`              | `'font-missing-cmap'`, `'font-missing-glyf'`, `'font-missing-cff'`, … naming the table |
| Any other malformed structure or value, including each WOFF 1.0 header, directory, layout and inflation rule       | `ParseError`              | `'font-invalid'`                                                                       |
| CFF2 outlines, a WOFF 1.0 flavor `ttcf`, a WOFF2 file, or a WOFF flavor that is no sfnt version                    | `UnsupportedFeatureError` | `'font-cff2'`, `'font-collection'`, `'font-woff2'`, `'font-flavor'`                    |
| A synthetic CFF font, whose Top DICT has SyntheticBase                                                             | `UnsupportedFeatureError` | `'font-cff-synthetic'`                                                                 |
| A collection read without `face`                                                                                   | `InvalidArgumentError`    | `'font-face-required'`                                                                 |
| A `face` index or PostScript name the file does not have, or an index that is not a safe integer of 0 or more      | `InvalidArgumentError`    | `'font-face'`                                                                          |
| No Unicode `cmap` subtable of format 4 or 12, as in a symbol font                                                  | `UnsupportedFeatureError` | `'font-cmap'`                                                                          |
| A size past a limit below                                                                                          | `ResourceLimitError`      | `'max-font-bytes'`, `'max-font-tables'`, `'max-font-faces'`, `'max-font-name-records'` |
| A `GSUB` structure `verticalAlternate` reads past one of the three vertical limits below                           | `ResourceLimitError`      | `'max-vertical-lookups'`, `'max-coverage-records'`, `'max-vertical-substitutions'`     |
| A format 14 `cmap` subtable of more than 16,384 selector records, default ranges and non-default mappings          | `ResourceLimitError`      | `'cmap-variation-entries'`                                                             |
| A limit that is not a positive integer, a glyph ID outside the font, or a font size that is negative or not finite | `InvalidArgumentError`    |                                                                                        |

`ParseError.offset` is the byte offset in the file for the container, and the offset in the table for a problem inside one.

| Limit                                                                                                                         |   Default | Option                     |
| ----------------------------------------------------------------------------------------------------------------------------- | --------: | -------------------------- |
| Bytes of the font after unwrapping: the file for an sfnt or a collection, and both totalSfntSize and the tables' sum for WOFF |    64 MiB | `maxFontBytes`             |
| Entries in each table directory                                                                                               |       256 | `maxFontTables`            |
| Fonts in a collection header, checked before its offset array is read                                                         |       256 | `maxFontFaces`             |
| Records of the `name` tables read to list faces or select one by name, a table that faces list at one range counted once      | 1,048,576 | `maxFontNameRecords`       |
| Distinct lookups the `GSUB` `vert` features name, read by `verticalAlternate`                                                 |       256 | `maxVerticalLookups`       |
| Glyph IDs or range records in one Coverage table of those lookups                                                             |    16,384 | `maxCoverageRecords`       |
| Glyphs the Coverage tables of their single substitutions cover in all, each subtable of each lookup counted once              |   131,072 | `maxVerticalSubstitutions` |

A WOFF file's sizes are checked against `maxFontBytes` before any table is inflated. With `copyInput: false` the handle reads the caller's buffer instead of a copy, and the buffer must not change while the handle is in use. A face of a collection copies only its own tables.

### Vertical alternates

`verticalAlternate(glyphId, { script?, language? })` returns the vertical alternate of a glyph: the glyph that the single substitutions of the `GSUB` `vert` feature turn it into, or the glyph itself when they do not substitute it or the font has no `GSUB` table. This is the only part of `GSUB` the library reads: it does no other substitution, kerning or shaping. `show` applies it with a vertical handle, as [Vertical writing](#vertical-writing) describes, and `drawGlyphs`, `textWidth` and `show` with a horizontal handle do not use it.

```ts
import { parseOpenTypeFont } from '@pdfwright/core';

const font = parseOpenTypeFont(bytes);
const comma = font.glyphId(0x3001);
const upright = font.verticalAlternate(comma, { script: 'kana', language: 'JAN' });
```

- **Script and language system.** `script` and `language` are OpenType tags of one to four printable ASCII characters, padded with spaces, such as `kana`, `hani` or `latn` and `JAN`, `KOR` or `ZHS`. `script` defaults to `DFLT` and `language` to the default language system. A call selects the features it applies in these steps, where the steps the OpenType Layout Common Table Formats chapter defines cite it, and the others go beyond it and follow HarfBuzz, which Chromium and Firefox shape text with:
  1. The requested script's Script table, else the `DFLT` one (ScriptList table). A ScriptRecord whose offset is NULL selects an empty Script table, as HarfBuzz reads it, rather than falling back to `DFLT`; the chapter allows NULL only for the default language system.
  2. Else the `latn` Script table, which HarfBuzz falls back to for fonts that put their features there alone: IPAGothic and IPAPGothic list only `hani`, `kana` and `latn`, so a call without a script reads their `latn` Script table and gives the vertical forms of 、。「」ー.
  3. Within the Script table, the requested language system, else the default one (Script table). A LangSysRecord whose offset is NULL selects a language system that names no feature, as HarfBuzz reads it, rather than the default one. Noto CJK's language systems differ in their `vert` lookups, and each face's default is its own region's.
  4. The `vert` features the language system lists, and its required feature when that is a `vert` feature (LangSys table). Where it lists several `vert` features, the lookups of all of them apply, whereas HarfBuzz applies only the first it lists.
  5. When no Script table was found, the call reaches no language system, or the language system lists no `vert` feature, the first `vert` feature of the FeatureList as well, as HarfBuzz searches the whole FeatureList for `vert`: a Japanese font that lists `vert` only under `hani` and `kana` gives its vertical forms to a call without a script. A listed `vert` feature with no lookups counts as listed, and a required one does not.
- **`vert` only.** Only `vert` is read, not `vrt2`. The feature registry describes `vrt2` as a superset of `vert` that also substitutes rotated forms of proportional glyphs, which a text engine that rotates such text itself does not want, and fonts give `vrt2` fewer vertical forms than `vert`: in Noto CJK, `vrt2` leaves ： horizontal in the Japanese face, ！：；？ in the Korean face and the curly quotes in the Chinese faces. A text engine that sets upright glyphs top to bottom, HarfBuzz among them, applies `vert`.
- **Lookups.** The lookups of the selected features apply once each in LookupList order, each to the result of the one before, and the first subtable of a lookup that covers the glyph decides. Single substitution (lookup type 1, formats 1 and 2), directly or in an extension lookup (type 7), is the only lookup type read; a lookup of another type substitutes nothing. Lookup flags are not applied, since they need `GDEF`, which is not read, and the FeatureVariations table of a version 1.1 header is not read. Every installed font checked (Noto Sans and Serif CJK, IPAGothic and IPAPGothic) uses only single substitution in these features.
- **When it is read.** The `GSUB` header, the three lists, every Script table a script tag selects, the LangSys tables they name, and every lookup a `vert` feature names are checked and read on the first call, whatever it selects, and the handle keeps the substitutions; a language system's features are resolved to its lookups on the first call that selects it. A header, list, `vert` Feature table or lookup that fails to read refuses every call. A Script or LangSys table that fails to read is refused only by the calls that select it, and its verdict is reached on the first call, so it never depends on which selections came first. A failure throws the same error on every call, and does not stop the font from parsing or measuring. Making a vertical handle with `embedFont` makes these calls for every script tag `show` chooses between, so it reads the table too.
- **Work.** A table that several records name is read once, and a list or table that would take the sum of their sizes past the bytes `GSUB` holds is refused, which only tables that overlap without coinciding can reach. The distinct Script tables are counted in increasing offset order and then the distinct LangSys tables they name, in increasing offset order, and a refused table is not counted. So a table is refused when the tables counted before it leave too few bytes for it, whether or not it overlaps another itself, and which tables are refused does not depend on the order of the records or of the calls. So the reads of every call together are linear in the bytes of the table, apart from the glyphs its Coverage tables cover, which the limits bound. The first `vert` feature is read with the others on the first call and its lookups count against `maxVerticalLookups`, so step 5 reads nothing more. Resolving one language system makes a number of Set additions linear in its LangSys table and the Feature tables it names, the first `vert` feature included, and resolving every language system of a font makes about `maxVerticalLookups`/2 per byte of `GSUB` in all at most, 128 at the default.

Every offset and count is checked against the table. A structure past its end throws `ParseError` with reason `font-truncated`, and a major version other than 1, a Coverage or subtable format other than 1 or 2, Coverage glyphs or ranges that do not increase, a startCoverageIndex other than the number of glyphs the ranges before it cover, a substitute count other than the coverage's, a glyph or substitute at or past `glyphCount`, a lookup index past the LookupList, an extension that wraps another extension or a lookup whose extensions wrap different types, or lists, Feature, Lookup, Script and LangSys tables whose sizes add up to more bytes than `GSUB` holds, which only tables that overlap without coinciding can, throws `ParseError` with reason `font-invalid`; `offset` is the offset in `GSUB`. A required or listed feature index past the FeatureList names no feature and is skipped, as HarfBuzz reads it, since fonts such as GNU Unifont require feature 0 of an empty FeatureList. A glyph ID outside the font throws `InvalidArgumentError` with reason `glyph-id`, and a malformed tag with reason `layout-tag`.

A NULL offset is never read as the offset of a table (the OpenType font file chapter, Data Types), though among the offsets read here the chapters allow it only for the default language system and the FeatureVariations table. A NULL offset is read as follows.

- **ScriptList, FeatureList or LookupList offset.** An empty list, as HarfBuzz reads it.
- **ScriptRecord or LangSysRecord offset.** An empty table, as steps 1 and 3 describe and HarfBuzz reads it.
- **Feature offset.** A `vert` feature with no lookups, which counts as listed and can be the first `vert` feature, as HarfBuzz reads it.
- **LookupList offset.** A lookup that substitutes nothing, as HarfBuzz reads it.
- **Subtable offset in a single substitution lookup.** No subtable, so the lookup's other subtables apply, as HarfBuzz reads it.
- **Subtable offset in an extension lookup.** A lookup that substitutes nothing when another of its subtables wraps a subtable, as HarfBuzz drops such a lookup; otherwise no subtable, as HarfBuzz reads it.
- **extensionOffset.** `ParseError` with reason `font-invalid` when another subtable of the lookup wraps a subtable, of any type, including one this reader does not otherwise read, such as a ligature substitution, where HarfBuzz discards the whole `GSUB` table; otherwise no subtable, as HarfBuzz reads it. The extension subtable's extensionLookupType is still checked, so extension subtables that name different types refuse the table, as they do without NULL offsets, where HarfBuzz substitutes nothing.
- **Coverage offset of a format 2 subtable.** A Coverage table that covers no glyph, so the subtable substitutes nothing, as HarfBuzz reads it. Its substitute array is still checked, and one that runs past the end of the table throws `font-truncated`, as any structure past the end does, where HarfBuzz drops that subtable alone.
- **Coverage offset of a format 1 subtable.** A Coverage table that covers no glyph, so the font's other subtables and lookups apply. HarfBuzz discards the whole `GSUB` table here, because its sanitizer charges the empty coverage as about 2³¹ operations.

### Font collections

```ts
import { listFontFaces, parseOpenTypeFont } from '@pdfwright/core';

const faces = listFontFaces(bytes);
const mono = parseOpenTypeFont(bytes, { face: 'WenQuanYiZenHeiMono' });
```

A font collection (the OpenType font file chapter, TTC Header, versions 1.0 and 2.0) holds several fonts that may share tables. `parseOpenTypeFont` reads the one the `face` option selects: an index from 0, or a PostScript name (`name` ID 6) compared exactly, which takes the first face that has it. A collection read without `face` throws `InvalidArgumentError` with reason `font-face-required` rather than taking face 0, because which regional or stylistic variant comes first differs between families. A single font is face 0, so `face: 0` or its own PostScript name reads it, and any other `face` throws with reason `font-face`. Selecting by index reads the header and that face's table directory; selecting by name reads every face's directory and `name` table first. Faces may list one `name` table at exactly one offset and length, which is read once; two faces' `name` tables that overlap otherwise throw `ParseError` with reason `font-name-overlap` before either is read. Faces with TrueType or CFF outlines are read; a face with CFF2 outlines throws `UnsupportedFeatureError` with reason `font-cff2`. A face of a collection embeds as the same font read alone would.

`listFontFaces(data: Uint8Array, options?: ListFontFacesOptions): ReadonlyArray<FontFileFace>` lists the faces of a collection in header order, or the one face of an sfnt or WOFF 1.0 file, as frozen `{ index, postScriptName, familyName, outlines }` entries, where `outlines` is `'truetype'`, `'cff'` or `'cff2'` and the names are `undefined` when a face has none readable. It reads each face's table directory and `name` table, and a `name` table that several faces list at the same offset and length once (a WOFF 1.0 file has all its tables inflated); it takes the `maxFontBytes`, `maxFontTables`, `maxFontFaces` and `maxFontNameRecords` limits above and throws the same errors for a malformed container. Listing, like selecting by name, reads at most `maxFontFaces` × `maxFontTables` directory records and `maxFontNameRecords` name records, whatever the file declares.

## Embedding fonts

```ts
import { createDocument, embedFont, parseOpenTypeFont } from '@pdfwright/core';

const document = createDocument();
const font = embedFont(document, parseOpenTypeFont(bytes));
```

`embedFont(document: PdfDocument | LoadedDocument, font: OpenTypeFont, options?: EmbedFontOptions): PdfFont` embeds a font read by `parseOpenTypeFont` as a Type 0 font with Identity-H encoding, or with Identity-V encoding when `writingMode` is `'vertical'` (ISO 32000-1:2008, 9.7 and 9.7.5.2, Table 118): a font with TrueType outlines over a CIDFontType2 descendant, and a font with CFF outlines, CID-keyed, such as the Japanese OpenType fonts, or name-keyed, such as the URW base35 fonts, over a CIDFontType0 descendant. The handle is opaque and belongs to that document; embedding the same font in the same document again with the same writing mode returns the same handle. A font's horizontal and vertical handles are two Type 0 fonts over one CIDFont, descriptor, program and ToUnicode CMap, so they share the font's CIDs and every per-font limit, and the program holds the glyphs either drew. The font's objects are written once content shows text with it, and a font no content shows is not written; a Type 0 font of a writing mode no content draws is not written either.

`writingMode` is `'horizontal'` by default. A vertical handle needs a font with `vhea` and `vmtx`. A font without these metrics, such as DejaVu, Liberation, the URW base35 fonts or WenQuanYi Zen Hei Mono, throws `UnsupportedFeatureError` with reason `font-no-vertical-metrics`. `language` is the OpenType language system tag, such as `JAN`, whose `vert` substitutions `show` applies with a vertical handle, the default language system when it is left out. A `language` that is not an OpenType tag throws `InvalidArgumentError` with reason `layout-tag`, and one given for a horizontal handle, or one other than that of the vertical handle already issued for the font, with reason `font-language`; `JAN` and `JAN ` name the same language system. A vertical handle resolves the `vert` substitutions of all eight script tags `show` chooses between, under its language system, when it is made, so a malformed `GSUB` table, or one past the limits of [vertical alternates](#vertical-alternates), throws from `embedFont` and never from `show`.

Each distinct pair of original glyph ID and source text gets the next CID from 1 as text is recorded, and content shows it as a two-byte code that Identity-H or Identity-V maps to the equal CID. The ToUnicode CMap retains distinct sources for a shared glyph, including precomposed and decomposed spellings of the same character. Clusters drawn with multiple glyphs use ActualText. Marks positioned by `show` have dedicated CIDs.

Six objects are written per TrueType font: the Type 0 font, the CIDFont with `CIDSystemInfo` Adobe-Identity-0, `DW` and `W`, the font descriptor, the font program as `FontFile2`, the ToUnicode CMap named Adobe-Identity-UCS, and a `CIDToGIDMap` stream. A CFF font writes the same first five, with the program as `FontFile3` with Subtype `CIDFontType0C` (Table 126), and no `CIDToGIDMap`, which Table 117 gives CIDFontType2 fonts only; its Type 0 `BaseFont` is the CIDFont's followed by `-Identity-H`, or `-Identity-V` for the vertical Type 0 font, as Table 121 asks. A font drawn with both handles writes one more object, the second Type 0 font, which names the same CIDFont and ToUnicode CMap. Metrics are in glyph space, 1000 units to the em: `W` lists every CID whose width differs from `DW`, the most frequent width rounded, at the save's fraction digits. A font with marks positioned by `show` uses the precision at which the content was written, so the widths and the relative adjustments agree, and so does a font whose vertical Type 0 font is written.

When the vertical Type 0 font is written, the CIDFont also has `DW2` and `W2` (9.7.4.3, Table 117), from the `vmtx` advance heights and the vertical origins: `DW2` is the most frequent pair of vertical origin and vertical displacement w1y, ties going to the pair of the lowest CID, and `W2` lists every CID whose pair differs from it, with its position vector's vx, half the width `W` gives it, written explicitly, choosing between the two forms of 9.7.4.3 so that the array is shortest. These values are written at the precision of the content, vx at one more fraction digit, so that `drawGlyphs` places glyphs by the position vectors a reader takes from them. A document that draws only horizontal handles writes no vertical metrics and no second Type 0 font, and a vertical handle no content draws adds no object. The descriptor's `Flags` are Symbolic, plus FixedPitch and Italic from `post`; `CapHeight` is `OS/2` sCapHeight, else, for TrueType outlines, the top of the glyph of H, else the ascent; `StemV` is a CFF font's StdVW, from the first Private DICT written whose StdVW gives a StemV from 0 to 1,000 glyph-space units (a stem no wider than the em), and otherwise, as for TrueType, which does not store it, is estimated from usWeightClass, or 80 without `OS/2`.

The program is a subset that keeps the glyphs shown and every glyph their composite descriptions place, under their original glyph IDs, with a six-letter subset tag before the name (9.6.4). It keeps `head`, `hhea`, `loca`, `maxp`, `glyf`, `hmtx` and, when the font has them, `cvt `, `fpgm`, `prep` and `OS/2`, the tables 9.9 requires plus the embedding permissions; it drops `cmap`, which 9.9 forbids for a CIDFont, and every other table, so a variable font is drawn at its default instance. A CFF font's program is a new CID-keyed CFF font, written on each build, in which glyph c draws CID c: glyph 0 is the font's `.notdef`, the charset is the identity, and the ROS is Adobe-Identity-0, so the codes stay the CIDs above. A glyph shown under several CIDs is held once for each, since a CIDFontType0 font has no `CIDToGIDMap`. FDSelect maps each glyph to a Font DICT of the font's FDs it uses, each with its FontMatrix and its Private DICT; a name-keyed font becomes CID-keyed this way, with its Private DICT under one Font DICT and its FontMatrix in the Top DICT, and its Encoding and glyph names left out. The Top DICT and Font DICTs keep only their numeric font operators, so the font's names, notices and unique IDs are left out. Only the global subroutines and the local subroutines of each Subr INDEX that the glyphs' charstrings reach are kept, numbered from 0 in source order, and each call's subroutine number is rewritten for the new number and the bias of the new count (Adobe Technical Note #5177, 4.7); a Private DICT whose glyphs reach none of its local subroutines has no `Subrs`. A global subroutine's call of a local one names a subroutine of the calling glyph's Font DICT, so where glyphs of Font DICTs with different local Subr INDEXes reach one global subroutine that calls local ones, those INDEXes are kept whole under their own numbers. Every subroutine is kept whole under its own number when a call's subroutine number is computed rather than written just before the call, when glyphs give one subroutine's hint mask different lengths, when a renumbered charstring would pass 65,535 bytes, or when the walks below would pass the budget of the build. With 26 and 1,000 distinct kanji shown at 10 pt, a page in Noto Sans CJK JP Regular takes 4,104 and 181,910 bytes, and in Noto Serif CJK JP Bold 5,143 and 272,620. Text in these fonts is extracted through the ToUnicode CMap. With no `cmap` in the program, `matchText` has no font data to cross-check a glyph's text against, so it reports such text as `unverified`, with a `glyph-unchecked` difference for each font, even when the text agrees.

| `OS/2` fsType                                   | Default (`embeddingRights: 'from-font'`)                                                                             | `embeddingRights: 'granted'` |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| Installable, Editable, Preview & Print, or none | Embedded                                                                                                             | Embedded                     |
| Restricted License only (bit 1)                 | `ValidationError` `'font-embedding-restricted'`                                                                      | Embedded                     |
| Bitmap embedding only (bit 9, version 2 and up) | `ValidationError` `'font-embedding-restricted'`                                                                      | Embedded                     |
| No subsetting (bit 8, version 2 and up)         | Embedded whole, without `cmap` and without a tag; a CFF font throws `UnsupportedFeatureError` `'font-no-subsetting'` | The same                     |

A created document numbers each drawn font's block of objects after its groups, six for a TrueType font and five for a CFF font, in the order the fonts were first embedded, and builds them on each save; two saves give the same bytes. A block's first object is the horizontal Type 0 font when content draws the horizontal handle, else the vertical one, and the vertical Type 0 font of a font drawn both ways is one more object after all the blocks. In a loaded document the first append that shows a font adds it to the page's `Font` resources and reserves its block, and appending content only records the characters it shows, directly or through a group. The block's first object is the horizontal Type 0 font when the content that reserves it, the appended content or a group it writes for the first time, draws the horizontal handle itself, else the vertical one; the other writing mode's Type 0 font is one object reserved by the first append that draws it, and the font's objects are built again to name it. A font whose characters changed is built when the next call that may read the document starts, inside that call's operation: `get`, `extractText`, `listFonts`, `setMetadata`, `save` and every other call on the document except `appendContent`. So N appends with no read between them cost one build, and a read after each append costs one build each, which is the caller's choice; nothing ever reads a reserved, unbuilt object. CIDs only grow, so earlier content stays valid. Since Table 28 makes the catalog Version entry PDF 1.4, a save raises a file below PDF 1.3, the version a TrueType program for a CIDFontType2 font and a CFF program for a CIDFontType0 font need (Table 126), with a catalog Version of 1.4 and the warning `version-raised`. The subset tag comes from the MD5 of the subset program and the name, and moves to the next free tag in base-26 order when another font of this writer, or a font the loaded file already held when the first font was embedded, holds it.

| Condition                                                                                                                                                                                                                                                    | Error                              | Reason                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| More than 65,535 distinct glyph-and-text pairs in one embedded font, or 65,534 with CFF outlines                                                                                                                                                             | `ResourceLimitError`               | `'font-character-codes'`                                                                                                 |
| Charstrings of a CFF font's program, one per pair and one for `.notdef`, past the font's `CFF ` table length                                                                                                                                                 | `ResourceLimitError`               | `'font-program-bytes'`                                                                                                   |
| CFF outlines whose fsType forbids subsetting                                                                                                                                                                                                                 | `UnsupportedFeatureError`          | `'font-no-subsetting'`                                                                                                   |
| A glyph of a name-keyed CFF font shown, or its `.notdef`, that ends with the deprecated seac form of endchar, four arguments that name StandardEncoding codes (Adobe Technical Note #5177, Appendix C), or that calls a subroutine by a number it computes   | `UnsupportedFeatureError`          | `'font-cff-seac'`                                                                                                        |
| A glyph of a name-keyed CFF font shown, or its `.notdef`, whose charstring the walk below stops in other than at its step budget, calls nested more than 10 deep included                                                                                    | `ParseError`                       | `'font-invalid'`                                                                                                         |
| A walk of a glyph of a name-keyed CFF font shown, or of its `.notdef`, with the subroutines it calls, of more than 4,096 steps plus 64 for each byte of its charstring                                                                                       | `ResourceLimitError`               | `'font-charstring-steps'`                                                                                                |
| A CFF FontMatrix, of the Top DICT and a Font DICT together, other than 1/unitsPerEm within a thousandth of that scale, at most one glyph-space unit across the em, so that a FontMatrix written with few digits passes, or any FontMatrix with a translation | `UnsupportedFeatureError`          | `'font-cff-font-matrix'`                                                                                                 |
| More than 1 MiB of UTF-16 mapping text retained in one embedded font                                                                                                                                                                                         | `ResourceLimitError`               | `'font-unicode-bytes'`                                                                                                   |
| Composite glyphs nested more than 32 deep                                                                                                                                                                                                                    | `ResourceLimitError`               | `'glyph-component-depth'`                                                                                                |
| A component record or composite instructions past the glyph's data, a component ID past numGlyphs, a cycle                                                                                                                                                   | `ParseError`                       | `'font-invalid'`                                                                                                         |
| Restricted or bitmap-only fsType without `'granted'`                                                                                                                                                                                                         | `ValidationError`                  | `'font-embedding-restricted'`                                                                                            |
| A vertical handle of a font without `vhea` and `vmtx`                                                                                                                                                                                                        | `UnsupportedFeatureError`          | `'font-no-vertical-metrics'`                                                                                             |
| A `language` that is not an OpenType tag                                                                                                                                                                                                                     | `InvalidArgumentError`             | `'layout-tag'`                                                                                                           |
| A `language` for a horizontal handle, or one other than that of the font's vertical handle already issued                                                                                                                                                    | `InvalidArgumentError`             | `'font-language'`                                                                                                        |
| A vertical handle of a font whose `GSUB` fails to read, or passes its limits, for any of the eight script tags under the handle's language system                                                                                                            | `ParseError`, `ResourceLimitError` | `'font-invalid'`, `'font-truncated'`, `'max-vertical-lookups'`, `'max-coverage-records'`, `'max-vertical-substitutions'` |
| A document or font this library did not make, or another `embeddingRights` or `writingMode`                                                                                                                                                                  | `InvalidArgumentError`             |                                                                                                                          |

Each build is linear in the font's `loca`, `hmtx` and kept glyph data plus the characters shown, and `maxFontBytes` already bounds the font. A CFF font's program holds its charstrings, whose bytes as the font holds them `font-program-bytes` bounds and which renumbered subroutine calls lengthen to at most twice that, since an operand of one byte or more becomes one of at most three before an operator, plus at most the font's subroutines and Private DICTs once each, since `parseOpenTypeFont` refuses local Subr INDEXes that overlap. A glyph's composite description is checked when text first shows it, so a malformed glyph refuses that text and a build never fails on it. Each build walks the charstring of each distinct CFF glyph shown, and `.notdef`'s, with the subroutines it calls, as Adobe Technical Note #5177 defines it, to find the subroutines the program keeps. The walk stops at a reserved operator, a number or hint mask past its end, more than 48 arguments or 96 stem hints, a stem hint declared after the first hint mask or moveto, an operator whose argument count its pattern does not allow, a line or curve before the first moveto, a subroutine number that names no subroutine or a `callsubr` with no local subroutines, a charstring without `endchar` or a subroutine without `return` or `endchar`, a charstring longer than 65,535 bytes, a division by zero, the square root of a negative number, an `index`, `roll` or transient array element out of range, the seac form of `endchar`, calls nested more than 10 deep, and past its step budget. What a stopped walk does depends on how the font is keyed. For a CID-keyed font it refuses nothing, since readers draw many such charstrings: the program keeps every subroutine whole under its own number, as the font holds them, and its charstrings as the font has them. A name-keyed font is written CID-keyed, where the seac form, which composes glyphs by StandardEncoding codes, would compose whichever glyphs hold those numbers as CIDs, so content that first shows one of its glyphs, or the first show of the font for its `.notdef`, throws unless the walk reaches the glyph's end without that form: `font-cff-seac` for the seac form and for a call whose subroutine number the charstring computes, which a reader's own arithmetic or `random` may resolve to another subroutine, `font-charstring-steps` past the step budget, and `font-invalid` for any other stop. A walk may take 4,096 steps plus 64 for each byte of the glyph's charstring, counting a step for each number, operator and hint mask byte, and for each argument on the stack when it calls a subroutine, and walks a subroutine called again in a state it was walked in, its arguments, its stems and whether the width, a moveto and a hint mask have been read, only once, unless it reads the transient array or `random`, keeping at most 1,024 such walks per glyph and walking further calls in full, so that what a walk retains does not grow with its step budget. The walker was checked against every glyph of the Noto Sans CJK, Noto Serif CJK, URW base35, Loma and Unifont faces, and walks each to its end in at most 3,086 steps. The walks of one build may together take 4,096 steps plus 64 for each byte of the charstrings and subroutines the glyphs shown can reach, those glyphs' charstrings, `.notdef`'s, the global subroutines and the local subroutines of the Font DICTs they select, every one of them counted whether or not a glyph calls it, so subroutine data no glyph calls raises the budget; past that, the walk stops at the count that passes it, the program of a font keyed either way keeps every subroutine whole, and nothing is refused for it. Planning a build's subroutines therefore takes at most the smaller of the sum of its glyphs' own step budgets and this budget, plus that last count, at most 48 steps for the arguments of a subroutine call. Walking every glyph of Noto Sans CJK JP Regular takes 17,110,195 steps over 15,124,410 such bytes, and no subset of those faces can take more than 5.7 steps per byte, so only a crafted font reaches the budget; it bounds the work of each build after an append, which walks every glyph shown so far again. An append that fails undoes the objects it reserved for a font and the characters it recorded, so the handle stays usable, unless a group made during the append, which outlives it, shows them. The descriptor's `Ascent` and `Descent` are the font's line metrics, as most writers give them, rather than the glyph extremes Table 122 describes, which `FontBBox` gives; without `post`, `ItalicAngle` is 0.

## Drawing text

```ts
import { createDocument, embedFont, parseOpenTypeFont, splitByFont } from '@pdfwright/core';

const document = createDocument();
const fonts = slices.map(bytes => parseOpenTypeFont(bytes));
const handles = fonts.map(font => embedFont(document, font));
const runs = splitByFont('校正 Proof', fonts);
document.addPage({ mediaBox }).draw(content => {
  content.text(text => {
    text.matrix(1, 0, 0, 1, 72, 700);
    for (const run of runs) {
      const handle = run.font === undefined ? undefined : handles[run.font];
      if (handle !== undefined) {
        text.font(handle, 9);
        text.show(run.text);
      }
    }
  });
});
```

`content.text(draw)` writes a text object, `BT` and `ET` around what `draw` writes (ISO 32000-1:2008, 9.4). Its `TextBuilder` writes one operator per line:

| Method                                | Operator                             | Notes                                                                                                      |
| ------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `font(font, size)`                    | `Tf`                                 | A `PdfFont` this document embedded; needed in every text object before its first `show`.                   |
| `matrix(a, b, c, d, e, f)`            | `Tm`                                 | Sets the text matrix and the text line matrix.                                                             |
| `move(tx, ty)`                        | `Td`                                 | Moves to the next line, offset from the start of the current one.                                          |
| `drawGlyphs(font, clusters, options)` | `Tm`, `Tj`, `BDC`, `EMC`             | Caller-supplied glyphs and positions; see the contract below.                                              |
| `show(text, options?)`                | `Tj`, `TJ`, `Tc`, `Ts`, `BDC`, `EMC` | Two-byte codes in hexadecimal strings of at most 16,383 codes each, from the 32,767-byte limit in Annex C. |
| `characterSpacing(spacing)`           | `Tc`                                 |                                                                                                            |
| `horizontalScaling(percent)`          | `Tz`                                 |                                                                                                            |
| `rise(rise)`                          | `Ts`                                 |                                                                                                            |

Text is filled with the current nonstroking colour in rendering mode 0, so `show` runs the same `invisible-overprint` check `fill` does. Each advancing glyph adds its width plus character spacing, scaled by horizontal scaling. With a vertical handle a reader moves down instead, by ty = (w1 − Tj/1000) × Tfs + Tc + Tw (9.4.4), where w1 is the glyph's vertical displacement, negative downward, from `DW2` or `W2`: horizontal scaling does not apply, and a positive character spacing shortens the advance. Attached nonspacing and enclosing marks add neither width nor spacing. Word spacing (`Tw`) applies only to the single-byte code 32 (9.3.3), which these fonts never show.

Inside a text object only text methods, `fillColor`, `strokeColor` and `graphicsState` may be called, as Figure 9 of 8.2 allows; any other operation, a nested `text`, and a `TextBuilder` used after its callback returns throw `ValidationError` reason `text-object`, as does `show` before `font`. A group's content, and content appended to a loaded page with `isolate: false`, inherit a text state they cannot see, so the first `show` there writes `0 Tc`, `100 Tz`, `0 Ts` and `0 Tr` for each of them the content has not set. For colour and overprint, text appended with `isolate: false` assumes the initial graphics state, black and overprint off, as `fill` does there: its `invisible-overprint` check sees only the colour and overprint settings the appended content sets itself, not what the page's content leaves.

`drawGlyphs(font, clusters, { size, matrix?, acknowledgeInvisibleOverprint? })` draws text already shaped by the caller. `font` must be the handle returned by `embedFont` for this document and the same font whose original glyph IDs the caller used. The library validates and encodes the glyphs; it does no shaping, reads no GSUB or GPOS, performs no bidirectional reordering, and does no line breaking or font fallback.

Each `GlyphCluster` contains nonempty, well-formed UTF-16 `text` and a nonempty `glyphs` array. Each `PositionedGlyph` supplies `glyphId`, `xAdvance`, `yAdvance`, `xOffset` and `yOffset`. Advances and offsets are in the original font's units, with positive Y upward. `drawGlyphs` accepts glyph 0 (`.notdef`).

Use `glyphClustersFromShaping(source, glyphs, face, direction, { range: { start, end } })` to build these clusters from positioned glyphs with UTF-16 cluster offsets into `source`. Omit the range for a run that spans the whole string. The helper validates the run, returns clusters in source order and keeps glyphs within each cluster in painting order. A run without glyphs returns no clusters and contributes no text to extraction. See [drawing a positioned run](../../docs/writing.md#drawing-a-positioned-run) for usage and placement in both directions.

Supply clusters in logical source order, including in right-to-left runs. For a horizontal right-to-left run with glyph origins at the left edges of their advances, start the matrix at the run's right edge and use a negative `xAdvance` with the same negative `xOffset` for each glyph. Keep glyphs whose painting order differs from their source order within one cluster and position them with advances and offsets. `extractText` follows the supplied cluster order, so applying the replacement text rules below returns the logical source text even when the glyph origins run right to left.

`size` is the positive font size. `matrix` defaults to `[1, 0, 0, 1, 0, 0]`, independently of previous `matrix`, `move` or `show` calls; put translation, rotation and scaling in this matrix. The call selects the supplied font and size, sets character spacing and rise to 0, horizontal scaling to 100 and rendering mode to 0, and leaves those settings in effect. It writes an absolute `Tm` and a two-byte `Tj` for each glyph, then a final `Tm` at the sum of the supplied advances. Both the pen and text-line origin end there, so the next `show` continues there and the next `move` is relative to that point. With a vertical handle each glyph's `Tm` also adds its position vector, as [vertical writing](#vertical-writing) describes, and the final `Tm` does not. Offsets affect only the glyph's placement. The matrix and size are rounded first to the content's configured `fractionDigits` (default 5). The glyph origins and final pen are computed from those rounded values, then each position is rounded for writing without carrying that rounding into the next position. An empty run changes nothing. A failed call leaves earlier content, font selection, text state and CIDs intact.

A one-glyph cluster maps its source text through `ToUnicode` (ISO 32000-1:2008, 9.10.3). A multi-glyph cluster has one `ActualText` span containing its source, and no individual Unicode mappings for its glyphs (14.9.4). In `extractText`, read a glyph's `text` when `actualText` is undefined; otherwise use the indexed `PageText.actualText` span's `text` once, at its first glyph. Joining `glyphs[].text` alone does not apply replacement text. A loaded file below PDF 1.4 is raised to 1.4 when replacement text is written.

For example, these records describe a font with 1,000 units per em, glyph 3 as an `fi` ligature, glyph 4 as `A`, and glyph 5 as `V`. The caller supplies an A advance of 610 instead of its nominal 700 to kern the pair:

```ts
import { createDocument, embedFont, parseOpenTypeFont } from '@pdfwright/core';

const document = createDocument();
const font = embedFont(document, parseOpenTypeFont(bytes));
document.addPage({ mediaBox }).draw(content => {
  content.text(text => {
    text.drawGlyphs(
      font,
      [
        { text: 'fi', glyphs: [{ glyphId: 3, xAdvance: 650, yAdvance: 0, xOffset: 0, yOffset: 0 }] },
        { text: 'A', glyphs: [{ glyphId: 4, xAdvance: 610, yAdvance: 0, xOffset: 0, yOffset: 0 }] },
        { text: 'V', glyphs: [{ glyphId: 5, xAdvance: 680, yAdvance: 0, xOffset: 0, yOffset: 0 }] },
      ],
      { size: 20, matrix: [1, 0, 0, 1, 10, 60] },
    );
  });
});
```

The fixed limits below apply before recording the run. Work and temporary storage are linear in the glyph and source-text counts, apart from checking the font's composite closure, which visits each reached glyph once. The glyph, source and numeric bounds also bound the generated ASCII content to less than 16 MiB per call; this is not a total JavaScript heap limit.

| Limit                                                      |             Default and maximum | `ResourceLimitError.reason` |
| ---------------------------------------------------------- | ------------------------------: | --------------------------- |
| Glyph records per call, across all clusters                |                          65,535 | `glyph-run-glyphs`          |
| Source UTF-16 bytes per call, including repeated text      |                           1 MiB | `glyph-run-text`            |
| Source UTF-16 code units per cluster                       |                             256 | `glyph-cluster-text`        |
| Retained UTF-16 mapping bytes per embedded font            |                           1 MiB | `font-unicode-bytes`        |
| Distinct glyph-ID and mapping-text pairs per embedded font | 65,535; 65,534 for CFF outlines | `font-character-codes`      |
| Charstring bytes in an embedded CFF font's program         |  the font's `CFF ` table length | `font-program-bytes`        |
| Steps walking a name-keyed CFF glyph's charstring          |  4,096 + 64 per charstring byte | `font-charstring-steps`     |

`drawGlyphs` and `show` share both per-font limits across calls. Adding a new pair beyond either limit throws `ResourceLimitError` with the reason above. Pairs already recorded can still be drawn. Embedding the same font again with the same writing mode returns the same handle, and its horizontal and vertical handles share both budgets.

All four glyph measurements, matrix components and emitted text positions must be finite with magnitude at most 2,147,483,647; the size must also remain positive at the written precision. Invalid values throw `InvalidArgumentError` with reason `glyph-position`; IDs outside the font use `glyph-id`, empty or malformed clusters use `glyph-cluster`, and unpaired surrogates use `glyph-source-text`. A font handle from another document throws `InvalidArgumentError` with reason `glyph-font`. Composite glyph validation and white-overprint checks are the same as for `show`.

With a horizontal handle, `show` uses the same clusters and advances as `textWidth`; with a vertical one, it draws the glyphs [Vertical writing](#vertical-writing) describes, and each advances by its vertical displacement. A variation selector with nothing before it is dropped. Default-ignorable characters such as U+200B and U+00AD are drawn when the font maps them and refused when it does not. An unmapped character or an unpaired surrogate throws `MissingGlyphError` with reason `glyph-missing`, `codePoint` and `index`, the UTF-16 offset in the string. A failed `show` writes no text and records no glyphs. Content whose draw callback throws records nothing on its fonts.

`splitByFont(text, fonts, options?)` keeps a base with its attached nonspacing or enclosing marks with `{ marks: 'place' }`. With `{ marks: 'leave' }`, it selects fonts per glyph. A composable pair split across fonts stays decomposed. Clusters with only spacing marks select fonts per glyph in either mode. It keeps each cluster or glyph in the preceding font if it covers it, or picks the first font that does. A font with all explicit variation sequences takes precedence over one that falls back to base glyphs. A cluster or glyph that no font covers has an undefined font. The run texts join back to the input. Each distinct cluster or glyph scans the fonts up to the first exact match once, and each occurrence can also check its preceding font. The work is bounded by the text length plus the total length of the distinct clusters and glyph units times the number of fonts.

Raw content bytes given to `appendContent` cannot name a `PdfFont`. Their text operators are checked as before: with isolation they start from the initial graphics state and are accepted, and without it `Tj`, `TJ`, `'` and `"` are refused with `raw-content-unchecked`, like every other paint operator, because the state they inherit is unknown.

### Combining marks

`show` and `textWidth` group a base with the combining marks that follow it, including marks separated from the base by default-ignorable characters. They use canonical composition (NFC) when the cluster has an attached nonspacing or enclosing mark, every code point was assigned by Unicode 16.0, and the font has the resulting glyphs. They preserve singleton mappings such as U+FA19 and explicit variation sequences.

With `{ marks: 'place' }` (the default), `show` centres uncomposed nonspacing and enclosing marks on the base's ink bounds. Kana voicing marks (combining class 8) use the font's offset from the base origin and shift left by any amount their ink extends past the base's advance. Zero-advance voicing marks start at the end of the base's advance before that adjustment. Marks in combining class 230 (Above) or 220 (Below) stack on their respective sides with a gap of 1/16 em when the glyphs have ink bounds. When the base has no ink bounds, the first mark with ink bounds on each side keeps its nominal vertical position and anchors that side. Positioned marks add zero advance and receive no character spacing. A TrueType glyph's ink bounds are those its `glyf` header states, and a CFF glyph's are those of the curves and lines its charstring draws, the turning points of curves included and lines of zero length left out, as FreeType leaves them out of a glyph's outline; a glyph whose charstring draws nothing else has none. A CFF glyph's bounds follow the arithmetic Adobe Technical Note #5177 defines, in double precision, so where a charstring's arithmetic picks what it draws, a reader that computes in 16.16 fixed point, as FreeType does, can draw other ink than the bounds describe. Spacing marks and marks without a preceding base keep their nominal advance.

A glyph of a CID-keyed CFF font whose charstring the walk stops in, as [Embedding fonts](#embedding-fonts) lists, has no ink bounds either, nor does a CFF glyph whose ink is wider or taller than 16 ems or has an edge more than 16 ems from the glyph origin, so marks are placed on it, or it is placed as a mark, from advances: a base without bounds centres its marks on its advance, and a mark without bounds is centred by its own advance, keeps its nominal vertical position and is left out of the stacking.

With `{ marks: 'leave' }`, `show` draws uncomposed marks after the base with their nominal advances and character spacing. Both modes use available compositions. MuPDF and Poppler can extract an extra space before a positioned cluster that follows another glyph on its line. Leaving the marks at their nominal advances preserves exact extraction for those clusters. Pass the same option to `textWidth` to measure those advances.

Text drawn with one glyph uses ToUnicode. Clusters that use multiple glyphs after composition or include a positioned mark carry the original text in ActualText. Other glyphs keep their individual ToUnicode mappings and nominal advances. An invalid `marks` value throws `InvalidArgumentError` with reason `text-marks`. A combining cluster over 256 UTF-16 code units throws `ResourceLimitError` with reason `glyph-cluster-text`.

These APIs apply no kerning or ligatures, and do not read GPOS or GDEF; of GSUB, the library reads only the vertical alternates that `verticalAlternate` returns, and the only substitution is the one `show` applies with a vertical handle. Use `drawGlyphs` to draw fully shaped glyphs with explicit advances and offsets.

### Vertical writing

`embedFont(document, font, { writingMode: 'vertical' })` returns a vertical handle, whose Type 0 font has Identity-V encoding, so a reader sets its glyphs top to bottom (ISO 32000-1:2008, 9.7.4.3). Select it with `font` and draw with `show` or `drawGlyphs` as with a horizontal handle.

`show` with a vertical handle replaces each character's glyph with its `vert` alternate, as `verticalAlternate` returns it, under the OpenType script tag of the character's Unicode Script: `latn`, `grek`, `cyrl`, `hani`, `kana` for Hiragana and Katakana, `hang` and `bopo`, and `DFLT` for any other script. A Common or Inherited character, such as punctuation or a digit, takes the script of the nearest character before it that has one, else of the nearest after it, else `DFLT`, and the font's reader falls back from the script tag as [vertical alternates](#vertical-alternates) describes. The ToUnicode CMap maps the alternate's CID to the original character, so text extraction returns what was shown. Nothing is rotated: characters whose Unicode Vertical_Orientation is R, such as Latin letters and digits, are drawn upright like the rest. To set Latin sideways, draw it with the font's horizontal handle under a text matrix rotated a quarter turn clockwise.

A vertical `show` refuses two kinds of text with `VerticalTextError`, a subclass of `UnsupportedFeatureError` that carries the character's `codePoint` and `index`, the UTF-16 offset in the string:

| Condition                                                                                                                                                | Reason                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| A character whose Unicode Vertical_Orientation is Tu or Tr, with no vertical alternate under its script tag, in a font without a `vert` feature          | `'vertical-text-form'` |
| A combining mark that stays attached to its base after composition, whatever `marks` says, since mark placement positions marks only for horizontal text | `'vertical-text-mark'` |

A font's `vert` feature lists the glyphs to replace in upright vertical text. When any of the handle's selections reaches a `vert` lookup, `show` draws the remaining glyphs unchanged, upright and top to bottom, including Tu and Tr characters. The Unicode fallback for Tr is a 90-degree clockwise rotation. [UAX #50, 3.1, Table 1](https://www.unicode.org/reports/tr50/#table_1)

Noto Sans CJK JP (Debian's fonts-noto-cjk 20240730) draws the ordinary glyphs for ！？；, the quotation marks ‘ ’ “ ”, 〰 and the small form brackets ﹙ ﹚ ﹛ ﹜ ﹝ ﹞. IPAGothic 00303 draws the ordinary glyphs for ！？：； and substitutes vertical forms for the curly quotes. Both fonts can draw every Tu or Tr character they map without a `vertical-text-form` error. WenQuanYi Zen Hei has `vmtx` and lacks `vert`, so it refuses every Tu and Tr character, including 、。 and ー. Draw refused text with `drawGlyphs` and the vertical handle to use explicit glyph IDs.

`drawGlyphs` with a vertical handle takes the same clusters, with each position the glyph's horizontal origin, as with a horizontal handle: a vertical run usually gives each glyph a negative `yAdvance` and no `xAdvance`. Since a reader in vertical writing places a glyph's horizontal origin at the current point less its position vector v (9.7.4.3), the text matrix of each glyph adds v as the CIDFont writes it, vx being half the glyph's written width and vy its written vertical origin, scaled by the size and the matrix. The final pen is the sum of the advances without v, so a vertical `show` that follows puts its first glyph's vertical origin there. The library writes a font's vertical metrics as the font gives them: WenQuanYi Zen Hei 0.9.45 gives most of its glyphs, kanji such as 漢 included, an advance height of 0 in `vmtx`, so its `W2` gives them a vertical displacement of 0 and a vertical `show` draws them on top of one another. Such a font is unusable for vertical text except through `drawGlyphs` with the advances the caller passes.

## Resource limit errors

`ResourceLimitError.reason` is a `ResourceLimitReason`.

- `alignment-steps` — Work steps spent aligning found and expected text.
- `calculator-procedure-depth` — Nesting depth of braces in calculator function source, including the outer braces.
- `calculator-stack-values` — More than 100 values on the calculator operand stack, including the initial inputs.
- `calculator-tokens` — Tokens in calculator function source.
- `carrier-walk-steps` — Steps spent walking resource carriers.
- `clip-glyphs` — Glyphs one page adds to clips for drawing, at most 262,144.
- `clip-paths` — Clipping paths one page keeps at once for drawing, at most 8,192 in `renderPage`, or the bytes their paths and text clip glyphs hold at once, at most 4.5 MiB in `renderPage`.
- `cmap-chain-entries` — Entries accumulated across a resolved usecmap chain.
- `cmap-entries` — Definitions and array destinations read from one CMap.
- `cmap-variation-entries` — Selector records, ranges and mappings in a TrueType format 14 cmap.
- `codespace-checks` — CMap codespace checks used to split shown strings.
- `color-function-samples` — Samples generated for a converted colour function.
- `color-space-depth` — Levels of nested colour-space resources.
- `colorants-entries` — Colorants dictionary entries read for a page.
- `content-operands` — Pending operands for a content operation.
- `content-stream-depth` — The fixed ceiling on nested content streams during interpretation.
- `cover-comparisons` — Opaque-rectangle comparisons used to check for covered text.
- `flatten-depth` — Bisections along a branch of a cubic while flattening a path, at most 16.
- `font-character-codes` — Distinct glyph and source-text pairs an embedded font shows, at most 65,535 for TrueType outlines, the two-byte codes after CID 0, and 65,534 for CFF outlines, whose program holds a glyph for each code and .notdef in an INDEX of at most 65,535.
- `font-charstring-steps` — Steps walking a name-keyed CFF glyph's charstring and the subroutines it calls, at most 4,096 plus 64 for each byte of the glyph's charstring.
- `font-program-bytes` — The charstrings an embedded CFF font's program holds, one for each code that shows a glyph and one for .notdef, would take more than the font's `CFF ` table.
- `font-unicode-bytes` — An embedded font retains more than 1 MiB of UTF-16 mapping bytes.
- `glyph-run-glyphs` — A glyph run contains more than 65,535 glyphs.
- `glyph-run-text` — A glyph run contains more than 1 MiB of UTF-16 source bytes.
- `glyph-cluster-text` — A cluster contains more than 256 UTF-16 code units.
- `function-cycle` — A PDF function refers to itself, directly or through other functions.
- `function-depth` — Nesting depth of PDF function objects.
- `function-objects` — Function objects built by one PDF function reader.
- `glyph-component-depth` — Levels of composite glyphs nested in a font being subset, at most 32.
- `glyph-outline-components` — Component records one TrueType glyph outline places, those of nested composite glyphs included, at most 4,096.
- `glyph-outline-contours` — Contours of one glyph outline read from an embedded font program, a TrueType glyph's components included, at most 16,384.
- `glyph-outline-depth` — Levels of composite glyphs nested below one TrueType glyph outline, at most 16.
- `glyph-outline-points` — End and control points of one glyph outline read from an embedded font program, a TrueType glyph's components included, at most 65,536.
- `graphics-state-depth` — Graphics-state saves within one content stream.
- `icc-clut-entries` — Entries in an ICC lookup table’s CLUT.
- `icc-tags` — Tags in an ICC profile.
- `image-working-bytes` — Bytes in an RGB image’s ICC profile under the conversion working limit.
- `inline-image-working-bytes` — Combined input and output bytes for inline RGB image conversion.
- `marked-content-depth` — Nested marked-content sequences during content interpretation.
- `max-carrier-scan-steps` — Repeated work during colour conversion, bounded by maxCarrierScanSteps.
- `max-coefficient-bytes` — Quantized coefficients a JPEG decode stores for a frame coded in several scans, bounded by maxCoefficientBytes.
- `max-content-bytes` — Content bytes lexed per page by the interpreter, bounded by maxContentBytes.
- `max-copied-bytes` — Heap bytes the objects copied for one placed page are estimated to take, bounded by maxCopiedBytes.
- `max-copied-objects` — Objects copied for one placed page, bounded by maxCopiedObjects.
- `max-coverage-records` — Glyph IDs or range records in one Coverage table of a lookup that a font's vert feature names, bounded by maxCoverageRecords.
- `max-decode-steps` — Steps spent reading a JPEG's headers or decoding its scans, bounded by maxDecodeSteps.
- `max-decoded-bytes` — Decoded or rewritten data, or working rows, bounded by maxDecodedBytes.
- `max-filter-output-bytes` — Combined output of a stream's filters and predictors, bounded by maxFilterOutputBytes.
- `max-font-bytes` — Bytes of a font file's tables after unwrapping, bounded by maxFontBytes.
- `max-font-faces` — Fonts in a font collection's header, bounded by maxFontFaces.
- `max-font-name-records` — Records of the name tables read to list a font file's faces or select one by name, bounded by maxFontNameRecords.
- `max-font-tables` — Tables in a font file's table directory, bounded by maxFontTables.
- `max-generated-xref-entries` — Entries for unused object numbers in a generated cross-reference stream, bounded by maxGeneratedXrefEntries.
- `max-glyphs` — Glyphs read from shown text, bounded by maxGlyphs.
- `max-icc-profile-bytes` — ICC profile input bytes, bounded by maxIccProfileBytes.
- `max-image-bytes` — Decoded image bytes that colour conversion reads in one operation, bounded by maxImageBytes.
- `max-native-bytes` — Decompressed Illustrator native data and the private-data blocks that wrap it, bounded by maxNativeBytes.
- `max-nesting` — Nesting depth bounded by maxNesting.
- `max-object-stream-members` — Members declared by an object stream, bounded by maxObjectStreamMembers.
- `max-object-values` — Values and dictionary keys in a file object or trailer, bounded by maxObjectValues.
- `max-operations` — Content operations executed per page by the interpreter, or read by `readContentOperations`, bounded by maxOperations.
- `max-output-bytes` — Bytes emitted by the flate inflater, bounded by maxOutputBytes.
- `max-page-tree-depth` — Page tree levels, bounded by maxPageTreeDepth.
- `max-processed-bytes` — Stream bytes decoded, file syntax parsed and clip tests made by one operation, bounded by maxProcessedBytes.
- `max-recovered-objects` — Readable copies of objects that a reconstruction of a damaged file finds, bounded by maxRecoveredObjects.
- `max-render-bytes` — Live bytes in render scratch buffers and clip masks, 32 MiB by default.
- `max-render-pixels` — Pixels in a render buffer, 2,097,152 by default.
- `max-row-bytes` — Working bytes for one JPEG MCU row, bounded by maxRowBytes.
- `max-scans` — Scans read from a JPEG, bounded by maxScans.
- `max-structure-bytes` — Bytes one placement processes reading source objects it does not copy, bounded by maxStructureBytes.
- `max-table-gap-entries` — Entries for unused object numbers in a classic cross-reference table, bounded by maxTableGapEntries.
- `max-token-bytes` — Source bytes of a name, number or keyword, bounded by maxTokenBytes.
- `max-vertical-lookups` — Distinct lookups a font's vert features name, bounded by maxVerticalLookups.
- `max-vertical-substitutions` — Glyphs the Coverage tables of the single substitutions of a font's vert lookups cover in all, bounded by maxVerticalSubstitutions.
- `max-xmp-bytes` — Bytes of an XMP packet `readXmp` reads, bounded by maxXmpBytes.
- `max-xmp-tokens` — XML tokens in an XMP packet `readXmp` reads, bounded by maxXmpTokens.
- `mesh-working-bytes` — Bytes a mesh shading conversion holds or writes, including the vertices subdivision generates, under its in-memory ceiling of at most maxDecodedBytes.
- `native-artboard-count` — Artboards in Illustrator native data.
- `native-group-depth` — Levels of Illustrator native groups and clipping groups.
- `object-values` — Values in one content operand, including its root value.
- `optional-content-entries` — Array entries read from optional content structures in one inspection, such as one `extractText` call: OCProperties OCGs, the default configuration's ON, OFF, Intent and AS arrays, the categories of a Print usage application once more for each group it names, membership dictionary OCGs and visibility expression elements.
- `path-points` — Points one path keeps for drawing, at most 1,048,576.
- `read-refused` — A loaded document's `beforeRead` callback threw before a parse of an object or a decode of an object stream; the thrown value is the error's `cause`.
- `recursive-form` — A form XObject paints itself through Do operators.
- `reference-cycle-steps` — Work spent describing reference cycles during comparison.
- `reference-depth` — References followed when describing a compared value.
- `render-dash-steps` — Entries in a dash array or dash steps across a stroke, at most 65,536.
- `render-filter-stages` — Filters one stream's data passes through when it is decoded as a sequence of chunks, at most 32, or items in an image's Filter or DecodeParms array as renderPage reads it, at most 33.
- `render-image-weights` — Weights the box filter of one image or mask drawn by renderPage counts along its axes, each a count of samples times cells times 255, at most 2^53 − 1 so that it stays exact.
- `render-path-segments` — Line and close segments in a flattened path or stroke outline, at most 65,536.
- `repeated-values` — Values copied or written again because an array or dictionary occurs more than once in one value, at most 16,777,216 for a write once the value has passed 4,194,304 values, or 65,536 for a copy once it has passed 1,000,000.
- `sampled-function-entries` — Entries in the sample table of a PDF function.
- `shading-function-bytes` — Bytes renderPage counts the Functions of one shading as holding while it builds them to find the shading's flat colour, or the transfer function of one soft mask while it builds it, at most 4 MiB.
- `stream-resolution-depth` — Parses and object-stream decodes nested in one another while resolving streams' Length, Filter or DecodeParms, at most 32.
- `type3-glyph-read-steps` — Type 3 glyph procedure read steps during PDF/X page preparation, with maxDecodedBytes as the step limit.
- `visibility-expression-depth` — Nested arrays of one optional content visibility expression.
- `xmp-attributes` — Attributes on one element of an XMP packet `readXmp` reads, at most 256.
- `xmp-depth` — Nested elements with start and end tags in an XMP packet `readXmp` reads, at most 64.

## Other error reasons

### `InvalidArgumentReason`

Why an argument was refused, for the refusals reported by `InvalidArgumentError.reason`.

`InvalidArgumentError.argument` names the argument refused where the refusal names one: a parameter's name, followed by the path to the option or field within it, such as `options.size.width`. The `render-options`, `render-page-index`, `png-page` and `png-options` refusals carry it.

- `metadata-history` — An incremental save would keep superseded metadata in an earlier revision.
- `signed-document` — The requested edit or save mode would invalidate signatures without permission.
- `color-conversion` — An incremental save cannot carry the colour conversion.
- `invalid-save-options` — The save options are not an object or name an invalid save mode.
- `invalid-image-options` — Image input mixes raw, encoded or prepared fields, names an invalid filter or supplies invalid limits.
- `image-data-length` — Flate image data does not fill the declared row layout.
- `image-predictor-layout` — Flate predictor parameters disagree with the image layout.
- `image-jpeg-layout` — A JPEG frame disagrees with the declared image layout.
- `image-jpeg-dimensions` — A JPEG frame is wider or taller than 65,500 pixels, the most libjpeg decodes.
- `image-jpeg-dnl` — A JPEG uses DNL, which PDF pass-through does not support.
- `image-jpeg-color-transform` — RGB component labels without Adobe APP14 leave the JPEG colour transform ambiguous, or a four-component JPEG has Adobe APP14 transform 1.
- `image-jpeg-jfif-version` — A JFIF APP0 segment has a major version other than 1.
- `image-jpeg-sampling` — A JPEG component's sampling factor does not divide the frame's largest factor in the same direction.
- `image-jpeg-trailing-data` — Bytes follow the first JPEG end-of-image marker.
- `invalid-image-data` — Encoded image data is malformed or uses an unsupported encoding.
- `invalid-form-matrix` — A placed form has a non-finite or singular matrix.
- `invalid-object-stream-mode` — The save options name an invalid object-stream mode.
- `object-streams-incremental` — An incremental save requests generation of object streams.
- `object-number-limit` — A save would exceed the largest supported object number.
- `invalid-object-number` — A candidate object number or the first generated object stream number is not a positive safe integer.
- `object-number-in-use` — A candidate object number reaches or exceeds the first generated object stream number.
- `duplicate-object-number` — An object number is offered more than once for object-stream generation.
- `not-a-stream` — A stream read names a different kind of object or an absent object.
- `invalid-stream-data` — A byte input has an unsupported type, invalid spans or an invalid length.
- `detached-input` — An input buffer was detached or resized below a retained byte range.
- `invalid-rational` — A rational value has a denominator that is not positive.
- `cyclic-object` — An array or dictionary being copied, written, compared or digested contains itself.
- `sparse-array` — An array to copy or write has a hole or an undefined item.
- `stream-options` — A decoded stream read has invalid options.
- `glyph-cluster` — A glyph run or cluster has an invalid structure or an empty source or glyph list.
- `glyph-cluster-index` — A cluster offset is outside the run range or is not an integer.
- `glyph-cluster-boundary` — A cluster offset or run range splits a surrogate pair.
- `glyph-cluster-order` — Cluster offsets are out of order for the run direction.
- `glyph-cluster-start` — A run with glyphs has no cluster at the start of its range.
- `glyph-run-range` — A positioned run has invalid range options.
- `glyph-direction` — A positioned run specifies an unknown direction.
- `glyph-id` — An original glyph ID is not an integer within the font.
- `glyph-position` — A glyph position or derived text position is non-finite or out of range.
- `glyph-source-text` — Source text is not a well-formed UTF-16 string.
- `glyph-font` — A glyph run uses invalid font metrics or a font that is not embedded in this document.
- `text-marks` — The mark placement mode is unsupported.
- `layout-tag` — An OpenType script or language system tag is not one to four printable ASCII characters.
- `font-face-required` — A font collection was read without a face to select.
- `font-face` — A face index or PostScript name selects no face of the font file, or a face index is not a safe integer of 0 or more.
- `font-language` — `embedFont` was given a language system for a horizontal handle, or one other than the language system of the vertical handle it already issued for the font.
- `budget-documents` — `createBudget` was given no document, or a value `loadDocument` did not return.
- `budget-options` — `createBudget` was given options that are not a plain object or that name a limit that is not a non-negative safe integer.
- `budget-callback` — A budget entry's callback is not a function, or returned a value whose work runs when it is consumed: a thenable, an iterator or an async iterable.
- `read-observer-callback` — A loaded document's `beforeRead` is not a function, or returned a value whose work runs when it is consumed: a thenable, an iterator or an async iterable.
- `read-observer-reentry` — A loaded document's `beforeRead` callback read an object of the document it observes.
- `render-document` — `renderPage` was given a value `loadDocument` did not return.
- `render-page-index` — `renderPage` was given a page index that is not the index of a page of the document.
- `render-options` — `renderPage` was given options that are not an object, or an option outside its domain, which `argument` names.
- `png-page` — `encodePng` was given a page that is not an object, or whose `width`, `height` or `rgba` no PNG can be encoded from, which `argument` names.
- `png-options` — `encodePng` was given options that are not an object, or an option outside its domain, which `argument` names.

### `InvalidProfileReason`

`InvalidProfileError.reason` reports an ICC profile refusal. The error also carries a byte offset and, where applicable, the tag (ICC.1:2022, 7.2–7.3).

- `truncated` — The supplied bytes end before the profile header or tag count.
- `bad-signature` — The ICC header has no acsp signature.
- `size-mismatch` — The declared profile size is below 132 or exceeds the supplied bytes.
- `unsupported-version` — The ICC profile version is unsupported.
- `unknown-class` — The profile class is unknown.
- `unknown-color-space` — The data colour space or profile connection space is unknown or invalid.
- `tag-table-out-of-bounds` — The tag table extends past the declared profile size.
- `tag-out-of-bounds` — A tag's data lies outside the permitted profile data area.
- `tag-overlap` — The data of two tags overlaps without sharing the same extent.
- `duplicate-tag` — More than one tag record has the same signature.
- `tag-type-mismatch` — A tag's data type differs from the type required there.
- `bad-tag-data` — A tag's contents or a profile field are malformed.
- `channel-mismatch` — The lookup table channel counts disagree with the header.
- `missing-required-tag` — The profile lacks a tag required for the requested operation.
- `singular-matrix` — The profile's colour matrix cannot be inverted.

### `ParseReason`

`ParseError.reason` reports typed refusals while reading input or running a type 4 function. Calculator reasons follow ISO 32000-1:2008, 7.10.5.1–7.10.5.2 and the PostScript Language Reference, third edition. The calculator stack limit throws `ResourceLimitError`.

- `image-truncated` — An image ends before the decoder has all of its data.
- `image-invalid` — An image structure, value or chunk order is malformed.
- `image-crc-mismatch` — A PNG chunk CRC does not match its data.
- `image-checksum-mismatch` — A PNG zlib Adler-32 check value does not match its data.
- `calculator-syntax` — The source contains code outside the type 4 calculator language.
- `calculator-stack-underflow` — An operator has too few operands.
- `calculator-type` — An operand or output has the wrong type.
- `calculator-range` — An operand lies outside the operator's range.
- `calculator-undefined-result` — A calculation does not produce a finite number.
- `calculator-dimension` — The number of outputs differs from the function's Range.
- `font-truncated` — A font structure or table extends past the end of the file.
- `font-invalid` — A font structure or value is otherwise malformed.
- `font-missing-cff` — A font with CFF outlines lacks its required CFF table.
- `font-missing-cmap` — A font lacks its required cmap table.
- `font-missing-glyf` — A font lacks its required glyf table.
- `font-missing-head` — A font lacks its required head table.
- `font-missing-hhea` — A font lacks its required hhea table.
- `font-missing-hmtx` — A font lacks its required hmtx table.
- `font-missing-loca` — A font lacks its required loca table.
- `font-missing-maxp` — A font lacks its required maxp table.
- `font-name-overlap` — The name tables of two fonts of a collection overlap without coinciding.
- `native-spot-identity` — Native spot definitions for one colorant have conflicting alternates.
- `native-spot-operands` — An Illustrator RGB spot paint has malformed operands.
- `native-spot-range` — An Illustrator RGB spot component or tint is out of range.
- `native-zstandard` — An Illustrator native Zstandard frame could not be decoded to the expected bytes.
- `stream-filter` — A stream's filter chain or its decoder parameters are malformed (ISO 32000-1:2008, 7.3.8.2, Table 5), including a Crypt filter after the first filter.

### `UnsupportedFeatureReason`

`UnsupportedFeatureError.reason` describes an input feature the requested operation cannot process. JPEG reasons follow ITU-T T.81:1992, Annex B. Illustrator native content that would otherwise be skipped is refused when the caller requests it. `vertical-text-form` and `vertical-text-mark` are thrown as `VerticalTextError`, a subclass of `UnsupportedFeatureError` that also carries the character's `codePoint` and `index`, its UTF-16 offset in the string shown.

- `compressed-rgb-image` — Colour conversion cannot process the image's compression or filter chain.
- `crypt-filter` — A Crypt filter other than Identity requires decryption (ISO 32000-1:2008, 7.4.10).
- `device-n-components` — A DeviceN space has more than four colourants.
- `device-n-stitching` — Colour conversion cannot process a DeviceN stitching function.
- `external-stream` — The stream's data is in an external file (ISO 32000-1:2008, 7.3.8.2, Table 5, F).
- `font-cff-font-matrix` — A CFF font's FontMatrix scales its outlines otherwise than its `head` unitsPerEm, which its widths use, or translates them, which readers combine differently.
- `font-cff-seac` — A glyph of a name-keyed CFF font ends with the deprecated seac form of endchar, which composes glyphs named by StandardEncoding codes, or calls a subroutine by a number it computes, so that it cannot be shown free of that form.
- `font-cff-synthetic` — A CFF font is a synthetic font built on another font (SyntheticBase).
- `font-cff2` — The font has CFF2 outlines.
- `font-cmap` — The font has no supported Unicode cmap subtable.
- `font-collection` — A WOFF 1.0 file's flavor is a font collection.
- `font-flavor` — A WOFF flavor is not a supported sfnt version.
- `font-no-subsetting` — A font with CFF outlines whose fsType forbids subsetting cannot be embedded, since its program is always a subset.
- `font-no-vertical-metrics` — A font embedded for vertical writing has no `vhea` and `vmtx`.
- `font-woff2` — The font uses WOFF2 compression.
- `icc-mpet` — The ICC profile uses multi-process element tags.
- `icc-version-5` — The ICC profile uses version 5.
- `illustrator-artboards` — The Illustrator artwork has more than one artboard.
- `illustrator-open-path` — The Illustrator artwork has an open subpath.
- `illustrator-raster-spot-alternate` — The Illustrator artwork has a spot raster with an RGB alternate.
- `illustrator-stroke-style` — The Illustrator artwork uses a stroke style other than butt caps, miter joins, a miter limit of 10 and a solid line.
- `jpeg-12-bit` — The JPEG uses 12-bit samples.
- `jpeg-arithmetic` — The JPEG uses arithmetic coding.
- `jpeg-color-transform` — An Adobe APP14 transform flag is above 2, or is 2 on an image with fewer than four components.
- `jpeg-components` — The JPEG frame has a component count other than 1, 3 or 4 (B.2.2).
- `jpeg-lossless` — The JPEG uses a lossless process.
- `jpeg-process` — The JPEG uses another unsupported process.
- `jpx-color-space` — A JPEG 2000 image has no classifiable RGB colour space.
- `luminosity-compressed-rgb-image` — An RGB image in a luminosity mask uses unsupported compression.
- `native-appearance` — The Illustrator native art has an unsupported appearance.
- `native-filled-clip` — The Illustrator native clipping path also has a fill.
- `native-guide` — The Illustrator native object is a guide.
- `native-hidden-object` — The Illustrator native object is hidden.
- `native-object-transparency` — The Illustrator native object has unsupported transparency.
- `native-plugin-art` — The Illustrator native object is plugin art.
- `native-point-path` — The Illustrator native path has no segments.
- `native-raster-colour` — The Illustrator native raster has unsupported colour.
- `native-raster-format` — The Illustrator native raster format cannot be sized, for example because it does not use eight bits per component.
- `native-raster-overprint` — The Illustrator native raster overprints.
- `native-raster-transform` — The Illustrator native raster has an unsupported transform.
- `native-text` — The Illustrator native object is text.
- `native-unpainted-path` — The Illustrator native path has neither fill nor stroke.
- `nchannel-process` — An NChannel Process uses an RGB colour space.
- `optional-content` — Placement refuses to copy page artwork or resources with optional content.
- `optional-content-conflict` — An unreadable or conflicting source or target layer configuration prevents placement from preserving optional content.
- `png-critical-chunk` — The PNG has an unknown critical chunk (PNG Third Edition, 5.4).
- `produced-stream` — The stream's data is generated when the document is saved.
- `shared-carrier` — A shared pattern, annotation appearance, Type 3 glyph or form that cannot take a copy needs different colour conversions at different uses.
- `stream-filter` — The stream uses a filter pdfwright does not decode (ISO 32000-1:2008, 7.4.1, Table 6).
- `vertical-text-form` — Vertical text shows a Tu or Tr character with no vertical alternate in a font without a `vert` feature.
- `vertical-text-mark` — Vertical text shows a combining mark attached to a base and not composed with it, which mark placement positions only for horizontal text.

### `ValidationReason`

`ValidationError.reason` describes a requirement the input or document state violates.

- `document-id-required` — The requested metadata needs a document identifier.
- `metadata-date-required` — The requested metadata needs an explicit date.
- `xmp-unreadable` — The existing or edited XMP packet cannot be read.
- `xmp-unrepresentable` — A value to write to XMP contains a character XML cannot represent.
- `signed-document` — The document has signatures the requested operation would invalidate.
- `output-intent-conflict` — An output intent is malformed, conflicts with the requested printing condition or lacks required identifying information.
- `application-data` — The edit would invalidate PieceInfo application data.
- `default-gray` — A DefaultGray space would remap DeviceGray colours and the conversion policy preserves it.
- `default-cmyk-conflict` — An existing DefaultCMYK space conflicts with the requested CMYK conversion.
- `unreadable-resource` — An object or resource needed by the operation cannot be read.
- `color-space` — A colour space, colour resource or colour-bearing value cannot be used by the operation.
- `color-operator` — A content operation cannot be interpreted or rewritten for colour conversion.
- `overprint-mode-change` — The converted content cannot preserve its overprint behaviour.
- `blend-space-change` — The conversion would change the blend space and its compositing behaviour.
- `pdf-extensions` — The document uses PDF extensions that prevent PDF/X-4 version lowering.
- `colorant-ascii-only` — The colorant policy requires ASCII name bytes from 0x21 through 0x7E, excluding spaces.
- `reserved-colorant` — The special colorant All or None is disallowed by the colorant policy.
- `invisible-overprint` — The selected overprint settings make a mark invisible.
- `raw-content-unchecked` — The raw content cannot be checked for invisible overprint.
- `font-embedding-restricted` — The font's embedding permissions do not allow the requested embedding.
- `glyph-missing` — Text includes a character the font does not map to a glyph, or an unpaired surrogate.
- `text-object` — A text or graphics operation violates the current text or path scope.
- `foreign-form` — A placed form is drawn outside the document that owns it.
- `page-box-empty` — A page box selected for placement has no area inside the MediaBox.
- `illustrator-spot-identity` — Illustrator spot colorants with the same name bytes have conflicting definitions.
- `illustrator-model` — The Illustrator artwork model or an Illustrator write option is invalid.
- `illustrator-page-count` — The number of PDF pages differs from the number of Illustrator artboards.
- `illustrator-page-size` — A PDF page's size differs from the size of its Illustrator artboard.

## Other typed reasons

### `InvalidObjectReason`

Why a parser kept a token as raw bytes.

- `malformed-number` — The token is not a well-formed PDF number.
- `integer-out-of-range` — The integer falls outside the supported range.
- `real-out-of-range` — The real falls outside the supported range.
- `unknown-keyword` — The token is not a recognised PDF object keyword.

### `DeclaredOnlyReason`

Why a colorant is named without being painted there.

- `resources` — Named in a reachable resource dictionary and never painted on the page.
- `soft-mask` — Painted or selected only inside a soft mask's group: ISO 32000-1:2008, 11.7.3 substitutes the alternate space there.
- `d1-glyph` — Set inside a d1 glyph procedure, where ISO 32000-1:2008, 8.6.8 says colour operators are ignored.
- `uncoloured-pattern` — Set inside an uncoloured tiling pattern's cell, where colour operators are likewise ignored.
- `annotation-not-printed` — In the appearance of an annotation that does not print (ISO 32000-1:2008, Table 165).
- `hidden-optional-content` — Painted only where optional content hides it under the document's default configuration (ISO 32000-1:2008, 8.11), or selected only in a form, image, annotation, tiling cell or Type 3 glyph procedure a reader may skip because optional content hides it whole.
- `nchannel-colorants` — Listed in the Colorants dictionary of a DeviceN space's attributes without being a component of the space, whether or not its Subtype is NChannel, and in an NChannel space not named by that space's own Process dictionary (ISO 32000-1:2008, Table 71 and 8.6.6.5).
- `separation-info` — Named by the page's SeparationInfo (ISO 32000-1:2008, 14.11.4).

### `NoMarkReason`

Why a paint leaves no mark.

- `optional-content` — Optional content hides it (ISO 32000-1:2008, 8.11.3.1).
- `alpha` — Its alpha constant multiplied by that of its groups is 0. In a Type 3 glyph procedure both alpha constants must be 0 because a renderer may paint the glyph with either. For an image or image mask, only the groups' alpha counts because Ghostscript 10.05.1 draws a downsampled image or image mask at any value of its own alpha.
- `soft-mask-group` — It is in the group of a soft mask, whose paints make the mask (11.6.5.2).
- `empty-pattern` — It paints in a Pattern space with no pattern chosen, whose initial colour "causes nothing to be painted" (8.6.8, Table 74).

### `UnknownReason`

Why the colour a paint deposits is not known.

- `image-samples` — An image, whose samples are not read.
- `shading` — A shading, or a shading pattern.
- `colour-unresolved` — A colour space or colour that cannot be read or resolved, a tint transform that cannot be evaluated, an Indexed index past hival, which renderers paint differently, or a Type 3 glyph whose procedure cannot be read.
- `none-colorant` — A Separation space whose colorant is None, or a DeviceN space whose colorants are all None. ISO 32000-1:2008, 8.6.6.4 requires no visible output, but MuPDF 1.25.1 paints the Separation space and Ghostscript 10.05.1 paints the DeviceN space in the alternate space.
- `no-appearance` — An annotation without a normal appearance to draw, or a widget whose appearance a reader constructs (12.7.2, NeedAppearances), which renderers draw differently.
- `default-colour-space` — A device colour whose Default space is not ICCBased or whose replacement differs between resource dictionaries. ISO 32000-1:2008, 8.6.5.6 uses the current resource dictionary. MuPDF 1.25.1 skips non-ICCBased replacements. Ghostscript 10.05.1 uses the nearest stream drawing the content that has a Default space, and Poppler 25.03 uses the stream that selected the colour.
- `optional-content` — A paint that some renderers hide and others draw because of a visibility expression VE, the AllOn policy, a policy other than the four of Table 99, an OCGs entry that is not an array of groups, or an annotation's OC entry (ISO 32000-1:2008, 8.11.2.2 and 8.11.3.3). Ghostscript 10.05.1 ignores VE and, when printing, an annotation's OC. MuPDF 1.25.1 ignores VE and reads the AllOn policy and null OCGs entries differently. Poppler 25.03 reads an unknown policy differently.
- `blend-mode` — A blend mode other than Normal, which composites the colour with what is below.
- `transfer-function` — A transfer function, which changes the colour a device receives (10.4).

### `GlyphTextReason`

Why a glyph has no text, or why the glyph's code selects .notdef regardless of its text.

- `notdef` — The code selects the font's .notdef glyph.
- `no-mapping` — Nothing maps the glyph to text.
- `predefined-cmap-unavailable` — The CMap provider did not supply the predefined CMap or registry–ordering–UCS2 map the text depends on.
- `undecodable` — The font cannot decode the shown string.

### `XmpRefusalReason`

Why `readXmp` cannot read a packet (XMP Part 1, 7.4).

- `doctype` — The XML contains a DOCTYPE declaration.
- `undefined-entity` — The XML uses an entity other than the five XML predefines.
- `invalid-character` — The packet contains a character XML does not allow.
- `not-well-formed` — The XML is not well-formed.
- `undecodable` — The packet bytes cannot be decoded as XML.
- `unbound-prefix` — A name has a prefix bound to no namespace.
- `no-rdf` — The packet has no rdf:RDF element.
- `multiple-rdf` — The packet has more than one rdf:RDF element.
- `not-xmp` — The RDF does not follow the XMP subset.

### `MissingFontReason`

Why `renderPage` cannot draw a font from its own program, as `MissingFont.reason` gives it to `fontProvider`; `@pdfwright/core/render` exports the type.

- `not-embedded` — The font descriptor holds no font program, as for the standard 14 fonts.
- `type1` — The program is a Type 1 program (FontFile), which is not read.
- `cff2` — The program has CFF2 outlines, which are not read.
- `unsupported-program` — The program is of another kind, or uses a feature that is not read.
- `damaged` — The program, or the object or stream that holds it, cannot be read.

### `BuildPdfReason`

`BuildPdfError.buildReason` reports why the fixture builder refused input.

- `not-latin1` — Text contains a character above U+00FF.
- `classic-object-streams` — A section with a classic cross-reference table asks for object streams.
- `cross-reference-entry` — An object number, generation or object-stream member index cannot fit in its cross-reference entry.
- `free-entry` — The requested free entry cannot be listed.
- `xref-stream-number` — A classic section names a cross-reference stream number, or the requested number cannot fit in an entry or is already used in the section.
- `classic-xref-stream-encoding` — A classic section requests a cross-reference stream encoding.
- `table-rows` — An original classic table would hold more than 65,536 rows.
- `original-hybrid` — The original section is hybrid and `BuildPdfOptions.nonConforming` does not allow it.

Licensed under MIT OR Apache-2.0.
