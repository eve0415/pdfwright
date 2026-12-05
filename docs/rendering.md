# Rendering pages

`@pdfwright/core/render` exports `renderPage`, `encodePng` and `RENDER_REVISION`, with the types `RenderPageOptions`, `RenderSize`, `RenderBox`, `RenderedPage`, `RenderWarning`, `RenderWarningKind`, `MissingFont` and `EncodePngOptions`.

`renderPage(document, pageIndex, options?)` draws one page of a document `loadDocument` loaded and returns `{ width, height, rgba, warnings }`: `width` by `height` pixels of 8-bit sRGB with straight alpha, four bytes a pixel, rows top to bottom, and what was drawn otherwise than the page describes. It is synchronous and runs inside one document operation, as `extractText` does. `encodePng(page, options?)` encodes such pixels as a PNG.

## What is drawn

The page is drawn inside the chosen page box intersected with the MediaBox (ISO 32000-1:2008, 14.11.2), rotated by its Rotate and scaled by its UserUnit, with the content its content streams describe and the normal appearances of the chosen annotations drawn over it.

- Fills under the nonzero and even-odd rules, and strokes with every line cap, line join, miter limit and dash pattern. The pen is round in user space, so a stroke under a skewed or unevenly scaled matrix is stroked in user space and mapped to the page. A line width of 0 draws the thinnest line the page can show, one pixel wide.
- Clipping paths and text clips (render modes 4 to 7), each glyph of a text clip united into the clip on its own.
- Text in fonts whose embedded program is CFF (FontFile3 Type1C or CIDFontType0C, or an OpenType font with a `CFF ` table) or TrueType (FontFile2, or an OpenType font with `glyf` outlines), and Type 3 glyph procedures, whose paints are drawn like any other. Glyphs are placed by the widths the PDF gives, and their outlines are not scaled to them. Render modes 0 to 2 and 4 to 6 fill, stroke, or fill and then stroke; modes 3 and 7 paint nothing.
- Colours in every colour space family, converted to sRGB. An ICCBased, CalGray, CalRGB or Lab space converts through its own definition. DeviceCMYK converts through the resources' DefaultCMYK space, except inside an ICCBased space's Alternate, else the file's output intent profile when it is a usable CMYK profile and `outputIntent` is `honour`, else the `defaultCmykProfile` option, else the built-in CMYK profile; DeviceRGB through DefaultRGB, else an RGB output intent profile, else as sRGB; DeviceGray through DefaultGray, else a Gray output intent profile, else as sRGB's grey axis. ICC conversions are relative colorimetric with black point compensation, into the ICC's sRGB2014 profile.
- Constant alpha (`CA`, `ca`), with the alpha of the enclosing transparency groups multiplied in and each paint composited Normal over what is below it.

Edges are anti-aliased. Curves are flattened to within a tenth of a pixel. A path whose winding number is proven to take only the values 0 and +1, or only 0 and −1, everywhere is scanned by integrating exact cell areas; any other path, one of more than 1,024 segments, every glyph of a text clip and every stroke outline whose pieces can overlap are scanned in the overlapping mode, which applies the fill rule at 64 sub-scanlines a pixel row and integrates each filled span exactly across the row. In the overlapping mode each horizontal boundary in a pixel row adds up to two levels of error out of 255, and the errors of the boundaries that share a row add, so its error bound grows with the number of horizontal boundaries in a pixel row.

Paths reaching far outside the page are projected onto a box one pixel larger than the page before they are flattened, which keeps the winding number of every pixel the page holds. A path with a coordinate that is not finite on the page is not drawn.

## What is approximated

Each approximation is reported with a warning, once per subject.

- **Transparency groups** are drawn directly onto the page, their paints at the alpha the enclosing groups fold into theirs, without the group's blend mode, soft mask or knockout. A group whose alpha is below 1, whose blend mode is not Normal, that has a soft mask or that is a knockout group raises `transparency-approximated`.
- **Soft masks** are not applied. The content of a soft mask's group never reaches the page, and a paint whose graphics state has a soft mask is drawn unmasked, with `transparency-approximated`.
- **Blend modes** other than Normal are drawn as Normal, with `transparency-approximated`.
- **Shadings** are drawn in one flat colour through the shading's colour space, with `shading-approximated`. A shading of type 1 to 3 takes its Function at the middle of its Domain (for type 1 the centre of the Domain rectangle), each evaluation charged as the content interpreter charges one. A shading of type 4 to 7 drawn by a shading pattern takes the pattern shading's Background, and otherwise sRGB 128 128 128; `sh` ignores Background, which applies only to a shading pattern (ISO 32000-1:2008, Table 78). `sh` fills the current clip, inside the shading's BBox when it has one, and a shading pattern fills the shape it paints.
- **Tiling patterns** are drawn in one flat colour, with `pattern-approximated`: a coloured pattern in sRGB 128 128 128, an uncoloured one in the colour `scn` gave in its underlying colour space. The pattern cell's content is not drawn.
- **Fonts whose program cannot be drawn** are drawn from a program `fontProvider` gives, or else each glyph as a box in sRGB 204 204 204 at the paint's fill alpha, with `font-not-drawn` naming the font's BaseFont and why. A font that embeds no program, a Type 1 program (FontFile) or a CFF2 program, a program of another kind, and a program that cannot be read are drawn so. A box is as wide as the glyph's PDF width, 500 thousandths of the text space unit when the font gives none, and reaches from the font's descent to its ascent, as the font descriptor, its FontBBox or the standard 14 metrics give them, else from −200 to 800. Glyphs whose own charstring or `glyf` entry cannot be read, and codes whose CID depends on a predefined CMap no `cmapProvider` supplied, are drawn as boxes with the same warning.
- **Images are not decoded yet.** Every image XObject, inline image and stencil mask (`ImageMask`) is drawn as a grey placeholder: its unit square filled in sRGB 128 128 128 at the paint's fill alpha, with one `image-not-drawn` warning per image. No image data is read beyond what the content interpreter reads.

`fontProvider(font)` is called at most once per font in a call, only when the font's program as a whole cannot be drawn, with a `MissingFont` of the font's BaseFont (`name`), `subtype`, `reason` (`not-embedded`, `type1`, `cff2`, `unsupported-program` or `damaged`), the descriptor's `flags`, and for a Type 0 font the `ordering` of its CIDSystemInfo. It returns a font program or undefined. For a simple font, a returned sfnt is read as an embedded TrueType or OpenType program is, by its `glyf` or `CFF ` outlines, and anything else as a bare CFF program, through the same glyph selection as an embedded program. A font program from `fontProvider` replaces a missing Type 0 font only when it is a CID-keyed CFF program, bare or inside an OpenType font, whose charset maps the font's CIDs to glyphs, so a TrueType program offered for a missing CIDFontType2 font is not used and that font's glyphs are drawn as grey boxes with a `font-not-drawn` warning, since its CIDToGIDMap names glyphs of the missing program. What `fontProvider` throws propagates from `renderPage` unchanged.

## What is ignored

These parts of the graphics state and of the page change nothing drawn, and raise no warning:

- the rendering intent (`ri`, `RI`): every ICC conversion is relative colorimetric;
- `AIS`, the alpha source flag, and `TK`, text knockout;
- flatness (`i`, `FL`): curves are flattened to a tenth of a pixel whatever it says;
- overprint (`OP`, `op`, `OPM`): overprint is not simulated;
- transfer functions (`TR`, `TR2`) and halftones (`HT`);
- an image's `/Interpolate`.

Optional content is drawn in the states of the document's default configuration (`/D` in OCProperties): its BaseState, ON and OFF arrays, for the intents it uses. No usage application dictionary is applied, for viewing or for printing, so content that only a print usage turns off is drawn. `optionalContent: 'ignore'` draws everything.

## Options

| `RenderPageOptions` option | Default                                      | What it does                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `size`                     | `{ kind: 'fit', width: 1024, height: 1024 }` | `{ kind: 'resolution', pixelsPerInch }` scales the page by `pixelsPerInch / 72` pixels a point; `{ kind: 'fit', width, height }` by the largest scale at which the rotated box fits inside `width` by `height` pixels. The buffer is the scaled box rounded to whole pixels, at least 1 by 1, and the content is not stretched to the rounded size.          |
| `box`                      | `'CropBox'`                                  | The page box drawn, `CropBox`, `MediaBox`, `BleedBox`, `TrimBox` or `ArtBox`, intersected with the MediaBox; an absent box takes its default (ISO 32000-1:2008, 14.11.2, Table 30). A box with no area inside the MediaBox throws `ValidationError` `page-box-empty`.                                                                                        |
| `optionalContent`          | `'default'`                                  | `default` hides what the default configuration turns off; `ignore` draws everything.                                                                                                                                                                                                                                                                         |
| `annotations`              | `'view'`                                     | Whose normal appearances are drawn over the page: those displayed on a screen, neither Hidden nor NoView (`view`), those that print (`printable`), or none (`none`).                                                                                                                                                                                         |
| `outputIntent`             | `'honour'`                                   | `honour` converts device colours through the file's output intent profile: of the output intents that have a DestOutputProfile, the first whose S is GTS_PDFX, else the first; `ignore` reads none.                                                                                                                                                          |
| `defaultCmykProfile`       | the built-in CMYK profile                    | A CMYK ICC profile that converts DeviceCMYK where neither a DefaultCMYK space nor an honoured output intent applies. One that cannot be parsed, is not a CMYK profile or cannot convert to sRGB throws `InvalidArgumentError` before anything is drawn, and one whose parsing passes a resource limit, such as `icc-tags`, throws that `ResourceLimitError`. |
| `background`               | `'paper'`                                    | `paper` draws on opaque white; `transparent` on transparent black.                                                                                                                                                                                                                                                                                           |
| `fontProvider`             | none                                         | Gives a program for a font whose own program cannot be drawn, as above.                                                                                                                                                                                                                                                                                      |
| `cmapProvider`             | none                                         | Supplies the predefined CMaps Type 0 fonts name, as for text extraction.                                                                                                                                                                                                                                                                                     |
| `maxPixels`                | 2,097,152                                    | The most pixels the page buffer may hold.                                                                                                                                                                                                                                                                                                                    |
| `maxRenderBytes`           | 33,554,432 (32 MiB)                          | The most bytes the rendering buffers other than the page's may hold at once.                                                                                                                                                                                                                                                                                 |
| `maxProcessedBytes`        | the document's limit                         | The most bytes the call may process, capped by the document's own `maxProcessedBytes`, which defaults to 1 GiB or 64 times the file's length, whichever is larger.                                                                                                                                                                                           |

A page index that is not a page of the document, and an option outside its domain, throw `InvalidArgumentError` naming it.

`encodePng(page, options?)` takes any `{ width, height, rgba }` whose `rgba` is a `Uint8ClampedArray` of `width × height × 4` bytes. It writes truecolour (colour type 2) when every alpha is 255, else truecolour with alpha (colour type 6), each row filtered by the filter whose residuals sum smallest, with an `sRGB` chunk and its `gAMA` and `cHRM` fallbacks. `EncodePngOptions` holds `level`, the zlib compression level from 0 to 9, by default 1, and `maxPixels` and `maxRenderBytes` with the same defaults as `renderPage`'s, past which it throws `ResourceLimitError` `max-render-pixels` or `max-render-bytes`. The same pixels and options give the same bytes in every runtime.

## Limits

Three limits bound a call besides the content interpreter's own:

- `maxPixels` bounds the page buffer. Its area is checked before anything is allocated, and past it `ResourceLimitError` `max-render-pixels` is thrown.
- `maxRenderBytes` bounds the buffers drawing allocates, each reserved before it is allocated and released when it is no longer needed: the coverage of each fill, one byte per pixel of the fill's box within its clip; the scan converter's scratch, eight bytes per pixel of that box when integrating cell areas, or eight bytes per column and 1,036 bytes in the overlapping mode; and the mask of each clipping path that is not an axis-aligned rectangle and of each text clip, one byte per pixel of its box within its parent's, held while the clip is in force. An axis-aligned rectangle clip needs no mask.
- `maxProcessedBytes` bounds the bytes the call processes, which the charges below count.

What a limit ends depends on what it bounds.

- A limit that bounds the call ends the page: `renderPage` throws its `ResourceLimitError`. These are `max-processed-bytes`, `max-render-pixels`, the content interpreter's limits (`max-operations`, 10,000,000 operations; `max-content-bytes`, 268,435,456 content bytes; `content-stream-depth`; `path-points`, 1,048,576 points in one path; `clip-paths`, 65,536 clipping paths kept at once; `clip-glyphs`, 262,144 glyphs added to clips; `max-glyphs`, 1,000,000 glyphs), the document's limits, such as `max-decoded-bytes`, and a limit met while a colour space or profile is read or a colour converted, such as `icc-tags`, `color-space-depth` or a tint transform's `calculator-stack-values`. Damage in a colour space or profile is a warning, but a limit is not damage, so an output intent profile past a resource limit ends every page that paints a device colour while `outputIntent` is `honour`, unless a Default space of the page's resources converts that colour first.
- A limit that bounds one object skips that object with a `paint-not-drawn` warning whose `reason` names it, and the page goes on: `flatten-depth` (16 bisections along a branch of a cubic), `render-path-segments` (65,536 segments in a flattened path or stroke outline) and `render-dash-steps` (65,536 dash steps across a stroke) for a path, and `max-render-bytes` wherever the gauge refuses the buffers of one paint or the clip mask it needs. A glyph past `glyph-outline-points` (65,536 points), `glyph-outline-contours` (16,384 contours), `glyph-outline-depth` (16 levels of composite glyphs) or `glyph-outline-components` (4,096 component records) is drawn as a box, with a `paint-not-drawn` warning naming the limit, and is not read again in the call.
- A `ParseError` or `UnsupportedFeatureError` met while drawing one object, such as a shading that cannot be read, and a coordinate or matrix that is not finite on the page, skip that object the same way, with the error's reason where it has one.

When the clip a paint needs cannot be built, that paint is skipped with `paint-not-drawn`, and the paints that follow it under the same clip are skipped without building it again and without a further warning; a paint under the same clip after a paint under another clip, or under a clip inside it, builds it again.

A page box with no area inside the MediaBox throws `ValidationError` `page-box-empty`, and a box, Rotate or UserUnit that cannot be read throws `ParseError`.

## Memory

A call holds the page's RGBA, `width × height × 4` bytes and so at most four times `maxPixels` (8 MiB at the default), plus at most `maxRenderBytes` (32 MiB at the default) of drawing buffers. Outside that gauge, each of these has a bound of its own:

- the colour resolver's kept conversions, 16 MiB in up to 256 colour spaces, unless one space alone holds more, beside up to 1,024 converted colours per kept space and the output intent's and device spaces' conversions;
- the glyph outline cache, 4 MiB as it counts them, about 1.02 times that in memory;
- the content interpreter's clipping paths, at most `maxClipPaths` (65,536) kept at once, about 37 MB at one point a path, each further point holding the 16 bytes it is charged, and its clip glyphs, at most `maxClipGlyphs` (262,144), about 37.5 MB at 143 bytes a glyph;
- the font cache, which keeps each font the page selects, read once, and has no byte bound of its own: what it holds is bounded by the bytes decoding and parsing its fonts charges, each stream no larger than the document's `maxDecodedBytes`;
- the decoded font programs, one per font drawn, bounded by the bytes the call is charged for decoding them, and the programs `fontProvider` returned, each charged its length when it is read;
- at most 256 warnings.

Everything is dropped when the call returns. Fonts, glyph outlines and colour conversions are read again on every call, since no cache is carried from one call to the next: TIMING.

## Charges

A call charges its processed bytes to the document operation it runs in, as every inspection call does: the objects it parses and the streams it decodes, content streams, forms, Type 3 glyph procedures, soft-mask groups, annotation appearances, font programs and ICC profiles among them, and each tint transform evaluation. Drawing charges besides:

- 16 bytes for each point of a path the content interpreter keeps for drawing, 544 bytes for each clipping path it keeps, a form's and a tiling cell's BBox among them, and 48 bytes for each glyph it adds to a text clip;
- 16 bytes for each segment of a flattened fill, stroke outline, clipping path or text clip glyph, the closing line of each subpath included;
- one byte for every 4 cells the scan converter sweeps, every 4 pixels composited onto the page, every 4 pixels a glyph is united into a text clip with, and every 4 pixels of a clip mask intersected with its parent's mask, a fill paying both for the cells it sweeps and for the pixels it composites;
- one byte for every 2 sample-edge visits of the overlapping scan mode, beside the cells it sweeps;
- 16 bytes for each point and 16 for each component record a glyph outline read adds, including a read that ends past a limit; an outline taken from the outline cache charges nothing;
- the length of each program `fontProvider` returns, when it is read: once, unless the document's objects are edited during the call, which reads it again;
- for a shading drawn flat, what the content interpreter charges for one evaluation of its Function.

The fraction of a byte the cells and visits leave over carries to the next charge, so that many small paths are charged their total. `encodePng` runs outside any document operation and charges nothing.

## Warnings

`RenderWarning` is `{ kind, detail, reason? }`. A page keeps one warning per kind and subject, the first one met, in the order they were first met. Its subject is a font's cache key for a font warning, an image's object reference, or for an inline image its paint, for an image warning, the paint for `paint-not-drawn`, or the font and character code for a glyph drawn as a box past a glyph outline limit, and the detail for a colour warning. After 256 warnings, every further warning whose kind and subject were not kept is counted, repeats included, and one `warnings-truncated` warning ends the list with the count in its detail.

| Kind                        | When it is raised                                                                                                                                                                                     |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `icc-profile-unusable`      | An ICCBased profile cannot be read or used; its colours convert through its Alternate or the device space of its number of components.                                                                |
| `calibrated-space-unusable` | A CalGray or CalRGB dictionary cannot be used; its colours convert as the device space of its number of components.                                                                                   |
| `default-space-unusable`    | A DefaultGray, DefaultRGB or DefaultCMYK space does not resolve to a colour space of its family's number of components, and is ignored; one whose object cannot be read is ignored without a warning. |
| `output-intent-unusable`    | The output intent profile cannot be read or is not a Gray, RGB or CMYK profile, and is ignored.                                                                                                       |
| `indexed-lookup-short`      | An Indexed lookup is shorter than its entries need; the missing bytes are read as 0.                                                                                                                  |
| `tint-transform-failed`     | A tint transform fails for a colour, which then takes the alternate space's minimum of each component.                                                                                                |
| `colour-space-unreadable`   | A colour space cannot be read at all, and what it paints is not drawn.                                                                                                                                |
| `font-not-drawn`            | A font's glyphs, or some of them, are drawn as grey boxes, since neither its program nor one from `fontProvider` gives their outlines.                                                                |
| `image-not-drawn`           | An image is drawn as a grey placeholder, since images are not decoded.                                                                                                                                |
| `transparency-approximated` | A transparency group is drawn directly, a paint is drawn without its soft mask, or a blend mode is drawn as Normal.                                                                                   |
| `shading-approximated`      | A shading, or a shading pattern, is drawn in one flat colour.                                                                                                                                         |
| `pattern-approximated`      | A tiling pattern is drawn in one flat colour.                                                                                                                                                         |
| `paint-not-drawn`           | One object is skipped, or one glyph drawn as a box, with `reason` naming the limit or error reason that skipped it.                                                                                   |
| `content-unreadable`        | The content interpreter could not read part of the content, such as an object it names, a stream it draws or the rest of a content stream, which is not drawn; these come after the other warnings.   |
| `warnings-truncated`        | Warnings past the first 256 were dropped, with their count in the detail.                                                                                                                             |

A colour warning's `reason` is the reason of the error behind it, where that error carries one. A transparency group, paint or blend mode in content optional content hides raises no approximation warning.

## Determinism

The same document, page and options give identical pixels in Node, Bun, Deno, Cloudflare Workers and browsers. Arithmetic that reaches pixels or geometry is restricted to operations every engine computes identically: addition, subtraction, multiplication, division and square root, which IEEE 754 rounds correctly, the exact operations of `Math.fround`, `Math.abs`, `Math.floor`, `Math.ceil`, `Math.round`, `Math.min` and `Math.max`, integer operations and typed-array stores, with the library's own colour, ICC and function kernels in place of the engine's transcendental functions. Every sort takes a total comparator.

The built-in CMYK profile is an assumption made for rendering only. It is a corrected copy of `CGATS001Compat-v2-micro.icc` from Compact ICC Profiles, released under CC0 1.0, and `renderPage` converts DeviceCMYK through it only when no DefaultCMYK space applies, the file has no usable CMYK output intent or `outputIntent` is `ignore`, and no `defaultCmykProfile` is given. A DefaultCMYK space does not apply inside an ICCBased space's Alternate, so a four-component ICCBased space whose profile cannot be used, warned of with `icc-profile-unusable`, can convert through it on a page that has DefaultCMYK. Conversion to CMYK and the PDF/X checks assume no profile ([Colour conversion and PDF/X-4](colour-and-pdfx.md)).

## Render revisions

`@pdfwright/core/render` exports a positive integer `RENDER_REVISION`, starting at 1. For the pages its render revision test pins, identical input and options produce identical RGBA samples from `renderPage` and identical PNG bytes from `encodePng` in Node, Chromium, Cloudflare Workers, Bun and Deno while the revision stays the same. Each page is drawn at 144 pixels per inch without a warning.

| Pinned page     | What it draws                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `fillRules`     | A star and two nested squares wound the same way, filled under the nonzero rule and under the even-odd rule.                           |
| `strokes`       | Open polylines with each cap style and join style, a dashed curve with round caps, and a rectangle filled and stroked.                 |
| `clips`         | Fills inside a rectangular clip, a curved clip and the clip of two TrueType glyphs in render mode 7.                                   |
| `trueTypeText`  | Simple and composite glyphs of an embedded TrueType font under a skewing text matrix, filled, stroked, and filled and stroked.         |
| `cffText`       | Glyphs of an embedded CFF font with horizontal scaling and character spacing.                                                          |
| `type3Text`     | A Type 3 glyph set with `d0` that paints in its own colour and one set with `d1` that paints in the fill colour with an even-odd hole. |
| `colourSpaces`  | Fills in DeviceCMYK, an Indexed space, a Separation space with a Type 2 tint transform, DeviceGray and DeviceRGB.                      |
| `constantAlpha` | A fill and a stroke at constant alpha 0.3 over opaque fills.                                                                           |
| `rotatedPage`   | A page rotated 90 degrees clockwise with a CropBox inside its MediaBox and a UserUnit of 2.                                            |

| Revision | What changed                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `1`      | The first revision: paths, clips and text drawn, with transparency, shadings and tiling patterns approximated and images drawn as placeholders. |

The revision is raised whenever identical input and options produce different pixels or PNG bytes, including when a fix corrects the output.
