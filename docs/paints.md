# Walking paints

`walkPaints(document, pageIndex, visit, options)` of `@pdfwright/core/inspect` calls `visit` with each painting operation of a page in content order, then with those of the annotations its `annotations` option chooses, none by default (`'none'`, `'printable'`, `'view'`, as `renderPage` draws by default, or `'all'`), until `visit` returns `'stop'`.

The result keeps up to 1,024 warnings, giving distinct warnings priority and filling any remaining places with repeats, plus a final `warnings-truncated` entry when warnings were omitted.
The [inspection warning rules](inspecting.md) also describe how omitted warnings affect `complete`.

## What a walk visits

`walkPaints` walks fills, strokes, glyph fills and strokes, images, image masks and shadings, in forms, tiling pattern cells, Type 3 glyph procedures, soft-mask groups and annotation appearances.
It also reports each chosen annotation without an appearance to draw.

- A fill and stroke and text that fills and strokes give two paints, fill first.
- A tiling pattern's paint and a Type 3 glyph are not paints of their own, since the paints of the cell or the glyph's procedure follow.
- Paths that only clip are not paints.

## What a paint marks

Each paint says what it marks: `none`, `color` or `unknown`.

### `mark: 'none'`

`mark: 'none'` leaves no mark, because any one of these holds:

- optional content hides it in a reading every renderer shares
- its alpha is 0 (for an image or image mask, that of the transparency groups it is in, since Ghostscript draws an image it downsamples whatever its own alpha)
- it is in a soft mask's group
- it paints a Pattern space with no pattern

### `mark: 'color'`

`mark: 'color'` deposits `color`, composited with the Normal blend mode and no transfer function:

- its space
- its components after Default colour space substitution and an Indexed space's lookup
- for a Separation or DeviceN space, the `alternate` colour its tint transform gives

### `mark: 'unknown'`

`mark: 'unknown'` is a paint whose colour the walk does not know:

- an image's samples
- a shading
- a paint that optional content hides only in a reading renderers differ on:
  - a membership dictionary with a visibility expression, the `AllOn` policy, an unknown policy, or an `OCGs` entry that is not an array of groups, which 8.11.2.2 reads as this does
  - a repeated key in an optional content dictionary
  - an annotation's `OC` entry, which Ghostscript ignores when printing
  - in `optionalContent: 'print'`, a membership dictionary that hides it through a group the default configuration turns off and its own `PrintState` turns on, which Ghostscript and pdf.js leave off
- a colour that cannot be resolved, among them:
  - an Indexed index past `hival` or below -1, which renderers paint differently
  - an Indexed lookup shorter than `hival` asks, which Poppler refuses
- a `None` separation or a DeviceN space of `None` colorants only, which renderers paint differently
- an annotation without an appearance
- a blend mode other than Normal
- a transfer function (`TR`, `TR2`, or that of the paint that draws a tiling cell)
- a device colour that a Default colour space replaces with a space other than ICCBased, which MuPDF does not apply, or where the streams drawing it give different Default spaces, since Ghostscript and Poppler read them from other streams than the current resource dictionary 8.6.5.6 names
- a paint whose current transformation matrix is not finite, as products of finite `cm` operands can make it, or that is in the cell of a tiling pattern a paint under such a matrix draws, which `renderPage` does not draw; this reason replaces any other, and the paint keeps its colour where it is resolved

## Colorant names

In `color.space`, a Separation gives its name as `colorant` and a DeviceN gives its names as `colorants` in component order.
Each name is decoded as UTF-8 when its bytes are well-formed, retaining a leading U+FEFF, and gives `undefined` otherwise (ISO 32000-1:2008, 7.3.5 recommends interpreting colorant names as UTF-8).
`colorantBytes` gives a fresh copy of the original PDF name bytes for a Separation and an array of fresh copies in `colorants` order for a DeviceN.
Encoding defined text as UTF-8 reproduces the original name bytes.
Compare the corresponding `colorantBytes` byte for byte when the text is `undefined`.
Compare defined text with `===`, since `trim()` can remove a leading U+00A0 (`#C2#A0`) or U+FEFF (`#EF#BB#BF`) from a valid name.

## What a paint carries

Each paint also carries its operation, alpha, blend mode, soft mask, overprint, transform, the content streams it is in, its open marked content and the optional content groups it is under ([Optional content](#optional-content)).
A paint whose current transformation matrix is not finite has `transform: undefined`, with a `bad-operands` warning and `complete: false`, so no `transform` holds NaN or infinity; it still says `none` where it leaves no mark. The paints of a tiling pattern's cell that a paint under such a matrix draws are reported the same way, since the area the cell fills has no position, though the pattern matrix that places the cell is finite.
A paint whose alpha, the product of its alpha constants and those of its groups, is not finite has `alpha: undefined`, with a `bad-operands` warning and `complete: false`; what it marks is judged from that product as for any other paint.
What it shares with other paints is frozen, so the walk allocates one object a paint.

`overprint` says whether the paint overprints ([ISO 32000-1:2008, 8.6.7](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)): a stroke or text stroke gives the stroking flag `OP`, and a fill, image, image mask, shading or text fill the nonstroking flag `op`, as the graphics state parameter dictionaries that `gs` selects set them (8.4.5, Table 58). An `OP` entry with no `op` entry beside it sets both flags, and an `op` entry alone sets only the nonstroking one. `overprintMode` is the `OPM` in force, 0 or 1, whether or not the paint overprints. Both flags start false and the mode 0, `q` and `Q` save and restore them, and a form starts with those of the content that draws it. A shading pattern's own `ExtGState` puts its `OP`, `op` and `OPM` into effect while the pattern is painted (8.7.4.1, Table 76), so a paint in that pattern takes them, by the same rule, for the fill or stroke the pattern is the colour of, keeps its own where the pattern's `ExtGState` sets none, and leaves the graphics state as it was. An entry that is not a boolean, or an `OPM` other than 0 or 1, is ignored. An annotation without an appearance gives `overprint: false` and `overprintMode: 0`.

## Optional content

Optional content is read as `listColorants` reads it, apart from what it hides only in a reading renderers differ on, which is unknown.
`optionalContent: 'print'` also applies each group's own `PrintState`, as it does there.
`optionalContent: 'ignore'` reads every paint as visible.
An `OptionalContentSelection` turns on the groups it names and turns off every other, as it does there; it is copied when the walk starts, so a `visit` that changes its `on` array changes nothing.

Each marked-content sequence with the tag `OC` and a named property list gives in `optionalContentGroups` the groups whose states decide its visibility, as references in the order first named:

- a group gives itself
- a membership dictionary gives the groups of its visibility expression `VE` where that is valid, and otherwise those of its `OCGs` (ISO 32000-1:2008, 8.11.2.2, Table 99), whatever their states, its policy and its `Not` operators
- a group that `OCProperties` `OCGs` does not list, or whose intents the configuration does not use, has no effect and is left out (8.11.2.3)

Any other sequence gives an empty list, and so does an inline property list, which 8.11.3.2 does not make optional content.
Each paint gives in `optionalContentGroups` the groups of the sequences open at it and of the `OC` entries of the annotation, forms and image drawing it (8.11.3.3), outermost first and each once; an annotation without an appearance gives those of its own `OC` entry.
The [clip events](#clips) of `walkGeometry` give them in the same way, and the reads and merges below count for them as for paints.
With `optionalContent: 'ignore'` every list is empty, since that mode reads no optional content.
Compare the references by object number and generation, as `listOptionalContent` reports the groups.
Collecting the groups reads each `OCGs` and visibility expression array of a membership dictionary again, after the read that decides its visibility, and both reads count against the 1,000,000 array entries of `optional-content-entries`, as does each distinct pair of lists of groups merged for a paint nested in more than one optional content value, at the groups of both lists; past them the walk throws `ResourceLimitError` with that reason.

## Walking a form once for each state

`forms: 'once-per-state'` walks a form XObject's paints once for each distinct state that can change them and skips the form's later draws in an equal state, so a page that places one symbol thousands of times costs its distinct content rather than every placement.
`forms: 'every-draw'`, the default, walks every draw.

### What a skipped draw reports

A skipped draw reports nothing: no paints, no warnings, and so no transform, sources, marked content or optional content groups for that placement.
`paints` and `operations` count only what was walked.
`visit` is called only for the paints walked, so it is called fewer times than in `every-draw`, and a callback that acts on its nth call, or returns `'stop'` after a count, sees a different paint there.

Its `Do` operation counts against `maxOperations` and its bytes in the content that draws it against `maxContentBytes`.
Nothing of the form counts, neither its decode nor its content nor its glyphs.

A draw that is walked, in a state not walked before or for any reason below, counts against `maxOperations`, `maxContentBytes` and `maxGlyphs` as in `every-draw`.
It may read the form's content decoded earlier on the page rather than decoding it again, and then charges `maxProcessedBytes` what that decode charged for the stream's data and each filter's output.
Since a skipped draw decodes nothing, a walked draw can decode the form where the same draw in `every-draw` reads kept content, and with a parsed-object cache too small to keep the objects that the form's Filter and DecodeParms name, that decode parses and charges them again, as the processed-bytes list in the [core package README](../packages/core/README.md) describes, so the draw can charge more than it does in `every-draw`.

### What stays equal to `every-draw`

What stays equal to `every-draw` is:

- the set of paints compared without `sequence`, `transform`, `sources`, `markedContent` and `optionalContentGroups`
- the warning codes when both walks keep all warnings
- `complete`
- every judgement made from that set, such as whether the page paints only white

The order, the counts and the positions do not.

The one exception is a form drawn under a finite current transformation matrix whose own `cm` operators or `Matrix` make a paint's matrix not finite at some placements only. The state below leaves out the matrix, so a draw where they overflow, after one in an equal state where they do not, is skipped: it gives no `geometry-not-finite` paint and no `bad-operands` warning, and the walk can be `complete: true` where `every-draw` is not.

### The state

The state holds everything a form inherits that can change a paint it reports:

- the fill and stroke colour spaces and colours
- the font
- the text state
- the alpha constants
- the blend mode
- whether a soft mask and a transfer function are set
- the overprint flags and overprint mode
- the enclosing transparency groups
- whether optional content hides the draw
- how many marked-content sequences are open and whether optional content hides one of them, in any reading and in one renderers agree on
- the content streams the draw is in and those being drawn
- the resource dictionaries
- the document's revision, so a draw after an edit from the callback is walked again

It is compared by value, except for the following, which are compared by identity, as the resource dictionaries are, so that an object parsed again makes a new state rather than a wrong match:

- a pattern
- a colour of more than 32 components
- a colour space that is not a name of at most 64 bytes
- the content streams a draw is in when one is a Type 3 glyph whose font and name together pass 1,024 characters
- a colour or set of content streams whose description passes 1,024 characters or the bound below

A ColorSpace resource name of at most 64 bytes is compared by value. A longer one within the byte bound below is compared by its decoded bytes within the read of the stream that supplied it. The same name read again in another stream of the page's Contents array or in another walk of the same form is distinct.

The font is compared by the identity its cache gives it. Once the fonts the page selects count past 16 MiB ([Memory](rendering.md#memory)), a dropped font read again keeps its identity while the cache keeps its record and no edit was made since the font was last selected, nor, for a font written directly in a resource dictionary, in the call, and keeps it until its next selection after an edit of an object a load of it read, which reads it again. The cache forgets the oldest records to keep the count within 4 MiB, about 6,850 fonts whose keys have 20 characters. A font loaded again after an edit or after its record was forgotten gets a new identity, so the next draw in its state is walked. A font selected after an edit made during the call, by `Tf` or by a `gs` whose `Font` entry names it, is read again in both modes when the edit changed an object its load read, or, for a font written directly in a resource dictionary, the dictionary the selecting stream's resources give, so the paints of a form that selects it agree between them; one a graphics state still holds and draws with, without being selected again, is drawn as it was read until it is selected again, unless the cache dropped it and the 16 MiB counted of dropped fonts that graphics states keep let it go ([Memory](rendering.md#memory)): such a font is read again at the next use of a state that selected it, as the document holds it then, and the draws in such a state are walked again from then on, since an edit can have changed what it gives. A Type 3 font let go while one of its own glyph procedures runs is read again for the next glyph of the string, whose glyphs stay those the font gave when the string was shown, so after an edit of the font in that procedure the rest of the string is drawn by the procedures of the edited font. A font written as an indirect object is read as the document holds it at the selection. A font written directly in a resource dictionary is read as the resources of the stream that selects it hold it: the page's `Resources` as resolved at the start of the call, a form's as resolved at its `Do`, and a Type 3 glyph procedure's from the Type 3 font drawing it, so an edit of a form's `Resources` reaches the fonts they hold directly at the form's next `Do`. The cache can also read a font again after an edit of an object it did not read, which gives it a new identity, never a stale font: a font whose objects lie in more than 16 ranges of object numbers is read again, charged its count, at each selection after an edit inside a gap its ranges joined ([Memory](rendering.md#memory)).

The transformation matrix and the clip are left out because a paint reports them only as its position: a paint the clip hides is reported all the same, and a soft mask or a pattern positioned by the matrix paints the same colours wherever it lies. A draw under a matrix that is not finite is walked at every draw instead ([What is walked at every draw](#what-is-walked-at-every-draw)).

### What is walked at every draw

These forms are walked at every draw:

- a form without an indirect reference
- a form an edit set or added, whose data the caller may change in place
- a form whose walk reads another stream an edit set or added, such as a nested form, a pattern cell, a glyph procedure, an Indexed lookup or the tint transform that a selected Separation or DeviceN colour space names directly
- a form whose walk shows Type 3 text in a glyph that paints in the colour of the text or has no procedure, whose paint the walk pairs with the paints after it
- any form drawn under a current transformation matrix that is not finite, or in the cell of a tiling pattern that a paint under one draws, whose paints have no position

So are tiling pattern cells, Type 3 glyph procedures, soft-mask groups and annotation appearances, though a form drawn inside one can be skipped.

A stream an edit set or added that a form's walk reads only as a subfunction of a stitching tint transform, through the Separation or DeviceN base of an Indexed space, or through a Separation or DeviceN Default space does not make the form walked at every draw. So past the bound on kept tint transforms, where `every-draw` builds such a transform again, it can see a change made to that stream in place during the call that `once-per-state` does not, and the two modes can give different paints.

Type 3 text of a glyph without a procedure to run waits for the next paint or clipping path at its depth or shallower.
A draw whose first walk made one is walked again rather than skipped while the text waits, so that the text is reported, and `visit` called, where `every-draw` does so.

A walk of a form in which `visit` throws a `ParseError` or `UnsupportedFeatureError`, a font fails to load, which a `cmapProvider` that throws can cause, or a paint is made under a current transformation matrix that is not finite, is not kept, so the next draw in that state is walked again.

### Bounds

A page keeps up to 4,096 states, and up to 1,048,576 characters (UTF-16 code units) of their keys and of the descriptions of colours and content streams the keys share.
Past either bound a draw in a new state is walked as in `every-draw` and not kept, and the states already kept still skip their draws.
Beside them it keeps tables for up to 1,048,576 bytes of distinct long ColorSpace resource names across the content reads in progress.
When a stream ends, the walk records any long name it supplied as the last pending operand before dropping that stream's table.
Names still held in operands or graphics states keep their equality, and a long name takes a number only when the walk describes a colour for a form draw.
A long name whose bytes would pass the bound is compared by the identity of its byte array, so selecting it again in the same stream can make a new state.

### What the result counts

With `forms: 'once-per-state'` the walk's result carries `formReuse`, which `every-draw` leaves out.
It counts the draws of that one call:

- `skipped`, the draws skipped because the form was walked before in an equal state
- `pastBounds`, the draws walked in a state the page could not keep within the entry or character bounds, each draw in that state, the first among them

A walk whose `pastBounds` is above 0 met more states than a page keeps, and its repeated draws in the states past the bounds are walked as in `every-draw`.
The bounds are not the only reason a draw is walked rather than skipped, and the others count in neither field:

- a draw in a new state that the page keeps
- a draw of a form listed in [What is walked at every draw](#what-is-walked-at-every-draw)
- a draw in a state whose walk was not kept, because the document was edited during it or for a reason listed there
- a draw walked again while Type 3 text waits
- a draw whose state differs only in a value compared by identity, while the page has room for its state

## Walking geometry

`walkGeometry(document, pageIndex, visit, options)` walks the paints `walkPaints` walks with `forms: 'every-draw'`, in the same order, with the same counts, warnings and `complete`, but for what it gives without its geometry ([Points that are not finite](#points-that-are-not-finite), [Text clips that cannot be read](#text-clips-that-cannot-be-read)), and gives each paint twelve more fields:

- `path`, for a `fill` or a `stroke`: the path it paints, in the page's default user space
- `line`, for a `stroke` or a `text-stroke`: the line parameters it is stroked with
- `clip`: the innermost node of the clip in force, `undefined` where nothing clips the paint
- `image`, for an `image` or an `image-mask`: the image XObject it draws, `undefined` for an inline image
- `imageSubstitute`, for an `image`, inline or not: how the Default colour spaces around it replace its device space (see [Default colour spaces of images](#default-colour-spaces-of-images))
- `transparencyGroups`: the transparency groups it is drawn in, outermost first, empty outside any group
- `cells`: the tiling pattern cells it is drawn in, outermost first, each as the paint that draws the cell, empty outside any cell (see [Tiling patterns](#tiling-patterns))
- `fullTintAlternate`, for a paint in a Separation space other than an `image` or a `shading`: the alternate colour its tint transform gives at tint 1.0, whatever tint the paint is painted at
- `alphaConstant`: the paint's own alpha constant, without those of its transparency groups
- `ownBlendMode`: the paint's own blend mode, without those of its transparency groups
- `glyphs`, for a `text-fill` or a `text-stroke`: the glyphs it draws, each with its matrix to the page (see [Text glyphs](#text-glyphs))
- `shading`, for a `shading` and for a paint in the colour of a shading pattern: the shading it shows, by its reference or as a copy of its dictionary, the matrix from its space to the page, whether it is a pattern's, and how the Default colour spaces around the paint replace its device space, as `imageSubstitute` gives it

Every other paint has `path`, `line`, `image`, `imageSubstitute`, `glyphs` and `shading` set to `undefined`, and a paint in any other space has `fullTintAlternate: undefined`.

Between the paints, `visit` is also given an event for each clip node, whose `operation` is `clip`; [Clips](#clips) describes them. They are not paints, and `paints` does not count them.

A painting operator with no current path, such as `S` at the start of a stream or after `n`, still gives its paints, with `path: undefined`, no warning and `complete` unchanged.

### Paths

A path is given in a compact form, since a page can paint millions of points:

- `segments` holds one letter for each segment: `m` begins a subpath at one point, `l` draws a line to one point, `c` draws a cubic Bézier curve through two control points to an end point, and `h` closes the subpath ([ISO 32000-1:2008, 8.5.2.1, Table 59](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)).
- `v` and `y` are given as `c`, with the control point they leave out written out: the current point for `v`, the end point for `y`.
- `re` is given as `m l l l h`.
- `points` is a frozen array of coordinates, x then y: one point for `m` and `l`, three for `c` and none for `h`, each mapped by the current transformation matrix at the path's first segment.
- A subpath is closed exactly when it ends in `h`, as `h`, `re`, `s`, `b` and `b*` close it. A fill closes an open subpath without marking it closed.
- `rule` is `even-odd` for `f*`, `B*` and `b*`, and `nonzero` for every other operator, strokes included (8.5.3, Table 60).

The fill and the stroke of `B`, `B*`, `b` and `b*` are given one after the other, fill first, with the same `path` object, so `paint.path === previous.path` pairs them. The order holds whichever of them is in a tiling pattern's colour: that operation's area is given in its place as a clip node with the same `path` object, so a `pattern-fill` node comes before the stroke and a `pattern-stroke` node after the fill. Two operators that paint the same points give two objects.

The paths of a form, tiling cell, Type 3 glyph procedure, soft-mask group or annotation appearance are given at each draw, mapped through its matrix and the matrix that draws it. A tiling pattern's paint is not a paint, so the area it fills is given as a clip node (see [Tiling patterns](#tiling-patterns)); its cell's paths are given once for each paint that draws the pattern, at the cell's position in pattern space mapped to the page, not once for each tile.

A paint that optional content hides still has its path.

### Line style

`line` gives the line width, cap (`butt`, `round` or `projecting-square`), join (`miter`, `round` or `bevel`), miter limit, dash array and dash phase, as `w`, `J`, `j`, `M` and `d`, or a graphics state parameter dictionary's `LW`, `LC`, `LJ`, `ML` and `D`, last set them (8.4.3, Tables 52, 54 and 55).
The values are in user space, and the paint's `transform` maps the pen to the page.
An empty `dash` is a solid line (8.4.3.6).

### Images

`image` is a reference to the image XObject an image or image mask paint draws, so `document.imageRows(paint.image)` reads its samples ([Row read](editing.md#row-read)). An image drawn under two resource names, or twice, gives the same object number each time. An inline image (ISO 32000-1:2008, 8.9.7) is no object, so its paint has `image: undefined` and `inline: true`.

### Transparency groups

A transparency group XObject composites what it draws as a unit before compositing the result with what lies below it ([ISO 32000-1:2008, 11.6.6](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), so a paint's `alpha`, the product of its own alpha constant and those of its groups (and, in a tiling cell, the alpha constant of the paint that draws the cell), is not how two overlapping paints of one group composite. `transparencyGroups` gives the groups themselves, outermost first, one entry for each group XObject that draws the paint, Do or an annotation appearance:

- `reference`: the group's form XObject, `undefined` where it is not an indirect object
- `alpha` and `blendMode`: the nonstroking alpha constant and blend mode in force where the group is drawn, which composite the group (11.6.4.4), not multiplied by those of the groups around it
- `isolated` and `knockout`: the group's `I` and `K` entries (Table 147)
- `clip`: the innermost node of the clip in force where the group is drawn, the parent of the node of its BBox, which is given after the group begins, so node ids keep the order in which the walk gives them

Each draw of a group makes one frozen entry, shared by every paint of that draw, so `entry === other` tells the paints of one draw apart from those of another draw of the same form. The arrays are frozen and shared by the paints of the same draws, and an inner group's array holds the same entries as its outer group's.

A soft mask's group is drawn in a context of its own (11.6.5.2), so its paints, and those of the groups it draws, start with no group around them. A tiling pattern's cell carries the groups of the paint that draws it, and its paints' `alpha` also carries that paint's alpha constant, and their `blendMode` that paint's blend mode where it is not Normal and none of the groups the cell is drawn in has one other than Normal, even where a group the cell draws has one, since the cell is composited with them as an implicit non-isolated group (11.6.7) that `transparencyGroups` does not list. A Type 3 text paint carries the groups it is shown in, even when the walk gives it after the group ends.

### Default colour spaces of images

A `DefaultGray`, `DefaultRGB` or `DefaultCMYK` entry of the resources' `ColorSpace` dictionary replaces the device space it names for an image as for any other paint ([ISO 32000-1:2008, 8.6.5.6](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)): the space the samples are in, the base of their Indexed space, or the alternate of their Separation or DeviceN space where that is painted. The walk resolves no colour for an image, so `imageSubstitute` gives the replacement beside it, judged over the resource dictionaries of the page and of every stream drawing the image, a Type 3 font's among them, as the colour of a paint is.

- `{ family: 'ICCBased', components }` where every one of them gives that same space.
- `'unknown'` where they differ, one of them gives the space and another does not, the space is not ICCBased or cannot be read, or a `ColorSpace` dictionary repeats a key: a paint in that device space would be `unknown` with `default-color-space`.
- `undefined` where nothing replaces the device space, and for an image in no device space.

What cannot be read for it adds no warning and leaves `complete` as it is.

### Full-tint alternates and alpha constants

A paint's `color.alternate` is the colour a Separation space's tint transform gives at the tint the paint is painted at ([ISO 32000-1:2008, 8.6.6.4](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), and a transform need not be linear, so the colour at full tint cannot be recovered from it. `fullTintAlternate` is the colour the transform gives at tint 1.0, resolved as `alternate` is, with a Default space replacing the alternate space where one applies (8.6.5.6):

- It is given for a paint whose colour space is Separation, or Indexed over a Separation base (8.6.6.3), where the walk resolves the alternate colour at the painted tint.
- It is `undefined` for every other space, DeviceN among them, for the colorants `All` and `None`, which name no colorant an alternate stands in for, where the walk resolves no alternate colour at the painted tint or the transform cannot be evaluated at 1.0, for an `image` and a `shading`, whose colour the walk does not resolve, and for text in a Type 3 font, whose colour its glyph procedures give.
- It is evaluated beside the first alternate colour the walk resolves in the space under each resource chain, so that it reads no object the walk does not and gives the same warnings, and the paints in that space share one frozen object.

`alphaConstant` is the paint's own alpha constant (11.6.4.4), `CA` for a `stroke` or `text-stroke` and `ca` for every other operation, as `gs` last set it (8.4.5, Table 58), and 1 for an annotation without an appearance. It leaves out the alphas of `transparencyGroups`, so a paint in a group drawn at alpha 0 still gives its own constant where `alpha` is 0. A tiling cell's paint gives its own constant too, and its `alpha` also carries the alpha constant of the paint that draws the cell, which its `cells` give and no entry of `transparencyGroups` does.

`ownBlendMode` is the paint's own blend mode (11.3.5), as `gs` last set it, and `Normal` for an annotation without an appearance. `blendMode` gives that of the groups instead where it is not Normal, so a paint in Screen in a group drawn in Multiply has `ownBlendMode: 'Screen'` and `blendMode: 'Multiply'`.

### Text glyphs

A `text-fill` or `text-stroke` paint's `glyphs` holds one frozen entry for each glyph the string draws, in the order it shows them:

- `matrix` maps the glyph's glyph space, 1,000 units to the text space unit, to the page: the scaling by 1/1000 followed by the text rendering matrix Trm, `[Tfs × Th, 0, 0, Tfs, 0, Trise] × Tm × CTM` ([ISO 32000-1:2008, 9.2.4 and 9.4.4](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), the product a renderer draws the glyph's outline with. In vertical writing it first moves the glyph's origin 0 to the text position, its origin 1, by the negative of the position vector the font gives (9.7.4.3).
- `font` is the key `listFonts` gives the font.
- `code` is the character code as a big-endian number, `cid` the CID a Type 0 font's CMap selects (9.7.6), and `gid` the glyph index a CIDFontType2 font's CIDToGIDMap gives that CID (9.7.4.2). They name the glyph as the font dictionary does, without reading the font program, so `cid` is `undefined` for a simple font and `gid` for every font but a CIDFontType2 one.
- `positionKnown` is `false` after a glyph whose width the font does not give or a string the font could not split, until a text-positioning operator such as `Td` sets the position again; `matrix` then places the glyph where the position was last known.
- `outline` is the glyph's outline under the option `glyphOutlines: 'read'` (see [Glyph outlines](#glyph-outlines)), and `undefined` under `'none'`, the default.

A string the font could not split draws no glyph, so its paint has an empty `glyphs`. The fill and the stroke of text in render mode 2 or 6 are given one after the other, fill first, with the same frozen array, so `paint.glyphs === previous.glyphs` pairs them; each show makes its own. Text in a Type 3 font has `glyphs: undefined`, since its glyph procedures give its paints (9.6.5).

### Glyph outlines

With `glyphOutlines: 'read'`, the walk reads each glyph's outline from its font's program as `renderPage` reads it to draw the glyph, for the glyphs of text paints and of `glyphs` clip nodes, and gives it as `outline`:

- `{ kind: 'outline', path, glyph, program }`: `path` is the outline in glyph space, 1,000 units to the text space unit (9.2.4), which the glyph's `matrix` maps to the page, filled with the nonzero winding number rule (9.2.3). It has the `segments` and `points` that `OpenTypeFont.glyphOutline` gives, so TrueType outlines keep their quadratic curves as `q`, and a glyph with no contour, such as a space, has empty `segments` and `points`. `glyph` is the glyph's index in the program, and `program` is `embedded` for the program the font embeds or `provided` for the one `fontProvider` gave.
- `{ kind: 'unavailable', reason }`, where `renderPage` draws a box in place of the glyph: `not-embedded`, `type1`, `cff2`, `unsupported-program` or `damaged` for a font whose own program cannot be drawn and for which `fontProvider` gave no program that can, `unsupported-program` and `damaged` also for a code of a simple TrueType font that selects no glyph where `renderPage` cannot read what would select it ([What is approximated](rendering.md#what-is-approximated)), `damaged` also for a glyph whose charstring is refused or whose outline has a point no double holds once its FontMatrix or a seac accent offset places it, `cid-unknown` for a code of a text paint whose CID depends on a predefined CMap that was not supplied, which leaves a text clip without glyphs ([Text clips that cannot be read](#text-clips-that-cannot-be-read)), `not-kept` for a program that does not fit `maxFontBytes`, and `outline-limit` for an outline past 65,536 points, 16,384 contours or the limits on a TrueType composite's components and depth.

An unavailable outline adds no warning and leaves `complete` as it is, since the paints are those of `walkPaints`; the reason is on the glyph.

`fontProvider` and `maxFontBytes` take the meanings `renderPage` gives them ([What is approximated](rendering.md#what-is-approximated), [Limits](rendering.md#limits)). The provider is asked once per font key and request, and what it throws ends the walk and propagates unchanged, the one exception to the rule that damaged content never throws. The default `maxFontBytes` is 25,165,824 (24 MiB).

Values are frozen. The outline cache holds 4 MiB counted of outlines, each with its public copy, under the font and the glyph's index, so the glyphs that one font gives the same glyph share one `outline` and one `path` (`===`) while the cache keeps it. An outline read again after the cache dropped it, or read in another font that embeds the same program, is another object. An outline that does not fit the cache with its copy, one of more than about 51,000 points, is never kept: each use reads it again, charged again, and gives another object, where `renderPage`, which keeps no copy, can keep every outline of up to 65,536 points. The cache also keeps the entries of 1,024 fonts.

Each use of an outline, each glyph given it, counts its points against `maxPathPoints` and is charged 16 processed bytes a point, as `renderPage` charges each glyph it draws; reading the outline is charged as `renderPage` charges it. The fill and the stroke of text in render mode 2 or 6 share their glyphs, so they count and are charged once.

### Reading glyph outlines without a page

`createGlyphOutlineReader(document, options)` returns a reader, `(font, codes) => ReadonlyMap<number, FontGlyphOutline>`, that gives the outlines of the glyphs that character codes select in a font of the document, without a page that shows them. Each code gets the value a glyph of that code gets from `walkGeometry` under `glyphOutlines: 'read'`, read by the same code, so the two agree.

The font is a reference to a font dictionary, read as `Tf` reads one, or a font dictionary written directly, such as one that `LoadedDocument.read` gives for a Font entry of a resource dictionary. The reader copies a direct dictionary and keys it by its canonical written form, so equal dictionaries share what the reader keeps, whichever object holds them. It keeps the keys of 1,024 such forms and 4 MiB of their bytes, dropping the least recently used first, and a form seen again after it was dropped takes a new key. Any other value throws `InvalidArgumentError`.

The codes are read once, before the call starts. Each must be a safe integer from 0 to 4,294,967,295, and a call takes at most 65,536 codes, since a font addresses at most 65,536 glyphs (ISO 32000-1:2008, Annex C, Table C.1); anything else throws `InvalidArgumentError` with reason `glyph-code`. The map holds each distinct code once, in the order the codes first came.

- A simple font reads a code as one byte (9.6.1), so a code past 255 gives `not-a-code`.
- A Type 0 font reads a code as the shortest big-endian string of one to four bytes that its CMap reads as one valid code of that length (9.7.6.2). Failing that, it takes the shortest string that the CMap reads as one invalid code consumed whole (9.7.6.3), whose CID is the CMap's notdef mapping or 0, and failing both the code gives `not-a-code`. Where one number is valid at two lengths, such as `<41>` and `<0041>`, the shorter is read, since a glyph's `code` in a walk is a number without its length.
- A code past the last glyph of the program gives the outline of glyph 0, as the walk gives it.

Beside the values described in [Glyph outlines](#glyph-outlines), the reader gives three reasons of its own, for codes the walk would give no glyph:

- `type3` for every code of a Type 3 font, whose glyphs are content streams with no outline (9.6.5), without reading any outline.
- `not-a-code` for a code that the font reads as no single code, as above.
- `font-unreadable` for every code of a font whose strings cannot be split, such as a value that is not a font dictionary or a Type 0 font whose Encoding is a predefined CMap that was not supplied, where the walk shows the text no glyph and warns `font-unreadable`, or `cmap-unavailable` for the CMap.

The options are those of `walkGeometry` with the same names, meanings and defaults: `fontProvider`, `maxFontBytes`, `cmapProvider`, `maxProcessedBytes`, `maxPathPoints` and `maxHeldBytes`. Each call is an operation on the document, so a budget entry, the document's own limits and `maxProcessedBytes` count it, and the document's `shouldStop` is asked at its start, at every charge and before each code. Each outline counts its points against `maxPathPoints` and is charged 16 processed bytes a point, once for each distinct code. The font's model is loaded at each call without its ToUnicode CMap or the registry-ordering-UCS2 map of its collection, which no outline needs. A call of the reader from inside one of its own calls, such as from its `fontProvider`, throws `InvalidArgumentError` with reason `glyph-outline-reentry`.

What the reader keeps between calls, until it is dropped:

- The font programs the fonts embed, up to `maxFontBytes`, so that a program is decoded once for repeated calls.
- The outline cache, 4 MiB counted of outlines with their public copies, and the entries of 1,024 fonts.
- For each of 1,024 fonts, the objects that its model and outlines read.
- The keys of the direct dictionaries above.

What it keeps for a font is dropped when an edit made since the font's last call changed an object that the font read, which costs a processed byte for each entry of the document's edit log that the check reads; an edit anywhere else leaves it in place. A program that `fontProvider` gave, its answers, and the entry and outlines of a font it was asked for are released at the end of every call, so each call asks the provider once per font key and request, as a walk does, and what the provider throws propagates unchanged.

Under a `maxHeldBytes`, or the document's own cap, each call counts what the document holds, the font model it loads, the outline cache at 1.1 times what it counts, the programs as they count, and the outline copies its result holds until it returns, once for each copy the outline cache keeps and for every other copy, as a walk counts the copies of a text paint. What the reader kept from earlier calls gives way: it is dropped at the call's start when it does not fit, and the call's other holders make it drop what they need room for as the call runs.

### Clips

The clip in force is the intersection of a chain of clipping paths ([ISO 32000-1:2008, 8.5.4](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)). A paint's `clip` is the innermost node of that chain, and each node's `parent` is the node it intersects, the outermost having none, so the chain is read through `parent` with no array for each paint.
Nodes are frozen and shared: every paint under the same clip carries the same object, and `q` and `Q` restore the node as they restore the rest of the graphics state (8.4.4). Each node's `id` numbers it from 0 in the order the walk gives the nodes. A form drawn twice gives two nodes for its BBox.

A node's `kind` says what made it:

- `path`: a path that `W` or `W*` made, with `path` its points under the rule of `W` or `W*`
- `bbox`: the BBox of a form (8.10.1), tiling pattern cell (8.7.3.1, Table 75), soft-mask group (11.6.5.2) or annotation appearance (12.5.5), under the matrix that maps it to the page, as `path`
- `glyphs`: the glyphs a text object showed in render modes 4 to 7, at its `ET` (9.3.6), with `glyphs`
- `pattern-fill` and `pattern-stroke`: the area a path painted in a tiling pattern's colour fills or strokes, with `path`, and `line` for a stroke

Each glyph of a `glyphs` node gives the fields a text paint's glyph gives (see [Text glyphs](#text-glyphs)). Under `glyphOutlines: 'none'`, the default, the glyphs' outlines are not read, so a caller treats the area of a text clip as unknown; under `'read'`, where the node has `glyphs` and every glyph an outline and a known position, the clip is the area the glyphs' outlines enclose, filled as one nonzero path. Text in a Type 3 font is drawn in every render mode but 3 and adds no clip, since only mode 3 has any effect on it (9.3.6), so in mode 7 it gives the paints of its glyph procedures and no node.

Each node is given to `visit` once, as an event `{ operation: 'clip', clip, sources, markedContent, optionalContentGroups, transform, hidden }`, where it is made:

- a path `W` or `W*` made, after the paints of the operator that ends the path, since the clip is set after painting (8.5.4), and with no paint for `n`
- a BBox, as the first event of the stream it clips
- a text clip, at `ET`
- the area of a tiling pattern, before the paints of its cell

`sources`, `markedContent`, `optionalContentGroups` and `transform` are those a paint there would carry, so the event of a BBox gives the groups of the form's `OC` entry and the matrix with the form's `Matrix`, and that of a tiling pattern's area gives those of the paint. `hidden` says whether optional content hides the content around the clip; the clip applies either way (8.11.3.1), so a clip set inside one layer bounds the paints of the next.

### Text clips that cannot be read

A string shown in render modes 4 to 7 in a font other than a Type 3 font adds its outlines to the clip (9.3.6), also where its glyphs are not known:

- no font is set, or the font cannot be read
- the font's Encoding CMap cannot be read, or is a predefined one that no `cmapProvider` gives
- the Encoding CMap uses a CMap that is not available, whose codespace ranges could split the string into other codes (9.7.6.2)

The clip node of a text object that shows such a string is given with `glyphs: undefined`, also where its other strings can be read, since the glyphs of those alone would be a smaller clip than the page's, with a `font-unreadable` warning and `complete: false`.
Under `glyphOutlines: 'read'` such a node gives no outlines either: the walk reads and charges none for it and does not ask `fontProvider` for it, while a text paint of the same string gives what it can read.
It differs from a node whose glyphs are known and whose outlines are `unavailable`, which leaves the walk complete.
A text object that shows no string, or only empty ones, in those modes adds no clip.
`walkPaints` reports no clips, so its `complete` does not change for such a string, and `renderPage` draws what follows under as much of the clip as it can read ([Rendering pages](rendering.md#what-is-drawn)).

### Tiling patterns

A tiling pattern paints by repeating its cell over the area a path encloses or its stroke covers (8.7.3.1). The paint is not a paint of its own; its area is given as a `pattern-fill` or `pattern-stroke` node whose parent is the clip in force at the paint, before the cell's paints, so a cell that paints nothing still gives its area.
The node of the cell's BBox takes the area as its parent, so the cell's paints carry the BBox, the area and the clip in force on the page. A paint without a path, such as text, gives no area node, and its cell's BBox takes the clip in force at the paint as its parent.
A cell's paints and clips are given once for each paint that draws the pattern, at the cell's position in pattern space mapped to the page, not once for each tile; a renderer draws the cell once and repeats it.

A paint's `cells` hold one frozen entry for each draw of a cell around it, outermost first, shared by every paint of that draw, which describes the paint that draws the cell:

- `alphaConstant`: its alpha constant, `CA` for a stroke and `ca` for any other, which composites what the cell paints (11.6.7)
- `overprint`: whether it overprints, where the cell's own paints start from the state of the pattern's parent content stream (8.7.3.1)
- `fill`: the `sequence` of the fill that its operator paints before it, where it is the stroke of `B`, `B*`, `b` or `b*` or of text in render mode 2 or 6 and that fill is a paint, and `undefined` for any other

One operator's fill and stroke composite as one object (11.7.4.4), and `fill` pairs a stroke in a tiling pattern's colour with its fill as a shared `path` or `glyphs` pairs any other, for text too. The paints of a soft mask's group start with no cell around them, as they start with no transparency group.

A soft-mask group is drawn in a context of its own (11.6.5.2), so the chain of its paints starts at its BBox node, which has no parent, wherever its `gs` sets it.

### Points that are not finite

Products of finite `cm` operands can take the current transformation matrix, or a point it maps, past the finite numbers.
A path with such a point is given as `path: undefined`, with a `bad-operands` warning and `complete: false`, so no NaN or infinity reaches `visit`.
Where the paint's `transform` is `undefined` too, the warning `walkPaints` gives for it stands for both.
The event of a clip node has `transform: undefined` where the matrix in force is not finite, as a paint there does, with the same warning unless the node is given without its path or glyphs, whose warning stands for both.
A text paint whose glyph's matrix is not finite under a finite `transform` is given with `glyphs: undefined` and the same warning, and a clip node with `path: undefined`, or `glyphs: undefined` where a glyph's matrix is not finite.

### What the walk adds

`walkGeometry` reads what a renderer reads to draw paths and strokes, under the bounds `renderPage` gives its content interpretation at its default `keptStateScaleBytes` ([Limits](rendering.md#limits)), so it can refuse a page that `walkPaints` reads:

- the dash arrays `d` sets count against the 65,536 colour values of `graphics-state-operands`
- the clipping paths a page keeps at once count against 8,192, past which it throws `clip-paths`
- the paths, text clip glyphs and fonts of those glyphs that the clipping paths kept hold count against 4,718,592 bytes (4.5 MiB) at once, a path at one byte a verb and 16 a point, past which it throws `clip-paths`
- the glyphs that text in render modes 4 to 7 adds to clips count against 262,144 over the page, those a `Q` has since dropped included, past which it throws `clip-glyphs`
- the optional content groups of a clip event count against the 1,000,000 array entries of `optional-content-entries`, as those of a paint do ([Optional content](#optional-content)), also where no paint is under them

These are not options. A clipping path of more than 65,536 segments, which `renderPage` keeps as its verbs alone, keeps its points here and counts them, so a page `renderPage` renders can end here with `clip-paths`.

`maxPathPoints` bounds the points of the paths the walk reports over the page, those of paints and of clip nodes, 16,777,216 by default. A path in a form or another stream is counted each time it is drawn, a clip node once, when its event is given, and a path that paints and clip nodes share once, so a form of 5 points drawn 1,000 times counts 9,000 with the 4 points of its BBox at each draw. Under `glyphOutlines: 'read'`, the points of a glyph's outline count too, each time a glyph is given it ([Glyph outlines](#glyph-outlines)). Past it, the walk throws `ResourceLimitError` with reason `max-path-points` before it maps the path. One path holds at most 1,048,576 points whatever `maxPathPoints` is, past which the walk throws `path-points`, as `renderPage` does.

The walk charges the processed bytes `walkPaints` charges, what the content interpreter charges for what it records for drawing, among them 16 bytes for each point of a path or clipping path, 544 for each clipping path and 48 for each glyph of a text clip, and the evaluation of each Separation space's tint transform at tint 1.0 for `fullTintAlternate`, beside the first alternate colour resolved in each colour space object under each resource chain, as [Tint transform charges](#tint-transform-charges) gives it. It also charges what reading the Default colour spaces around an image charges, once for each device space and resource chain while no edit changes them. Where no paint is under the optional content of a clip event, it also charges what reading the groups' objects again charges. It charges nothing for the glyphs of text paints, whose matrices it computes from what the interpreter already holds, beyond the outlines `glyphOutlines: 'read'` reads ([Glyph outlines](#glyph-outlines)).

Of each clipping path a page keeps until `Q` or the end of its stream, it holds the verbs, one byte each, and the points, 16 bytes each, and its node's copy in page space. Under a `maxHeldBytes`, the bound counts the copy beside the rest, at 640 bytes a node and 88 a point, a glyph of a text clip four points, until `Q` or the end of the stream drops the node: measured on Node 26, a node held 481 to 599 bytes beside its points, a point 49 bytes, since V8 keeps each coordinate of a frozen array that is not an integer as a number of its own, and a glyph 274 bytes with its frozen matrix and the fields that name it. The area node of a tiling pattern's paint, a page-space copy of the paint's path, is counted at the same figures from the paint until the next paint or clip node after its cells, the end of the cell or soft-mask group the paint is drawn in, or the end of the walk. The `glyphs` of a text paint are counted at four points a glyph, 352 bytes, before they are made, until the next paint event: measured as above at a text paint of 1,000 to 100,000 glyphs, a glyph held 274 bytes.

Under `glyphOutlines: 'read'`, the bound counts the outline cache at 1.1 times what it counts and the font programs as they count, as `renderPage` counts them, and each public copy of an outline at 320 bytes and 64 a point: measured as above, with the object a glyph's `outline` wraps it in, a copy held 269 bytes at one point and 54.9 to 56.3 a point from 4,096 points. The cache counts the copies it keeps. A text paint's glyphs count each copy they hold once more, from the paint until the next paint event, and a text clip's glyphs count each copy they hold once from the first node that holds it until the walk ends, since the walk is not told when `Q` drops a node.

It takes no `forms` option, since a form draw that `once-per-state` skips would lose its geometry: the state it compares leaves out the transformation matrix and the clip. A `forms` option throws `InvalidArgumentError`.

## Limits and costs

The walk takes `maxOperations`, `maxContentBytes`, `maxGlyphs`, `maxProcessedBytes`, `maxHeldBytes` and `cmapProvider` as `extractText` does; [what `maxHeldBytes` bounds](rendering.md#what-maxheldbytes-bounds) lists what a walk counts.
Each page can keep up to 4 MiB (4,194,304 bytes) of decoded form, soft-mask group and annotation appearance content for reuse and independently track up to 65,536 streams, including streams drawn only once.
A tracked stream keeps its place for the page interpretation unless an edit to the document's objects drops the records.
A stream first decoded past the count, or whose content would take the total past 4 MiB, is decoded and charged again at each draw that is walked.
A new decode can also parse and charge the objects named by `Filter` and `DecodeParms` again if the document's cache has dropped them.
The walk also keeps what `gs` read of up to 4,096 indirect ExtGStates per page, so a later `gs` of a kept ExtGState neither parses nor charges it again until an edit of the document's objects drops them ([Rendering pages](rendering.md#memory)).

### Tint transform charges

Each evaluation of a tint transform counts against the processed bytes of the call before it runs, as much as the work it can do, except for the samples of a function of more than eight inputs, which count as it reads them: 192 bytes, plus the following for its function.

| Function                                 | Adds                                                                                                                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a sampled function of m inputs, up to 8  | 64 and 3 × 2^m × (BitsPerSample + m) for each output                                                                                                                       |
| a sampled function of more than 8 inputs | 64 for each output and 3 for each input, and as it runs 3 × 2^k × (BitsPerSample + k) for each output, k being the inputs that lie between two samples                     |
| an exponential function                  | 96 for each output                                                                                                                                                         |
| a stitching function                     | 16, five for each of its subfunctions and 16 for each output of its `Range`, plus the charge of the costliest of its subfunctions                                          |
| a calculator function                    | three for each byte of its program, 16 for each of its inputs and outputs, 256 for each `roll`, 24 for each `and`, `or` and `xor` and 8 for each arithmetic operator in it |

Further charges:

| Work                              | Charge                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| each function evaluated on bounds | one byte                                                                                                                                                                 |
| an evaluation that fails          | 512 more                                                                                                                                                                 |
| building a transform              | one for each function and each entry of a `Functions` array it reads, and 128 for each item of an indirect array each time it reads the array again for another function |

A transform of many inputs therefore counts much more for each distinct set of tints than its length: a DeviceN space of eight colorants with a sampled transform of 2^8 samples counts about 50,000 bytes for each, so a page that paints 5,000 distinct tints in it counts about 250 MB, where a caller with a small `maxProcessedBytes` may see `max-processed-bytes`.

### Kept evaluations

A walk evaluates each tint transform once for each set of tints and keeps up to 4,096 of these evaluations, holding up to 65,536 numbers in all, so a colour that operators set again counts only its lookup: one byte for each tint, and four more for each when the tints differ from the last ones looked up in that transform.
An evaluation past those limits is not kept and counts each time.

A tint transform that is indirect is known by its object number, so spaces that name the same function share its build, its evaluations and their charge; a direct tint transform in an indirect colour space is known by the space's object number. Either way a space parsed again because `parsedObjectCacheBytes` did not keep it finds what was kept.
An edit of the document from the `visit` callback drops everything kept.

### Kept transforms

A walk keeps each tint transform it builds, with its evaluations, so that a space drawn again neither reads nor decodes its function again.
The transforms kept are counted as holding at most four times the document's `maxDecodedBytes` in all, 64 MiB at the default limits, whatever `parsedObjectCacheBytes` is, and the one used last, which counts inside the bound, is kept even when it alone counts more than the bound.
Each counts 4,096 bytes, 3,072 for each function object it reads, and for each value of the objects it reads, the entries of their arrays and dictionaries included, whether its functions use them or not, 352 bytes for a dictionary or a stream's dictionary, 256 for a string and 160 for any other value, 64 for each key, one for each byte of their strings, names and keys, the decoded data of each stream it reads, and 23 more for each byte of a calculator program, which it holds read into words twice.
These figures are measured against the memory a transform holds: for every function type and shape measured, from sampled tables and arrays of 10,000 entries to tens of thousands of empty strings and dictionaries and a dictionary of 40,000 keys, a transform holds at most about as much as it counts, except that arrays nested hundreds of levels deep hold up to about 1.3 times their count, so the kept transforms can hold up to about 1.3 times the bound.
A stream without filters counts its data although that data is a view of the file, so dropping its transform frees nothing of it.
A transform that cannot be built holds nothing and stays kept.
No transform counts less than 8,531 bytes, the count of a type 2 function with only FunctionType, Domain and N, so with a `maxDecodedBytes` below 4,266 bytes the bound, which the transform used last counts inside, has no room for a second transform: only the transform used last is kept, and spaces drawn in turn build their transforms again at every draw.

When a build takes the count past the bound, the transforms used least recently are dropped, with their evaluations, until the count is within the bound again or only the transform just built is left; the evaluations dropped leave room for other transforms to keep theirs.
A transform is built again only when a space that uses it is drawn after it was dropped, and the colours it gives are the same.
A build again charges what any build charges: the decode of each stream it reads, which for a sampled table is at least its decoded size, the parse of each object it reads that `parsedObjectCacheBytes` did not keep, one byte for each function and `Functions` entry, 128 for each item of an indirect array read again, and each evaluation it makes again.
Since an object the cache kept is not parsed or charged again, a build again also charges one byte for each value of the objects it reads, which its functions read again; the first build of a transform does not, and each object is walked to count what it holds only the first time a transform reads it.
A page whose tables all fit within the bound builds each transform once.
A page that draws in turn from more table bytes than the bound builds a transform again at nearly every draw, and can reach `max-processed-bytes` at the default limits.
For example, four spaces whose tables each decode to the 16 MiB that `maxDecodedBytes` allows by default count more than 64 MiB together, since each transform also counts its dictionaries and functions, so drawn in turn each draw from the fifth on decodes and charges at least 16 MiB again, and the default `maxProcessedBytes` of 1 GiB runs out after 64 such builds, at about the 64th draw.

### Kept chains of resources

A form, tiling pattern cell, Type 3 glyph procedure, annotation appearance or soft-mask group extends its parent stream's chain of resource dictionaries.
The memo keys an extension weakly by the parent chain and the Resources dictionary it adds. A stream drawn again with both keys still held can share its chain, and the walk uses the chain to key colour resolutions.

With `forms: 'every-draw'`, the walk empties its memo before building a 4,097th chain and begins counting from zero again. A paint whose chain was dropped can resolve its colour again and incur the usual charges, including the charge for looking up a tint transform's cached result.

With `forms: 'once-per-state'`, the chain also keys the state of a form, so the walk preserves chain identity as long as the keys are reachable. It charges 512 processed bytes plus 16 per dictionary before building each chain past the first 4,096, even if earlier chains have been collected. A small `parsedObjectCacheBytes` can drop the Resources dictionary between draws. At 0, a stream that is parsed anew on each draw can build a chain and incur this charge on every draw past 4,096 builds, even if its earlier chains are already collectible.

The processed-bytes meter is the only retention bound on chains built past 4,096 in a once-per-state walk. On pages measured in Node 26, chains and their walk records held about 0.74 to 0.95 bytes for each byte charged in the higher-retention cases. At ratios of 0.86 to 0.95, spending the full meter on chains corresponds to about 0.86 to 0.95 GiB at a 1 GiB meter or 55 to 61 MiB at 64 MiB, plus the first 4,096 chains. The default meter is the greater of 1 GiB and 64 times the source length, so the same ratios correspond to about 5.5 to 6.1 GB for a 100 MB source.

## What the example reads as white

[The README example](../README.md#paints) accepts a page only when the walk reads every paint, those of printable annotations included, as leaving no mark or depositing white, and reads the whole page as regular content.

### What counts as white

White is what each colour space calls no ink: 1 in DeviceGray and in each DeviceRGB component, 0 in each DeviceCMYK component.

A Separation or DeviceN colour is white only at tint 0 in every colorant and when its alternate colour is white too, since a device with the colorant puts no ink on its plate and a composite render paints the alternate.
A spot named `White` at tint 1 is ink.

The example treats CalGray, CalRGB, Lab and ICCBased colours, also where a Default colour space puts them in place of a device space, as ink, since whether they are white depends on the profile and the output.
It reads an `unknown` paint as ink, and a page whose walk is not `complete` as not only white.

### What the example does not consider

The example does not consider geometry: a paint outside the page's boxes, wholly clipped away or covered by a later paint still counts.

Overprint is not considered either: it can only leave a colour that was painted before unchanged ([ISO 32000-1:2008, 8.6.7](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)).

### What the example rests on

The example is backed by recorded comparisons with Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03, whose readings of 88 pages and of 117 numbers of type 4 programs the oracle tests record, and by the walk taking colours only from the regular class of content and functions below.
It is not a proof: a caller who needs certainty for arbitrary files should render the page.

The limit of 32 characters for a number, and the 16 characters of a type 4 number that Ghostscript reads, are fitted to the readings recorded, not taken from the renderers' sources.

### Pages a renderer inks that the example can still accept

The example can still accept a page a renderer inks where the file's cross-reference data would make that renderer rebuild it while this reads it as written:

- one of these, each followed by a later copy of an object, which the rebuilding renderer reads in place of the one the cross-reference data names:
  - a `startxref` offset that is off or written with a sign or after a comment
  - a cross-reference entry written with a sign
  - a trailer `Size` that is absent, too small or hundreds of characters long
  - bytes before the header or after `%%EOF`
- a hybrid file whose classic table frees an object that its `XRefStm` stream gives, which Ghostscript reads

The walk can also be complete for inline image data that the renderers end in different places:

- DCT data with a marker segment that holds `EI` between its last scan and its EOI marker, which MuPDF and Poppler end at that `EI`
- CCITTFax data with bytes between its coded rows and its EOFB or RTC marker, which Ghostscript decodes as further codes
- CCITTFax data in ASCII85 text that holds `EI` after the coded rows the image needs, which MuPDF and Poppler end at that `EI`
- group 4 CCITTFax data whose EOFB marker is cut short, which Poppler reads past its `EI`
- the data of an image that optional content hides, which Ghostscript reads as content up to an `EI` token

The trailer and the dictionary of a cross-reference stream are not read again for how they are written, and an object that was set no longer tells that the source repeated a key in it.

### The regular class of content

The walk is incomplete, with a `renderers-differ` warning, for content outside the regular class.

If a filter exceeds the document's `maxDecodedBytes` while the walk checks where inline image data ends, the walk reports `inline-image-decode-limit` with the byte limit and is incomplete.
If inline image data contains an `EI` pair and the final filter exceeds the image's sample count at or below that byte limit, the walk reports `renderers-differ`.

It reads again, once for each object of a document and counted against the processed bytes of the call, the source of every indirect object it read, with the object that holds its stream's `Length`, read once however many streams name it, and, for a member of an object stream, the stream's own object and header.
An object that was set is judged by what the source wrote for its number, since a save copies the values a change left alone as they are written.
A first walk of a document is charged about one and three quarter times what it was charged without this, and later walks nothing more for it.
The other inspections do none of this.

### Content outside the regular class

Content and objects are outside the class for the following.

#### Operators, numbers, names and strings

- an operator that Annex A of ISO 32000-1:2008 does not define, also between `BX` and `EX`, such as a glued `fQ`, which Ghostscript splits
- a number of more than 32 characters, in content or in an object the walk reads, since Ghostscript and MuPDF read a number into 256 characters, cut a longer one, and Ghostscript fails to read the object it is in. A plus sign and zeros before a digit, which 7.3.3 allows, all three read alike.
- a name, in content or in such an object, with:
  - a null byte, where Ghostscript and Poppler end it
  - a number sign that two hexadecimal digits do not follow, where Poppler reads a delimiter as a digit
  - more than 127 bytes, of which MuPDF keeps 127
- a literal string with a carriage return in an object the walk reads, where an Indexed lookup is a string: 7.3.4.2 reads the carriage return as a line feed, alone or with one, and the renderers each otherwise, which moves the entries of the lookup

#### Objects

- an object the walk reads that the cross-reference data has no entry for, which Ghostscript looks for in the body of the file where this reads null
- an integer object without `endobj`, which MuPDF reads on into the next object as the start of a reference
- a stream the walk reads that does not end where its `Length` says, since Ghostscript and Poppler read to the `Length`, or whose indirect `Length` is itself a stream. A `Length` held in an object stream is read as any other, as Ghostscript's own files write it, and only the `Length` of an object stream must be direct or an object of the file (7.5.7).
- a member of an object stream whose header repeats an object number, lists offsets that do not increase, or does not hold one pair a member, which Poppler refuses and MuPDF reads by the first number
- an object that cannot be read again

#### Pages

- a page object without a `Type` of `Page`, in which Ghostscript finds no page
- a page or a page tree node above it whose `Parent` is not the node that holds it, since MuPDF inherits along `Parent`, or whose `Resources` entry is null or not a dictionary, which Ghostscript and MuPDF read as resources of its own
- a file whose cross-reference data had to be reconstructed, as that of a file whose trailer names no catalog, which no renderer draws

#### Inline image data

An inline image whose data renderers end elsewhere than the walk does is outside the class, since 8.9.7 does not say how the end is found.

All three read unfiltered data by the length its parameters give, so data of another length is outside it.

Ghostscript runs as operators what follows a filter's end of data before `EI`, and MuPDF and Poppler skip it and stop decoding once they have the samples the image needs, so these are outside it:

- filtered data that does not decode through ASCIIHex, ASCII85, RunLength, Flate and LZW to each filter's end-of-data marker with only white space after it, where a filter inside an outermost ASCIIHex or ASCII85 layer may instead end with that layer
- filtered data that holds an `E` followed by `I` and decodes to more samples than the image needs
- DCT data that does not end at its EOI marker
- CCITTFax data with an `EI` in it outside the text of an ASCII layer, without `EndOfBlock`, or with anything but white space after its EOFB or RTC marker, or with no RTC where it is not group 4

So are parameters the renderers read differently:

- a width or height that is not a whole number
- a `BitsPerComponent` that is absent, not an integer, or from 0 to 30 and not 1, 2, 4, 8 or 16
- an image mask of other than 1 bit
- an `ImageMask` that is not a boolean
- no `ColorSpace`
- a Pattern space
- a filter none of them implements

For parameters all three refuse, which end the data at the first `EI`, an `EI` inside the data, which this does not end at one no white space precedes, is outside the class.

Finding where the data ends is charged its length and what decoding it costs.

#### Operands

- an operator with operands past those it takes, of another type, or outside the values its clause allows:
  - a number of 2^31 or more in magnitude
  - a device colour component outside 0 to 1
  - `SC`, `sc`, `SCN` or `scn` operands that are not the components of the current space within their ranges
  - an Indexed index that is not an integer
  - a name other than the pattern of `SCN` or `scn` in a Pattern space
  - a render mode other than 0 to 7
  - line caps, joins, widths, miter limits, flatness and dash arrays outside the values of Table 52

#### Glyph procedures and stream ends

- a colour operator in a `d1` glyph procedure, which Poppler applies where it does not cache the glyph
- a comment that ends one content stream, which MuPDF and Poppler carry into the next

#### Images, XObjects and patterns

- an inline image that writes a key twice
- an image mask with a ColorSpace, an indirect `ImageMask` or more than 1 bit a sample
- an XObject that is neither a form nor an image
- a tiling pattern whose `PaintType` is not an integer

#### Graphics state, annotation flags and marked content

- a `Q` with no saved state to restore outside a form or an annotation appearance
- a `BM` entry that names no blend mode while another than Normal is current
- an annotation flag word that is not an integer
- an `EMC` that would end a hidden sequence the stream drawing it opened

#### Resources and dictionaries

- a resource of a type Table 33 does not allow
- a stream where a dictionary is required, which MuPDF reads and Ghostscript or Poppler ignore
- a key repeated in any dictionary the walk reads, of which Ghostscript reads the first and the others the last
- a ColorSpace resource of the content or of a stream drawing it named like a device family or `Pattern`
- a graphics state parameter dictionary with an entry of a type or value Table 58 does not allow, which Ghostscript drops whole
- a resource that a form or Type 3 font without `Resources` names, where 7.8.3 takes the page's and renderers those of the stream drawing it, or that a tiling pattern without `Resources` names

### Tint transforms in the regular class

The `alternate` of a Separation or DeviceN colour is given only for a tint transform in the regular class, at the tints it admits, and is unresolved otherwise:

- a type 2 function
- a type 4 program:
  - of numbers written as plain decimals, without exponent or plus sign, that Ghostscript reads as their values. It reads the first 16 characters of a number, so an integer has at most 16, a real has its period among its first 17, and a digit past the sixteenth character is admitted only where dropping it leaves the same number or one that rounds to the same single-precision number, as in `0.30000000000000004`.
  - whose numbers are below 2^31 in magnitude and, for an integer, at most 2^24
  - of the operators `add`, `sub`, `mul`, `div`, `neg`, `abs`, `cvr`, `pop`, `dup`, `exch`, and `copy`, `index` and `roll` right after counts written as integers, separated by spaces, tabs and line ends only, since Ghostscript does not separate words at a form feed. No branches, comparisons, transcendental functions or rounding anywhere in the program.
- a type 0 function with Domain `[0 1]`, the default Encode and a Decode of `[0 1]`, its `Size`, `BitsPerSample` and `Order` written as integers, at tints of exactly 0 or 1, its first and last samples
- a type 3 function whose Bounds increase strictly inside its Domain and whose Encode maps each subdomain onto itself, at a tint strictly inside one subdomain, and whose every subfunction, the ones the tint does not select too, is in the class, takes one input, gives as many outputs as the others and has a Domain that holds its subdomain, since Ghostscript and Poppler refuse the whole function for one subfunction they refuse

In each case the function has no repeated key, an integer `FunctionType`, a Range that counts the outputs, every number below 2^31 in magnitude, and every indirect object of the function regularly written, as the walk requires of the objects it reads.

Each function admits a tint only where every reading of it lies within its Domain, and gives a colour only where every reading of each output lies within its Range and the alternate space's ranges, so that no renderer's clipping, or its absence, changes the result.
The walk evaluates the class on bounds that hold every arithmetic from single precision up.
A component is reported where all of them give the same value, or where all give a value strictly inside its range within 2^-12 of the range of one another.

### Renderer differences

Ghostscript, MuPDF and Poppler also differ from the specification and from one another in reading optional content, as listed under [Text](inspecting.md#text), and the walk reports what they hide differently as unknown.

MuPDF also ignores transfer functions, paints a `None` separation in its alternate space and draws the annotations that do not print, as Poppler does, and Ghostscript paints a DeviceN space of `None` colorants in its alternate space.
The walk reports these as unknown, and also:

- the paints of a `d1` Type 3 glyph in a stroking render mode where the stroke colour differs from the fill colour, which MuPDF strokes in the stroke colour, as `type3-stroke-color`
- the paints of a tiling cell at its own alpha, since MuPDF does not composite a cell at the alpha of the paint that draws it

A page the example rejects may still print white: all three renderers hide a group whose `Intent` the default configuration does not include, which 8.11.2.3 says has no effect.
