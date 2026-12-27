# Colour conversion and PDF/X-4

`@pdfwright/core/print` exports the functions this page covers, except `parseIccProfile` and `srgbProfileBytes`, which `@pdfwright/core` exports.

## Converting to CMYK

`convertToCmyk` takes a caller-supplied RGB source ICC profile and a caller-supplied output-class CMYK ICC profile. No profile is assumed for DeviceRGB, and `srgbProfileBytes()` supplies the bundled sRGB profile when DeviceRGB colours are sRGB. Rendering (`@pdfwright/core/render`) assumes the built-in CMYK profile for DeviceCMYK when a page has no DefaultCMYK and its file has no usable output intent, while conversion to CMYK and the PDF/X checks assume no profile.

It converts reachable RGB and calibrated paints in page content, forms, images, patterns, shadings, transparency groups and annotation appearances, and its report separates those changes.

The RGB arrays of annotations (`C`, `IC`, and `BG` and `BC` of `MK`) are converted too. The colour operators of a default appearance string (`DA`), from which a viewer makes a new appearance when a field or note is edited, stay as they are, in annotations and in form fields.

Exact black (every component 0) in RGB and calibrated-gray fill, stroke and annotation colours becomes K-only by default, and `pureBlack: 'convert'` converts it instead.

Paint in a converted colour with a zero component that would leave a plate unpainted under overprint mode 1 is bracketed with graphics states that set mode 0 ([ISO 32000-1:2008, 8.6.7](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), and `overprintMode: 'refuse'` throws `ValidationError` with reason `overprint-mode-change` instead. One operator that fills and strokes, overprinting such a colour and a DeviceCMYK colour of the document with a zero component, throws the same error with either setting, because no mode suits both. Text in a Type 3 font needs what the paint operators of the glyphs it shows do, whatever the text rendering mode, and one string that shows glyphs of both kinds throws it too. So does one whose glyphs need mode 0 and draw a form, a pattern or a glyph of another font that paints in such a DeviceCMYK colour in the mode it starts in, since that starts in the mode set for the string.

RGB transparency groups are blended in CMYK after conversion, so transparent and blended regions can differ from the RGB rendering.

Colour conversion follows a shading pattern's own `ExtGState` to the resources of its `Font` and `SMask`. Reachable Type 3 glyphs, spot and Indexed font resources, and image XObjects in the soft mask are handled by the same passes as those reached through an `ExtGState` resource.

`convertToCmyk` refuses a document with reachable `/PieceInfo` because conversion would invalidate its application data. It throws `ValidationError` with reason `application-data`.

## Images

Image XObjects and inline images are converted alike, an inline image also when it names an RGB or calibrated gray space of the ColorSpace resources ([ISO 32000-1:2008, 8.9.7](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)). An image mask has no colour space and stays as it is.

The samples of an image XObject are decoded a row at a time, through FlateDecode and LZWDecode with their predictors, ASCIIHexDecode, ASCII85Decode, RunLengthDecode and the Identity Crypt filter.
A predictor's rows need not be the image's rows ([ISO 32000-1:2008, 7.4.4.3, Table 8](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), and may be as long as the image row or 4 MiB, whichever is longer.
`convertToCmyk` refuses an image XObject whose samples it cannot read through them:

| The image XObject                                                                                | Error                     | `reason`               |
| ------------------------------------------------------------------------------------------------ | ------------------------- | ---------------------- |
| Data that decodes to fewer or more bytes than the rows its dimensions give                       | `ValidationError`         | `color-space`          |
| Data that is damaged, such as a deflate block that is cut off                                    | `ParseError`              | `stream-data`          |
| A Filter that is not a name or an array of names                                                 | `ValidationError`         | `color-space`          |
| A malformed DecodeParms, such as one that is not a dictionary or whose Columns is not an integer | `ParseError`              | `stream-filter`        |
| Any other filter, such as `CCITTFaxDecode` or `JBIG2Decode`                                      | `UnsupportedFeatureError` | `stream-filter`        |
| A Crypt filter other than Identity                                                               | `UnsupportedFeatureError` | `crypt-filter`         |
| More than 32 filters that decode                                                                 | `ResourceLimitError`      | `render-filter-stages` |
| A predictor's row longer than both the image row and 4 MiB                                       | `ResourceLimitError`      | `predictor-row-bytes`  |

An image that needs no conversion, such as one in DeviceCMYK or DeviceGray, and a compressed image that is kept are not decoded, so they may have any number of filters.

### Compressed RGB images

RGB `DCTDecode` and `JPXDecode` image XObjects are kept encoded by default and listed in `images.keptRgbImages`. They are tagged with the source profile unless they already carry a colour space or, for JPX, name RGB in their `colr` box. Compressed RGB inline images move to ICC-tagged image XObjects, except those that name a CalRGB space of the ColorSpace resources, which tags them already.

JPEG markers, metadata and scan data, and JPX colour boxes, are read directly across encoded spans. An embedded ICC profile split across JPX spans is joined only after its size passes the profile limit.

JPEG 2000 samples are not decoded. Their final conversion depends on the receiving renderer.

A `JPXDecode` image without a ColorSpace takes the colour space its `colr` box names ([ISO 32000-1:2008, 7.4.9](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)). One in greyscale or CMYK, by enumerated space or ICC profile, needs no conversion and is left as it is, and one whose space is neither those nor sRGB nor an RGB profile throws `UnsupportedFeatureError` with reason `jpx-color-space`.

`compressedRgbImages` accepts `'keep-icc-tagged'` by default, `'refuse'`, or `'transcode'`.

### JPEG transcoding

The transcode setting:

- decodes 8-bit SOF0, SOF1 and SOF2 Huffman RGB JPEGs, a sequential frame in one scan by MCU row and a progressive frame or a frame in several scans through a buffer of its coefficients (32 MiB at most, held by each decoding pass in turn)
- writes Flate CMYK image data as the saved stream is read, including JPEGs moved from inline images to image XObjects
- honours Adobe APP14 and PDF `DCTDecode` `ColorTransform` values
- converts three components from YCbCr when neither gives their transform (ISO 32000-1:2008, 7.4.8, Table 13), and lists in `ambiguousJpegs` each converted image whose components are then labelled R, G and B with no JFIF segment, since readers built on libjpeg take those as RGB
- limits an MCU row to 4 MiB
- limits total decoded JPEG samples to `loadDocument`'s `maxDecodedBytes` (16 MiB by default)
- ignores an ICC profile in the JPEG's APP2 segments, damaged or not, since the image's `ColorSpace` gives its colour
- passes over pad bits of any value, and bytes that no block codes, before a restart marker or at the end of a scan, where `decodeJpeg` refuses them
- accepts a JPEG that lacks only its EOI marker or has table or miscellaneous segments after its last scan, and refuses one whose data ends before its image is complete with `ParseError` `image-truncated`
- refuses JPEG 2000 under this setting

Unsupported JPEG processes throw `UnsupportedFeatureError` with a `jpeg-*` reason.

A transcoded file can be larger because Flate preserves decoded samples rather than JPEG's compressed representation.

The JPEG syntax follows [ITU-T T.81:1992, Annexes B, F and G](https://www.w3.org/Graphics/JPEG/itu-t81.pdf), and the PDF colour-transform precedence follows [ISO 32000-1:2008, 7.4.8, Table 13](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf).

### Soft masks with `Matte`

When a converted image's soft mask has a `Matte`, its samples are unblended from that matte before conversion and the image gets a copy of the soft mask without `Matte` ([ISO 32000-1:2008, 11.6.5.3](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)).

A `Matte` whose component count differs from the image's colour space, or a soft mask whose size differs from the image, throws `ValidationError`.

### Images in luminosity masks

Colour conversion refuses RGB DCTDecode or JPXDecode images inside luminosity masks with reason `luminosity-compressed-rgb-image`.

Inside a luminosity mask whose group it converts to gray, which is a `DeviceRGB` group, or a CalRGB or ICC-based RGB group when `luminosityGroups` is `'gray'`, it also throws `UnsupportedFeatureError` for:

- an RGB image whose soft mask has a `Matte`, which the gray image cannot keep
- a calibrated gray image or shading unless `iccGray` is `'keep'`, which would become CMYK inside the gray group

A malformed `Matte` or preblended soft mask throws `ValidationError` with reason `color-space`, and a malformed image or shading is rejected as it would be outside a mask before either refusal.

A shading mesh in such a mask that has no Function has its colours converted to gray, and twice its decoded data, like the converted data, is limited to `maxDecodedBytes` or 4 MiB, whichever is smaller, past which the conversion throws `ResourceLimitError` with reason `mesh-working-bytes`.

### Alpha masks

The group of an alpha mask in an RGB blending space is converted to DeviceCMYK, and its images as those of a page are. A form that such a group draws throws `UnsupportedFeatureError` with reason `alpha-mask-form`.

A group without Resources of its own takes those of the content that selects the mask. Where they give a colour space that its inline images name another number of components, which decides where an image's data ends, and so read other operators after it, the group is converted for each reading, and each mask dictionary names the group that the content selecting it needs.

## Shadings, meshes and tint transforms

`convertToCmyk` turns RGB shading meshes of Types 4–7 that have no Function into DeviceCMYK Type 4 triangles, splitting a triangle into four while its colour error exceeds 0.5 ΔE2000, at most six levels deep. A patch with curved sides or an inward corner is first split, as deep at most, until its triangles are within 0.1 units of its shape, or within a thousandth of the mesh's extent where that is less and a ten-thousandth where that is more, because a mesh in small coordinates can be painted at any scale. In a direction in which the mesh is narrow, they are within about a thousandth of its extent in that direction, because it can be stretched too. A patch whose sides are not parallel, or whose control points are not at the thirds of its sides, is split too, as deep at most, until the colours of its triangles lie within 0.25 ΔE2000 of where the patch has them, however the mesh is stretched. Patches are split for neither where the mesh would then pass the limit on its converted stream. Shadings with triangles still off by more than either are listed in `meshes.approximations`, as is a calibrated gray mesh, whose vertices alone are converted and whose error is not measured, and the converted stream is limited to `maxDecodedBytes` or 4 MiB, whichever is smaller.

Axial and radial RGB shadings use sampled CMYK functions with 2–4096 samples per segment. Type 3 stitching functions retain their boundaries. A segment starts with 2 samples when its function is exponential, with as many as the function has when it is sampled, or two for each step between them when it interpolates cubically (`Order` 3), and with 256 when it is a calculator or a further stitching function, with proportionally more where the shading's `Domain` is wider than that of the function or `Encode` runs past the function's samples, and the samples are doubled until the error at the midpoints between them is at most 0.5 ΔE2000 or the sample cap is reached. A function-based shading is sampled at 65 by 65 points, and a tint transform of several colorants at 17 along each. The error of every sampled function is measured between its samples, at 4,096 points at most, and one above 0.5 ΔE2000 in a shading, or above 0.1 in a mesh or tint transform, is listed in the `approximations` of its part of the report.

A shading or mesh in a Separation or DeviceN space, or in an Indexed one, keeps its function, vertices and Background, which are tints or indices, and is given the space with a DeviceCMYK alternate or base.

DeviceRGB in a shading or mesh is the DefaultRGB space of the resource dictionary that names it ([ISO 32000-1:2008, 8.6.5.6](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), so one that several dictionaries name under different spaces becomes an object for each space, also where only the alternates in the `Colorants` of its DeviceN space differ.

When converting a one-colorant DeviceN space's alternate, a Type 3 stitching tint transform throws `UnsupportedFeatureError` with reason `device-n-stitching`. A stitching function takes one tint input, so using it for several DeviceN colorants throws `ValidationError` with reason `color-space`.

## Forms, patterns and Type 3 glyphs

### Start state of each carrier

Content that a carrier paints is converted in the graphics state it starts in ([ISO 32000-1:2008, 8.10.1, 8.7.3.1, 9.6.5 and Table 112](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)):

- a form XObject in the state at `Do`
- a coloured tiling pattern in the state that the content in whose resources it is defined started in, which for a pattern a page defines is the default state also where a form or glyph without Resources of its own selects it, and also after the conversion gives that form Resources
- a `d0` Type 3 glyph in the state of the text operator that shows it, with its names resolved in the font's Resources or, for a font without them, in the page's

`d1` glyphs and the cells of uncoloured patterns are left as they are.

The colour that `scn` or `SCN` gives an uncoloured pattern in the underlying space of a `Pattern` space is converted as any other colour is. A `Pattern` space over DeviceCMYK is added beside one over an RGB, calibrated gray or promoted DeviceGray space that content selects, under a name that starts with `PWPATTERN`, and converted content selects the added one. Resources that only declare such a space are left as they are. An underlying Separation, DeviceN or Indexed space, whose operands stay, takes a DeviceCMYK alternate or base in its place ([ISO 32000-1:2008, 8.7.3.3](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)).

### What counts as painted

Text in rendering mode 3 shows no Type 3 glyph.

A pattern counts as painted only:

- where a path or image mask paints with the colour that selected it
- or where something that a `Do` or text operator paints while that colour is in force paints with the colour it starts with

Something that a `Do` or text operator paints paints with the colour it starts with as follows:

- a form as its content does
- a Type 3 glyph as its own operators do, whatever the text rendering mode
- the `Do` of a `d1` glyph as the image mask, image or form its name resolves to does
- other text as its rendering mode fills or strokes, when it shows at least one character

### Forms without Resources

A form without Resources of its own looks its names up in the resources of the page on which it is used, whatever content paints it ([ISO 32000-1:2008, 7.8.3](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)). So a pattern it finds there starts in the default state, and one that names a resource only the content painting it defines throws `ValidationError` with reason `color-space`.

Inside a pattern that nothing paints:

- such a form that no content paints keeps looking its names up in that pattern's resources
- one that content paints keeps the conversion that content gives it

### Copies of forms

A form that content paints in states or resource dictionaries that convert it differently gets a copy for each, under a new name wherever a form, pattern, appearance or glyph without Resources of its own looks the original name up.

A form without Resources of its own that the conversion gives Resources, for overprint states, image XObjects or a renamed `Do`, takes them from one resource dictionary that paints it. So dictionaries that name different objects for the names that it and the tiling patterns without Resources it paints look up get a copy each, and dictionaries that name the same objects, or any of the following of equal content, share one copy when the colour spaces and states it selects also resolve alike there, DefaultRGB included, and the forms it paints convert alike:

- colour spaces, graphics states, images, fonts other than Type 3 fonts, forms, shadings and patterns of equal content, whatever the order of their dictionary keys and whether a value is held directly or in an object of its own
- an image also in the colour space it takes in each dictionary and under the same intents at its `Do` operators
- a shading, also one that a shading pattern names, also in the colour space it takes in each dictionary

### Patterns and appearances without Resources

A pattern or appearance without Resources of its own whose conversion adds overprint states or image XObjects gets Resources made from the resource dictionary it is painted in before Indexed and spot colour spaces are converted, which are then converted in them as in that dictionary.

When it is painted in several dictionaries:

- they must name equal objects for the names it looks up, as for a form
- the forms and patterns those name must convert as they do in each dictionary

### Refusals

Each of these throws `UnsupportedFeatureError` with reason `shared-carrier` before anything is written:

- a pattern, appearance or glyph that painted content converts to different content, or whose `Do` operators need different copies of the forms their names resolve to, while a name that resolves to a form that keeps its own conversion, or to nothing, needs no copy, whichever form that is
- a form needed in two conversions by `Do` operators that cannot name a copy, which are those of glyphs and those of an appearance or pattern without Resources of its own that content paints in resource dictionaries that do not name equal objects for the names it looks up
- such an appearance or pattern whose conversion adds overprint states or image XObjects
- one dictionary of an alpha mask that pages select with resources that read its group, which has no Resources of its own, in different ways

Other refusals:

- A form that paints itself through `Do` operators, also where a pattern's content reaches one of those forms first, throws `ResourceLimitError`.
- A converted glyph that text shows that would need an overprint state or an image XObject, which its font cannot name, throws `ValidationError` with reason `overprint-mode-change` or `color-operator`.

### Patterns and glyphs that nothing paints

Patterns and glyphs that nothing paints are converted in the default graphics state with their own Resources or, without them, the resource dictionary that names them, the first one when several do.

Such a glyph whose conversion would need an overprint state or an image XObject is left as it is.

### Rendering intents

With the `document` intent:

- a fill or stroke colour is converted with the intent in force where content paints with it, so one that is set before an `ri` or `RI` that changes the intent is set again after it, also in a form that starts with it, except that a colour that a pattern or glyph starts with, and one of an uncoloured pattern that a form does, keeps the intent in force where it was set
- a shading or mesh, and the Indexed lookup or tint transform of its colour space, is converted with the intent in force where `sh` paints it
- a shading pattern is converted with its `ExtGState` `RI` or else the intent that the content in whose resources it is defined started with
- a shading painted with two intents throws `ValidationError` with reason `color-space`
- a shading pattern selected only in content that nothing paints takes no intent from it
- likewise, an image XObject without an `Intent` entry is converted with the intent in force where `Do` paints it in any content that pages and annotation appearances paint
- an inline image is converted with its `Intent` entry or else the intent in force where it is painted, also one that names an Indexed, Separation or DeviceN space of the ColorSpace resources: where that is another intent than theirs, an Indexed space over an RGB or calibrated gray one is written into the image, and an image in a spot space moves to an image XObject
- such an image keeps the space of the resources where it is in a spot space in a Type 3 glyph, whose font cannot name an XObject, and where a glyph, pattern or appearance, or a form that a glyph draws, which are converted once, is painted in places that give the image different intents or spaces
- an image XObject without an `Intent` entry whose samples, Indexed lookup or tint transform are converted that is painted with two intents throws the same error, `ValidationError` with reason `color-space`
- an image mask, a CMYK image or a compressed image that is kept takes no intent
- the spaces of the ColorSpace resources, whose Indexed lookups and tint transforms any content can use, and the `Colorants` of any DeviceN space are converted with the relative colorimetric intent

### Step costs

Content is read once for each start state and set of resource values that convert it differently. A converted colour that a form starts with is part of that state only where the form, or a form it draws, can paint with it under another intent than the one it starts with, text as its rendering mode fills and strokes, or in a Type 3 font as its glyphs do. Repeated work costs these steps:

- Reading a stream again costs its encoded and decoded length and the bytes of samples its inline images decode. It is read again, too, where the resources give a colour space its inline images name another number of components, since that decides where their data ends.
- Reaching it again costs a step, one for each colour space its inline images name and one for each resource name it reads, among them, where it can paint in overprint mode 1, the names its `Do` and `Tf` operators select, since an image mask is converted there as a path is, and text in a Type 3 font as its glyphs are, whose own names count too where the font takes those of the page.
- Resolving such a name again in another resource dictionary costs a step for each colour space it reaches and the bytes of their colorant names and lookup data.
- Searching there for the free overprint state or image names costs a step for each pair of state names or each XObject entry it examines.
- Looking up again in another resource dictionary the objects that content without Resources of its own names costs a step for each name it looks up and each tiling pattern without Resources it paints.
- Comparing what those names hold walks each object and direct value once, at a step for each value it holds and each byte of its keys, names and strings.
- Taking the colour space of an image or shading again in another resource dictionary costs what resolving it again does.
- Resolving what it paints again, in another resource dictionary or for another page, costs a step for each form, pattern, text or shading operator and the length of each name it looks up.
- Walking a shared `Differences` array again costs its items and the bytes of its names.
- Writing a further copy of one conversion costs the content it converts and writes.

One conversion that takes more than `convertToCmyk`'s `maxCarrierScanSteps` such steps throws `ResourceLimitError`.

| Limit                                                                                              |            Value | Configurable by       | Error                |
| -------------------------------------------------------------------------------------------------- | ---------------: | --------------------- | -------------------- |
| Repeated work on content that forms, patterns, appearances and Type 3 glyphs paint, per conversion | 16,777,216 steps | `maxCarrierScanSteps` | `ResourceLimitError` |

## Limits and memory

### ICC profiles

`parseIccProfile` reads a profile in which a tag no colour transform uses is malformed, and a `tag-unreadable` warning in `warnings` names the tag. These tags are the description (`desc`), copyright (`cprt`), media black point (`bkpt`) and chromatic adaptation (`chad`), whose value is then `undefined`, and the transfer curves of the other kind of data: `kTRC` in a profile whose data is not Gray, and `rTRC`, `gTRC` and `bTRC` in one whose data is. `convertToCmyk` and `renderPage` convert colours through such a profile when it belongs to one of the document's `ICCBased` spaces, and `convertToCmyk` also takes it as `sourceRgbProfile` unless it would write that profile into the file, as it does to tag a compressed image that is kept. `writeGtsPdfxOutputIntent`, `convertToCmyk` for its `outputProfile` and for a `sourceRgbProfile` that it would write, and `iccBased` refuse it with `InvalidProfileError`. `checkPdfX4` reports a violation for an output intent that holds one.

`parseIccProfile` limits input to 24 MiB by default before making its own copy and throws `ResourceLimitError` past it. Its `maxIccProfileBytes` option sets another limit of at least 132 bytes.

`convertToCmyk`, `writeGtsPdfxOutputIntent` and `checkPdfX4` apply the 24 MiB default to every profile they parse.

An image's embedded ICC profile is limited to 4 MiB.

### Streamed output

Converted Flate images are generated as the save stream is read, so `toBytes()` materializes output that `toStream()` can deliver in bounded memory.

Images that `convertToCmyk` converts from FlateDecode or unfiltered data are decoded one row at a time and written as the saved stream is read. `save()` then returns `kind: 'streamed'` with `toStream()` and `measureByteLength()`, while `toBytes()`, `chunks` and each read of `byteLength` generate the output again.

### Image memory

Image conversion holds:

- bounded input rows
- one CMYK output row
- for a colour-key mask, one mask row
- for a soft mask with a `Matte`, one soft-mask row and its alpha values

It throws `ResourceLimitError` when those rows exceed `loadDocument`'s `maxDecodedBytes` option (16 MiB by default).

Image XObjects are decoded by image row behind any chain of the filters [above](#images), and a JPEG selected for transcoding is decoded by MCU row. Each filter of a chain also holds buffers of a fixed size, less than 300 KiB, and each predictor 128 KiB and at most two of its rows.

A converted JPEG image XObject or inline JPEG selected for transcoding must fit its decoded samples within `maxDecodedBytes`. `measureByteLength()` regenerates the encoded stream to count it without retaining it.

Other inline RGB images are decoded whole and limited to `maxDecodedBytes` or 4 MiB, whichever is smaller.

### Deflater and row cache memory

| Buffer                       | Size                                                    |
| ---------------------------- | ------------------------------------------------------- |
| Deflater input block         | 1 MiB                                                   |
| Deflater LZ77 tokens         | up to 4 MiB                                             |
| Deflater encoded bytes       | one block                                               |
| Shared RGB-to-CMYK row cache | 512 KiB per distinct transform that converts 8-bit rows |

## The bundled sRGB profile

`srgbColorSource()` returns a built-in sRGB source for `createColorTransform`, so converting sRGB artwork to CMYK needs no caller-supplied profile. `srgbProfileBytes()` returns a new copy of the same profile's bytes for `convertToCmyk`'s `sourceRgbProfile` or anything else that takes profile bytes.

The profile is the International Color Consortium's `sRGB2014.icc`, an ICC version 2 matrix/TRC display profile of 3,024 bytes, embedded unmodified. It is a real profile rather than an analytic definition because `convertToCmyk` tags kept DCT and JPX images with the bytes of `sourceRgbProfile`, so one profile serves both functions.

All four rendering intents share its device-to-PCS transform and differ only in the destination profile's tables, black-point compensation and, for absolute colorimetric, the D50 media white of an ICC version 2 display profile.

### Accuracy

Over the 6,189-colour sample set of the repository's oracle tests, conversions to three CMYK profiles agree with LittleCMS 2.16 through the same profile within 0.019 ΔE2000 for every intent with and without black-point compensation, and with LittleCMS through two other sRGB profiles within 0.035 ΔE2000.

The profile's tone curves stay within 1/65535 of the IEC 61966-2-1 decoding function.

## Output intents

The `outputIntent` identifier names the intended printing condition, independently of the profile bytes.

For an identifier in the [ICC CMYK Characterization Data registry](https://registry.color.org/cmyk-registry/):

- `Info` defaults to the identifier
- `OutputCondition` defaults to the registry's designation and medium
- `RegistryName` defaults to `http://www.color.org`

Any other identifier needs `info`, or the pass throws `ValidationError` `output-intent-conflict`. The pass also throws it for an `info` that reads back as empty, such as one that holds only a [language escape](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) (ISO 32000-1:2008, 7.9.2.2), unless the identifier reads back as a registered one.

For an existing output intent and catalog:

- An existing output intent whose embedded profile differs or is absent is refused with the same reason, `output-intent-conflict`, unless `existing: 'replace'` is selected.
- An identical indirect profile object is reused.
- The intent written is the only GTS_PDFX one the file keeps. Of several with this profile, the first that names `outputConditionIdentifier`, or else the first, is updated and the others are removed and listed in `removedSubtypes`. Intents of other subtypes with this profile, such as `GTS_PDFA1`, stay.
- Otherwise, a page `ICCBased` colour space whose profile stream has N 4 and decodes to exactly the bytes of `outputProfile` shares that stream, so the file carries the profile once. Only the `ColorSpace` resources of pages are searched, not those of forms or annotations, so a space created with `iccBased` is found once a page draws with it. A `ColorSpace` dictionary that several pages share is searched once when it is an indirect object, or when it is written directly in a `Resources` that is itself written directly in the page tree node the pages inherit it from (ISO 32000-1:2008, 7.7.3.4). A direct one inside an indirect `Resources` that the parsed-object cache does not keep is parsed again with that object for each page that reaches it, and each parse is charged and searched. A stream is decoded only when its N is 4, once however many pages name it, and a stream with any entry other than `Length`, `Filter`, `DecodeParms`, `DL`, `N` and `Alternate`, such as `Range` or `Metadata`, is not shared (ISO 32000-1:2008, 8.6.5.5, Table 66).
- With `pdfx`, a catalog with `Extensions` is refused with `pdf-extensions`.

This follows the output-intent entry types in [ISO 32000-1:2008, 14.11.5, Table 365](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf).

Nothing checks that `outputProfile` characterizes the condition `outputConditionIdentifier` names, so pass that condition's ICC profile.

## PDF/X-4 metadata and pages

### Metadata

With `pdfx`, the pass:

- writes Info `/GTS_PDFXVersion` and XMP `pdfxid:GTS_PDFXVersion`
- removes the identification of an earlier PDF/X version: Info `/GTS_PDFXConformance` and XMP `pdfx:GTS_PDFXVersion` and `pdfx:GTS_PDFXConformance`
- preserves an existing XMP `DocumentID`, `VersionID` and `RenditionClass`
- writes `VersionID` `1` and `RenditionClass` `default` when the packet has none
- derives `InstanceID` deterministically from the edit
- makes the other values of Info and XMP agree, dropping the characters XML 1.0 cannot carry from Info text it writes to both, as [Metadata](metadata.md#values-the-input-leaves-out) describes

`metadataDate` and `trapped` are required because neither can be inferred from page colours.

### PDF version

The pass lowers a header or catalog version above 1.6 to 1.6, the version ISO 15930-7:2010, Table 1 gives for PDF/X-4, and the next `save()` reports `version-lowered` in its warnings.

PDF 2.0 has text strings in UTF-8, which PDF 1.6 reads as other characters (ISO 32000-1:2008, 7.9.2.2), so lowering a PDF 2.0 file writes them as UTF-16BE: every value of Info, and the titles of outlines, the text of annotations and form fields, layer names, page label prefixes, file specification names, collection items, the units of measurements, the language and alternate text of structure elements, the metadata of document parts and the text of output intents. That includes strings in an array, strings and arrays that are objects of their own, and text streams, such as a long field value or a script.

These stay as they are stored:

- strings in the property lists of content streams
- strings of entries that PDF does not define as text, such as the keys of name trees, and the `Script` of a requirement handler, which names such a key
- text streams that cannot be decoded

Placing optional content requires PDF 1.5, or PDF 1.6 when it writes visibility expressions or locked groups.

### Page boxes

On a page with neither TrimBox nor ArtBox, the default adds a TrimBox equal to the CropBox, which itself defaults to the MediaBox, reduced to the MediaBox and to an explicit BleedBox, and reports its page index in `addedTrimBoxes`. On a page that sets both boxes, of which PDF/X allows one, such as a page `writeIllustratorPdf` draws, the ArtBox is removed and its page index reported in `removedArtBoxes`. An ArtBox without a TrimBox is kept.

### Transparency

Pages whose content invokes transparency gain an isolated DeviceCMYK page group when they have no group already.

An image invokes it with an `SMask` entry or with `SMaskInData` 1 or 2, which says that its JPEG 2000 data holds opacity (ISO 32000-1:2008, Table 89). An image with a `Mask` entry, a stencil or colour key mask, counts here too, although it paints opaquely.

An annotation's normal appearance stream is read as a form XObject whatever its `Subtype`, unless that marks it as an image, because [ISO 32000-1:2008, 12.5.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) makes every appearance stream a form XObject. One whose content cannot be decoded is refused with `ValidationError` `unreadable-resource`, as a form is.

A Type 3 glyph procedure is read for transparency with the Resources of each font that shows it.

A selected font, or its CharProcs, glyph procedure or Resources, that the loader refuses to read, such as a reference to another generation without `generationMismatch: 'null'`, is refused, as a form, pattern or graphics state is.

A page whose glyph reads take more than `maxDecodedBytes` steps throws `ResourceLimitError`. Each of these counts one step:

- an entry of a CharProcs dictionary each time it is walked, which is once unless a glyph selects another font that shares it before the walk ends or holds an inline image that names a colour space
- a name that the glyph procedure of an entry selects and that is looked up again, when that glyph was read before
- a later font that reads a walked CharProcs dictionary with other Resources, and each resource name that font looks up again, up to the first that uses transparency
- a byte of a glyph procedure read again before its first read ends, or with Resources that give a colour space its inline images name another number of components

Page boxes and transparency group entries follow [ISO 32000-1:2008, Table 30 and 14.11.2 for page boxes, and 11.4.7 and 11.6.6, Table 147, for the page group](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf).

### What the pass does not verify

These entries declare PDF/X-4 in the file. The pass does not verify the rules `checkPdfX4` reports as `not-checked`.

## Checking PDF/X-4

`checkPdfX4` takes a document from `loadDocument` and reports `passed`, `violation` or `not-checked` for each rule, with its source and authority. `loadDocument` refuses encrypted input before the checker runs.

### What it checks

On readable objects it checks for:

- a GTS_PDFX output intent and its required entries
- an embedded parsable Gray, RGB or CMYK output profile with a BToA transform
- `pdfxid:GTS_PDFXVersion` `PDF/X-4`
- Info Trapped `True` or `False`
- matching XMP `pdf:Trapped`, as a separate house-policy rule
- one print-area box per page within its MediaBox, BleedBox and CropBox
- the absence of JavaScript actions, XFA and form fields, LZW filters in reachable streams and inline images, embedded files and file attachments, reference XObjects, alternate images, OPI entries and streams whose data is in another file

Inline images are found in content without Resources of its own as the pages that reach it through their resources and annotations read it, or as any page would where none does.

It reports the presence of `xmpMM:DocumentID`, `VersionID` and `RenditionClass` but does not check their PDF/X-4 requirement.

### What it reports as `not-checked`

The checker reports `not-checked` for:

- the PDF/X-4 version limit
- PDF 1.7-only keys
- ICC version limit
- XMP media-management identification
- annotation placement
- transfer functions
- font embedding
- spot alternates
- PostScript XObjects
- `BX`/`EX`
- rendering intents
- architectural limits
- transparency details
- optional-content configurations

ISO 15930-7:2010, clause 6 sets these requirements, and the checker does not implement them.

An entry that cannot be read, such as a reference to another generation or an object that does not parse, leaves only the rules that need it `not-checked`, and a violation found elsewhere is still reported. A page box that is read but is not an array of four numbers is an `X4-BOXES` violation. Each box of a page is read by itself, so one that cannot be read leaves the rule `not-checked` only when the others show no violation.

These rules also report `not-checked` in the following cases:

| Rule                                            | Also reports `not-checked` when                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `X4-OI-PRESENT`                                 | several GTS_PDFX output intents are present                                                            |
| `X4-OI-ENTRIES`, `X4-OI-PROFILE`                | no GTS_PDFX output intent is present, or several are and the first shows no violation                  |
| `X4-OI-PROFILE`                                 | the profile exceeds a parsing limit, is not output class, or lacks AToB1 for an unregistered condition |
| `X4-FORMS`                                      | `Fields` is not a readable array                                                                       |
| `X4-JS`                                         | non-JavaScript additional actions are present                                                          |
| `X4-JS`, `X4-LZW`, `X4-EMBEDDED`, `X4-EXTERNAL` | any reachable object cannot be read                                                                    |

A `no-violation-found-by-these-rules` summary means only that the implemented checks found no violation. Nothing here certifies PDF/X-4.

### Sources

Each rule reports the sources it follows. For PDF structure they are [ISO 32000-1:2008, 14.11.5, Table 365 (output intents), 14.11.2 (page boundaries) and Table 317 (Trapped)](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf).

The checker labels ["PDF/X in a Nutshell" (PDF Association, 2017)](https://pdfa.org/wp-content/uploads/2017/05/PDFX-in-a-Nutshell.pdf) as an industry explainer and [CGATS, "Application Notes for PDF/X Standards," Version 4 (2006)](https://printtechnologies.org/standards/files/pdf-x-application-notes_v4-sep06.pdf) as predecessor guidance for PDF/X-1a, PDF/X-2 and PDF/X-3. Those sources are the basis of the checks that do not cite ISO 15930-7; they do not replace it.
