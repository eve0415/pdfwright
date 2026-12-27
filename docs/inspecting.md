# Inspecting a file

`listFonts`, `listColorants`, `listOptionalContent`, `walkPaints`, `extractText` and `matchText` of `@pdfwright/core/inspect` read a loaded document without changing it.

## Errors, options and limits

### Errors

Damaged content never makes these functions throw.
What cannot be read becomes a warning or a problem, and the page results of `listColorants`, `walkPaints` and `extractText` say `complete: false`.

`extractText` and `walkPaints` each inspect one page and keep up to 1,024 warnings.
Distinct code and detail pairs take the available places first, in the order they are reported, and the earliest repeats fill any places left.
`listColorants` keeps each distinct code and detail pair once per page and shares 1,024 places across the entire call, in the order of the requested pages.
Each kept detail takes at most 512 UTF-16 code units, including a final `…` when cut at a character boundary, so one call returns at most 1 MiB of warning text plus the summaries and the warning objects and arrays.
Shortened details share equal tails within the page.
For each page with omissions, its warnings end with a `warnings-truncated` entry giving the number of reports omitted.
For `listColorants`, repeats of a warning shown on that page are excluded from that count.
Only the current page keeps full details for comparison, one per distinct warning it has room to keep.
Completeness still accounts for omitted warnings.

A warning of `listColorants`, `walkPaints` or `extractText` that comes from a `ParseError` or `UnsupportedFeatureError` carries that error's `reason` in `reason`, and a warning from an error without one, or from no error, has no `reason` key; `detail` reads the same either way.
A caller can therefore tell an object whose cross-reference entry does not hold its header under `headerValidation: 'on-read'` (`xref-entry-offset`) from damaged filtered data (`stream-data`) without reading `detail`.
`stream-filter` is the one name both errors give: from `ParseError` it means a malformed filter chain or decode parameters (ISO 32000-1:2008, 7.3.8.2, Table 5), and from `UnsupportedFeatureError` a filter the library does not decode (7.4.1, Table 6) or a Predictor that ISO 32000-1:2008, 7.4.4.4, Table 10 does not define, as the [stream reads](editing.md#reading-objects-and-streams) report it.
A repeated warning keeps the first report's reason.
Two kinds of warning have none: an optional content membership's warning that it reads an object that cannot be read, which reports no error of its own, and a `font-unreadable` warning for a font read with problems, such as an Encoding CMap that cannot be decoded, rather than for a font that cannot be read at all.

`listFonts` keeps the first 1,024 distinct page and reason pairs in `unreadable` across the entire call, with full reasons.
AcroForm problems have `page: -1`.
If further reports are omitted, only the final entry has an `omitted` field with their count, excluding repeats of pairs already shown.
That entry also has `page: -1` and states the count in `reason`.

They throw `InvalidArgumentError` for:

- a document `loadDocument` did not return, with reason `document-handle`
- a page index that is not a page, with reason `page-index`
- a limit that is not a non-negative safe integer, `null` included, with reason `invalid-limit`
- a mode or page list outside its type, or options that are not an object, with reason `inspect-options`

Its `argument` names what was refused, such as `pageIndex` or `options.maxOperations`.

They throw `ResourceLimitError` past their limits.
`groupGlyphs` and `orderGlyphs` throw `InvalidArgumentError` `inspect-options` for a layout outside `GlyphLayout`.

### Per-call options

`extractText`, `listFonts`, `listColorants`, `listOptionalContent` and `walkPaints` take `maxOperations`, `maxContentBytes` and `maxGlyphs`, the `ContentLimits`, as options, a non-negative safe integer each, and apply them to each page.
An absent or undefined option is the default.
`listFonts` checks them always, but they bound content only when `shownOn` has it interpret the pages.

The same five take `maxProcessedBytes`, which caps the bytes the whole call processes below the document's own `maxProcessedBytes` and never raises it.
See [a cap on one call](../packages/core/README.md#a-cap-on-one-call).

`extractText`, `walkPaints`, `listColorants` and `listFonts` also take `maxHeldBytes`, which bounds what the call holds at once as its holders count it, the glyph records `extractText` returns, the inventory `listFonts` returns and the fonts `listColorants` and `listFonts` keep for the call included, under the document's own `LoadOptions.maxHeldBytes`; an absent option leaves the document's cap alone to bound it.
See [what `maxHeldBytes` bounds](rendering.md#what-maxheldbytes-bounds).

`listOptionalContent` takes `maxHeldBytes` too, and its `maxProcessedBytes` and `maxHeldBytes` bound the catalog read and every page walk together; with `pages: []` it reads no content stream.
Its `maxProcessedBytes` counts the bytes of each `Order` label it reads, once for each array the label labels, and the bytes of each group `Name` twice, for the copy it returns and for its decoding.

### Limits

The inspection functions bound content interpretation as follows.

- A form, tiling pattern cell, Type 3 glyph procedure, soft-mask group or annotation appearance counts against `maxOperations` and `maxContentBytes` each time it is drawn, except a draw of a form that `walkPaints` with `forms: 'once-per-state'` skips, which counts only its `Do` operation.
- A page can hold at most 65,536 colour values in arrays of more than 4 values created by content across the graphics states of all open streams, with shared arrays counted once; arrays of 4 values or fewer, such as device colours, are not counted, and the states a page can nest hold at most 51,220 such values. Replacing a colour or restoring a graphics state with `Q` makes room when it drops an array's last reference. Colour selections kept for inspection inside uncoloured pattern cells and Type 3 procedures count while their streams are open. Ending a stream drops its references too. Past the bound the interpreter throws `ResourceLimitError` with reason `graphics-state-operands`.
- The glyphs a page shows count against `maxGlyphs` in the same way, those a Type 3 glyph procedure shows included, although `extractText` does not extract them.
- A form, soft-mask group or annotation appearance also counts against `maxProcessedBytes` what decoding its data charges each time it is drawn, although a page usually decodes it for its first two draws only ([processed bytes](../packages/core/README.md#processed-bytes) lists the exceptions).
- Each load of a composite font charges `maxProcessedBytes` 144 bytes for each `W` entry and 192 for each `W2` entry it builds, before it builds them: each `c [w1 … wn]` group builds one entry for each CID it lists and each `cfirst clast w` group one entry, so a `W` whose groups name one array many times is charged for every entry and can end a call with `max-processed-bytes`. A `c [w1 … wn]` group builds no entry for a CID past 65,535, the largest CID of ISO 32000-1:2008, Annex C, Table C.1, so a glyph whose CID an embedded CMap puts past it takes `DW`, or the `cfirst clast w` range that covers it.

| Limit                                               |      Value | Configurable by   | Error                |
| --------------------------------------------------- | ---------: | ----------------- | -------------------- |
| Content operations per page                         | 10,000,000 | `maxOperations`   | `ResourceLimitError` |
| Decoded content lexed per page                      |    256 MiB | `maxContentBytes` | `ResourceLimitError` |
| Nested content streams                              |         64 | Fixed             | `ResourceLimitError` |
| Graphics-state saves (`q`) within one stream        |         64 | Fixed             | `ResourceLimitError` |
| Live values in graphics-state arrays of 5 or more   |     65,536 | Fixed             | `ResourceLimitError` |
| Marked-content sequences across nested streams      |         64 | Fixed             | `ResourceLimitError` |
| Pending content operands                            |     16,384 | Fixed             | `ResourceLimitError` |
| Direct values in one operand, including the operand |     16,384 | Fixed             | `ResourceLimitError` |
| CMap definitions and array destinations             |     65,536 | Fixed             | `ResourceLimitError` |
| Definitions across a resolved `usecmap` chain       |     65,536 | Fixed             | `ResourceLimitError` |
| CMap codespace checks per page                      | 10,000,000 | Fixed             | `ResourceLimitError` |
| Glyphs shown per page                               |  1,000,000 | `maxGlyphs`       | `ResourceLimitError` |
| `matchText` comparisons and search steps            |  2,000,000 | Fixed             | `ResourceLimitError` |
| `matchText` text units past one for each glyph      |     65,536 | Fixed             | `ResourceLimitError` |
| Opaque-rectangle comparisons per page               |  4,000,000 | Fixed             | `ResourceLimitError` |
| `listColorants` Colorants entries read per page     |     65,536 | Fixed             | `ResourceLimitError` |
| Optional content array entries read per call        |  1,000,000 | Fixed             | `ResourceLimitError` |
| Nested arrays of an optional content `Order` tree   |         32 | Fixed             | `ResourceLimitError` |

A format 14 `cmap` subtable of an embedded TrueType program that is damaged or holds more than 16,384 selector records, ranges and mappings ends no call: `matchText` then has no variation sequence of the font to check a glyph against.
`matchText` counts the UTF-16 code units of each compared glyph's text, those a fold or an equivalent adds, and those of each ActualText span past one for each of its glyphs, and refuses more with reason `matched-text`.
Identical codespace ranges and opaque fills under the same clip are indexed once.
Inherited codespace ranges are shared between CMaps instead of copied into each child.

### Clip-test charge

`extractText` tests each glyph's boxes and each opaque rectangle fill against the clipping path in force, and charges the tests to the call's `maxProcessedBytes` in steps of 8 bytes.
A glyph takes one box test and point tests at a grid of 5 by 5 points on its boxes: 27 for a glyph inside the clip that no later fill covers, and at most 75.

Before any test, a curve of a path is charged 16 bytes for each of the up to 4,096 chords it is flattened into, and each clipping path 768 bytes and 32 for each edge it keeps.

The steps a test costs are:

- A point test takes one step for each path of the clip it visits and one for each edge it walks.
- A box test takes one step for each path, 16 more for each path whose bounds the box meets, and 4 for each edge of that path it tests when the box's corners and centre agree.
- A path of 16 edges or more lists its edges by horizontal band at its first test, at one step per edge, one per edge for each division into bands it tries, one per band and two per entry.
- After that listing, a point test walks only the edges listed in its band, and a box with horizontal and vertical sides tests only the edges listed in the bands its height spans, at one more step for each band and entry it reads.
- A point or box outside the bounds of any path of the clip, or farther than 10⁻⁶ inside every path of a clip made only of axis-aligned rectangles, takes one step, and so does a point that far inside one such rectangle beside other paths.
- Of two axis-aligned rectangles set one after the other, one of which holds the other, only the smaller stays a path of the clip.
- A subpath of one point, such as `m h` or a trailing `m` leaves, which has no edge and bounds no area, is left out of its path and of the path's bounds, so no test walks it; it still counts towards the 10,000 vertices below.

Past the budget, the call throws `ResourceLimitError` with reason `max-processed-bytes`.
A clip of more than 10,000 vertices is not tested: the glyphs under it are classified `unknown` and cost nothing, while a clip just under that size is charged for each test.

## Fonts

`listFonts(document)` returns one entry per font dictionary the pages reach through their resources, with its subtype, name, descendant CIDFont, embedding, subset tag, encoding, ToUnicode state and problems, the pages whose resources reach it (`pages`) and the pages whose content shows text with it (`shownOn`).
The inventory follows a shading pattern's own `ExtGState` to its `Font` and to fonts reachable through its soft-mask group.
It also lists the fonts the AcroForm's default resources name, with empty `pages` for one no page reaches.
Filling `shownOn` interprets every page; `shownOn: false` gives an inventory of resources alone.

A Type 3 font's embedding is `not-applicable`, since its glyphs are content streams in the font dictionary, and its `type3.glyphs` says whether they paint `vector` shapes, `image`s, both (`mixed`), or cannot be read.
The glyphs of a font without `Resources` look names up in those of the page, so each is read with those of every page that reaches the font: it paints an image where it does on any of them, and cannot be read where it can be on none.
Entries that share a `descriptor` are parts of one font, such as Type 3 fonts that each hold up to 256 of its glyphs.

## Spot colorants

`listColorants(document)` lists each page's colorants by name bytes, for every page or those its `pages` option names.

### Painted, selected and declared

A colorant is:

- `painted` when a painting operator reaches it in content, forms, patterns, Type 3 glyphs, images, shadings or printable annotation appearances.
- `selected` when executed content sets its colour space without a visible mark.
- `declared`, with each reason that applies, when it is named where its colour does not print.

The reasons a colorant is `declared` are that it is named:

- in resources
- in a soft mask's group
- in a `d1` glyph procedure or an uncoloured pattern cell
- in annotations that do not print
- in content that optional content hides (`hidden-optional-content`)
- in the `Colorants` dictionary of a DeviceN space's attributes (whatever its `Subtype`), for a colorant that is not a component of the space and, in an NChannel space, not named by that space's own `Process` dictionary
- in `SeparationInfo`

A painted or selected colorant also lists every such reason except `resources`.
The resource inventory also lists colorants reachable through a shading pattern's `ExtGState`, including colorants declared in its soft-mask group.
`painted` is what separations print.

### Optional content

By default optional content is read under the document's default configuration, as [ISO 32000-1:2008, 8.11.4.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) has a printing application read it, and the result tells three things apart.

- A mark is a paint that optional content does not hide, and only a mark is `painted`. A paint that hidden marked content or the object's own `OC` entry hides is declared `hidden-optional-content` instead, whichever of the two hides it.
- An executed selection is a colour space set in hidden marked content, also inside a form drawn there. 8.11.3.1 has such content still set its graphics state, so with no mark the colorant is `selected: ['color-space-only']`, and Ghostscript's `tiffsep` makes its plate, blank.
- A skipped object is a form, image or annotation that its own `OC` entry hides, or a tiling cell or Type 3 glyph procedure that a hidden paint would draw. 8.11.3.1 lets a reader skip it, so what it selects is only declared, and Ghostscript makes no plate for it.

So in Ghostscript's separations a plate is made for what is `painted` or `selected`, and only a `painted` colorant can leave ink on it, as tint and geometry decide.
Ghostscript 10.05.1 differs in three cases:

- It draws an annotation whose `OC` entry hides it, and makes its plate.
- It also applies a group's own `PrintState` when printing, which 8.11.4.5 leaves to viewers, so its plate stays blank where `extractText` and `listColorants` warn `optional-content`; `optionalContent: 'print'` reads such a group as hidden too.
- It makes a plate for the shading a shading pattern paints in as soon as `scn` chooses the pattern, which is not reported as a selection.

`optionalContent: 'print'` reads optional content as `renderPage` draws it in the same mode, which [Rendering pages](rendering.md#what-is-ignored) describes: a group OCGs lists whose usage dictionary has a Print entry with a `PrintState` takes that state, ON or OFF (Table 102), as MuPDF 1.25.1 prints, and every other group keeps its default state. Ghostscript 10.05.1 with `-dPrinted` and pdf.js apply only OFF, so a group the default configuration turns off and whose `PrintState` is ON stays off there: they leave hidden what such a group shows in this mode, and draw what a membership dictionary hides through it, under `AllOff` for one. `walkPaints` reports a paint hidden that way as `unknown`. This mode warns `optional-content` for such a group, and for a group whose state a usage application dictionary with Event Print in the default configuration's `AS` would change, which 8.11.4.5 has a printing application apply and this mode does not.
`optionalContent: 'ignore'` reads every paint as a reader without optional content support draws it, as a RIP that ignores optional content prints it.
An `OptionalContentSelection`, `{ on: [...] }`, reads optional content as `renderPage` draws it under the same selection, which [Rendering pages](rendering.md#what-is-ignored) describes: each group OCGs lists is on when `on` holds its reference and off otherwise, and everything else is read as by default, so `ignore` is not the same as selecting every group.
An `on` that is not an array of at most 1,000,000 references throws `InvalidArgumentError`; it is copied when the call starts.

### What counts as painted

Text in a Type 3 font is drawn in every render mode but 3, the only mode that changes such text ([ISO 32000-1:2008, 9.3.6 and Table 113](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)).
A `d1` glyph's shape is painted in the fill colour of the text at its fill alpha, whatever its description paints with.
A `d0` glyph, or one whose description declares neither, paints what its description's own operators paint.

Tints and geometry are not considered: a colorant painted at tint 0, outside the CropBox or wholly clipped away is painted.

A device colour space that a paint uses is read as the `DefaultGray`, `DefaultRGB` or `DefaultCMYK` space the current resources give it, also where it is the base of an Indexed space or the underlying space of a Pattern space.
It is not read that way where it is the alternate space of a Separation or DeviceN space, which [ISO 32000-1:2008, 8.6.5.6](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) replaces "only if the alternate colour space is actually selected".

### Kinds and names

- `All` and `None` have the kinds `all` and `none`.
- Separations named `Cyan`, `Magenta`, `Yellow` or `Black` are `process`.
- `alternates` lists each distinct alternate definition, so that one spot defined two ways shows.
- A name that any colour space on the page gives as a spot, as a component or as an extra `Colorants` entry, is `spot` even where an NChannel space's `Process` dictionary also lists it, and its `painted`, `selected` and `declared` then include its uses as that process component.
- A `SeparationInfo` device colorant takes its kind from the colour spaces that name it, and from its name only where none does.
- A name is reported as its bytes, since a PDF name carries no encoding ([ISO 32000-1:2008, 7.3.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)). `readColorantName(bytes)` reads them as text: as UTF-8 when they are valid UTF-8, which 7.3.5 recommends, keeping a byte order mark as U+FEFF, and otherwise as Shift_JIS through the runtime's WHATWG `shift_jis` decoder, which is Windows-31J, the encoding Japanese Illustrator writes spot names in. It returns `{ text, encoding }`, with `encoding` `utf8` or `shift_jis`, or `undefined` when neither reading holds.
- A Shift_JIS reading that holds a C0 control, U+007F, U+0080 or a private-use character is no reading, since Node's ICU decoder and workerd's differ from the WHATWG decoder there, so a name with a CP932 user-defined character (lead bytes F0 to F9) reads as `undefined`, as does every name that is not UTF-8 in a runtime without a Shift_JIS decoder, such as Node built without full ICU.
- The result is a reading, not a detection: bytes valid in both encodings, such as `C3 A9`, read as UTF-8, and single-byte Latin text can read as Shift_JIS, as WinAnsi `52 E9 66 6C 65 78` (Réflex) reads `R馭lex`. The `colorant` and `colorants` that `walkPaints` reports are the UTF-8 reading alone, as [Walking paints](paints.md#colorant-names) describes.

## Optional content groups

`listOptionalContent(document)` returns the optional content groups of a document and the tree in which its default configuration presents them ([ISO 32000-1:2008, 8.11](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), with the pages on which each group is named and painted.
A document without `OCProperties` has no groups and no tree, and its inventory is complete.

### Groups

`groups` holds each group that `OCProperties` `OCGs` lists (Table 100), in the order it lists them, a group listed twice at its first place.
A free or stale reference is left out, as 7.3.10 reads it as null.
An entry that is not a reference to a dictionary of Type `OCG` is left out with an `optional-content` warning, and one whose object cannot be read is left out with a `content-unreadable` warning and makes `complete` false.

| Field                     | What it reads                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reference`               | The group's object number and generation, which an `OptionalContentSelection` takes to turn the group on.                                                                                                                                                                                                                                                                |
| `name`, `nameBytes`       | `Name` (Table 98), decoded as `readTextString` decodes it for the document, frozen, with its `languages`, and shared by every name and label read from the same string, and a copy of its bytes; both `undefined` when `Name` is missing or not a string.                                                                                                                |
| `defaultState`            | The state under the default configuration: `BaseState`, then `ON`, then `OFF`, so a group both arrays list is off (8.11.4.5). It is the state `renderPage`, `walkPaints`, `extractText` and `listColorants` apply by default, and a `BaseState` of `OFF`, which Table 101 does not allow in the default configuration, is applied with a warning, as renderers apply it. |
| `locked`                  | Whether the default configuration's `Locked` array lists the group (Table 101).                                                                                                                                                                                                                                                                                          |
| `intents`                 | `Intent`, a name or an array of names, `['View']` when absent (Table 98).                                                                                                                                                                                                                                                                                                |
| `effective`               | False when none of `intents` is an intent the default configuration's `Intent` uses (`View` by default, every intent for `All`): such a group has no effect on visibility (8.11.2.3), so content it names is drawn whatever its state, under an `OptionalContentSelection` too.                                                                                          |
| `printState`, `viewState` | `PrintState` of the `Usage` dictionary's `Print` entry and `ViewState` of its `View` entry (Table 102), `undefined` when absent or neither `ON` nor `OFF`. 8.11.4.5 applies them only through the configuration's `AS` entry; `renderPage` and the inspections apply `PrintState` in their `print` mode.                                                                 |

The default configuration's own problems are warned as the inspections warn them, such as a `BaseState` of `OFF` or a missing `D`, and a configuration that leaves which groups exist or which are off unknown makes `complete` false.
An `OCProperties` that is not a dictionary gives no groups, an `optional-content` warning and `complete: false`.

### The Order tree

`order` is the default configuration's `Order` (Table 101).
It is `undefined` when the configuration has no `Order`, in which case a viewer chooses how to present the groups, and empty when the `Order` is empty, in which case no group is presented.
An `Order` that is not an array is read as absent, with an `optional-content` warning.

A node is a `group`, with `children`, or a `collection`, with a `label` that is `undefined` when it has none:

- A reference to a group that `groups` lists is a group node.
- An array without a label that is the next item after such a reference holds that group's children.
- Any other array is a collection, labelled when its first element is a text string, since Table 101 has a labelled array present a collection rather than nest under a group.
- A reference to a group `OCGs` does not list, and any other item, is left out, so an array after such a reference is a collection.

The node lists are frozen, and an array that the file reaches from several places through one indirect object gives one list, shared by every node that holds it, so the tree stays linear in the size of the file.
A label is frozen, with its `languages`, and labels and group names read from one string object share one label.
A walk that visits every place a list is reached can still take time exponential in the file's size, so a caller that walks a tree from an untrusted file keeps a set of the lists it has visited.
An array reached again while it is being read is left out, with an `optional-content` warning.
Since each list is shared, a list read where it leads back to an array being read keeps that cut wherever else the file reaches it.

### Pages

Unless `pages` is `[]`, the call walks the content of the pages `pages` selects, every page by default, as `listColorants` does, and fills three page fields with 0-based page indexes in ascending order.
Each page's printable annotation appearances are walked too, as `listFonts` and `listColorants` read them, so a group that only a PrinterMark annotation's `OC` entry names (12.5.6.20) is still reported; `annotations: 'view'` walks those `renderPage` draws by default, `'all'` every annotation and `'none'` none.
`pages: []` reads the catalog alone, as `listFonts` with `shownOn: false` reads resources alone, and leaves every page field empty.

| Field              | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `namedOn`          | The pages whose executed content reaches an optional content value that names the group: a `BDC` with the tag `OC` and a named property list (8.11.3.2), or the `OC` entry of a form or image drawn, or of an annotation whose appearance is walked (8.11.3.3). A group names itself; a membership dictionary names the groups of its visibility expression `VE` when that is valid, and otherwise those of `OCGs` (Table 99). |
| `paintedOn`        | The pages of `namedOn` on which a paint under such a value leaves a mark.                                                                                                                                                                                                                                                                                                                                                      |
| `unlayeredPaintOn` | On the inventory: the pages with a paint that leaves a mark under no value naming a group of `groups`.                                                                                                                                                                                                                                                                                                                         |

A page's groups in catalog order are `groups.filter((group) => group.namedOn.includes(page))`.

Optional content is not applied while the pages are walked, so a group off by default, such as a Cut or White layer, reads as painted wherever it has artwork, and every draw of a form is walked and counted against the limits.
A group `OCGs` does not list, an inline property list after `OC`, which 8.11.3.2 does not make optional content, and a group whose intents the default configuration does not use, which has no effect (8.11.2.3), name no group: content under them draws as content outside optional content does, so their paint counts toward `unlayeredPaintOn`.

A paint leaves a mark as `walkPaints` judges it before resolving a colour, so no tint transform is evaluated:

- A path fill or stroke (8.5.3), a shading (8.7.4.2), an inline or XObject image or image mask (8.9), and text in render modes 0 to 2 and 4 to 6 leave a mark, and so does text in a Type 3 font in mode 7, since only mode 3 affects text in a Type 3 font (9.3.6, Table 106).
- A path that only clips (`W n`), an empty `BDC EMC`, text in mode 3, other text in mode 7, a paint in a soft mask's group and a paint in a Pattern space with no pattern chosen leave none, and a tiling pattern's paint is judged by the paints of its cell.
- Text in a Type 3 font is judged by the paints of its glyph procedure; a glyph whose procedure is missing counts as painted, as `walkPaints` reports it, and an annotation without an appearance to walk paints nothing.
- A path or text at alpha 0 leaves no mark (11.3.3). An image or image mask leaves one at any alpha of its own, unless a transparency group it is in is drawn at alpha 0, since Ghostscript 10.05.1 draws a downsampled image whatever its own alpha, and a paint in the current colour in a `d1` Type 3 glyph procedure is painted at `ca`, but in every render mode but 0 and 4 leaves none only when both `ca` and `CA` are 0, since Ghostscript 10.05.1 or MuPDF 1.25.1 paints the glyph at `CA` there.
- An object at alpha 0 in a knockout group still replaces what is below it in the group (11.4.6.3), which `paintedOn` does not report.

Under a membership dictionary with policy `AnyOff` or `AllOff`, or a visibility expression with `Not`, the paint shows when the group is off, so a page in `paintedOn` means that the group takes part in the paint's visibility, not that turning the group on keeps the paint.
For what a page shows under a choice of groups, walk it with `walkPaints` or render it with `renderPage` and an `OptionalContentSelection`.

A preview with every layer on is the selection `{ on: listOptionalContent(document, { pages: [] }).groups.map((group) => group.reference) }`, read from the catalog alone.
It differs from `optionalContent: 'ignore'` where a membership dictionary has policy `AnyOff` or `AllOff`, or a visibility expression with `Not`, whose content the selection hides and `ignore` draws.

Damaged content of a walked page becomes a warning whose detail starts with `page` and the page index, and makes `complete` false, since a page field may then miss a page.

### Entry and depth limits

Every array the catalog read reads, the `Order` tree's arrays included, counts against the 1,000,000 array entries of `optional-content-entries`, an indirect array once however often it is reached, and the page walks count the arrays they read, and the groups of each distinct list of groups they merge into the groups a page names and into those it paints once for each page, against another 1,000,000.
An `Order` tree that nests more than 32 arrays, the `Order` array counting 1, throws `ResourceLimitError` with reason `optional-content-order-depth` (CWE-674), where a shared array is reached at a depth that takes it past the limit too.

## Text

`extractText(document, pageIndex)` returns the glyphs a page shows in content order.

### Glyph data

Each glyph has its code, font key, CID and GID where known, and three layers of text: `toUnicode`, `encodingText` (from the glyph name or CID collection) and the ActualText span it lies in.
`text` is the glyph's own text, its ToUnicode text else its encoding text, never ActualText; when it is null, `reason` says why.
A ToUnicode CMap that maps no code of the byte length a shown code has, such as one that writes the 1-byte codes of a simple font as 2-byte codes, is looked up by the code's value at the lengths it maps, as other readers look codes up; when it maps no code of any length the font's codes have, the page's warnings carry one `to-unicode-unreadable` for the font.
A ToUnicode destination longer than 512 UTF-16 code units, twice the 512 bytes ISO 32000-1:2008, 9.10.3 allows, is cut to its first 512 code units, or 511 where a surrogate pair would be split, every code of a `bfrange` with such a destination maps to that text, and the page's warnings carry one `to-unicode-unreadable` for the font that counts the destinations cut.
The text a glyph name gives, such as that of a long `uni` name, is cut in the same way with no warning.
`walkPaints` and `listColorants` report the same warning for a font that a text-showing operator uses, `listFonts` reports it among the problems of every font the pages reach, shown or not, and `renderPage` does not report it.
The `to-unicode-range-overflow` warning and the warning for an unpaired surrogate describe the whole destination, so a cut destination can raise them though the text kept holds no increment or no U+FFFD.
ActualText is a text string, decoded as the Info values `readMetadata` reports are, and a span's `language` is its first language escape, else its `Lang` entry.

Positions are in the page's default user space, before `/Rotate` and `UserUnit`, and boxes are advance boxes, not ink bounds.
A glyph whose origin, advance, box or size there is not finite, as products of finite `cm`, `Tm` and `Tf` operands can make them, or that is in the cell of a tiling pattern painted under a current transformation matrix that is not finite, is left out with a `bad-operands` warning and `complete: false`.
A `fillAlpha` or `strokeAlpha` that is not finite, as products of the alpha constants of nested transparency groups can make it, is `undefined`, with the same warning and `complete: false`, so none of these fields carries NaN or infinity.
Writing mode 1 follows `W2` and `DW2`.

### Visibility flags

Each glyph is flagged `notdef`, `empty` (a Type 3 glyph that paints nothing) and `visible`.
`visible` is false for:

- optional content that hides it
- render modes 3 and 7 (for a Type 3 font only 3)
- alpha 0 (for a `d1` Type 3 glyph the fill alpha, and for any other the alpha of every paint its description makes)
- a soft mask's group
- a degenerate size, an em square under half a point across on paper with the page's `UserUnit` applied; a Type 3 glyph is also measured by its `d1` box and the font's `FontBBox`, since its `FontMatrix` can make it many ems large
- an empty glyph

`covered`, `coreHidden` and `clip` say what the clip and later opaque fills of axis-aligned rectangles hide, and fills of other shapes, images and shadings are not considered.
A fill painted with overprint on (`op true`) replaces only some of the plates, and text on the others prints ([ISO 32000-1:2008, 8.6.7 and 11.7.4.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)). Such a fill replaces:

- in DeviceCMYK or an ICCBased space of four components under overprint mode 1 (`OPM 1`), the plates of the components above 0
- in a Separation or DeviceN colour, the plates of the colorants it names, at any tint and in either mode
- in any other device, CIE-based or ICCBased colour, and in those of four components under overprint mode 0, every process plate
- in an Indexed space, every process plate where its base is a space of the item above, else none
- in the colorant All, on which readers differ, none

Text is hidden where the fills after it together replace every plate it puts ink on.
DeviceCMYK text is on the plates of its components above 0 and DeviceGray text on the black plate, unless a Default colour space replaces the device space, and Separation and DeviceN text is on the plates of the colorants whose tints are above 0.
Text in any other device, CIE-based, ICCBased or Indexed colour, and text that puts no ink on any plate, such as white text, is taken to be on every process plate, an Indexed space over a Separation or DeviceN space on the plates of every colorant it names, and text in a Pattern colour or in the colorant All, and a Type 3 glyph whose procedure does not start with `d1`, on every plate.

Text painted without overprint also erases the ink below it on the plates it puts none on, and its shape stays open there.
So text is not hidden either where an opaque axis-aligned rectangle filled before it shows ink below it on a plate that it erases and the later fills leave, such as black text on a cyan panel under an overprinting tint of black.
Text in the blend mode `Multiply`, `Darken` or `ColorBurn` leaves the ink below it where it has none of its own, and in any other mode but `Normal` it changes it.
On the plates it does not replace under overprint, text in `Darken` or `Lighten` leaves the ink below it, and in `Multiply` and the others it changes it.
Text that puts no ink on any plate and changes none, such as white text in `Multiply`, is hidden under any of these fills.
Ink that other shapes, images and shadings leave below text is not considered.

A transparency group prints as one object ([ISO 32000-1:2008, 11.4.5 and 11.6.6](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf)), so the plates of what is in it depend on where they are looked at from:

- a fill in an isolated group replaces every plate of the text before the group, whatever it overprints
- text in an isolated group erases the ink below the group on every plate, unless the group has such a fill over or under the text, which erases it with or without the text
- text in a group composited in a blend mode treats the ink below the group as text in that mode does
- text in an isolated group that blends in a space other than DeviceCMYK can be on every process plate outside the group, unless what the group is drawn in blends in a space of one or three components

Text and fills in one group are read as if they were on the page, and so are those of a group that is not isolated.
Where the plates are not known or renderers differ on them, text counts as shown.

No page is refused for fills that replace only some plates: once it has made 16,000,000 comparisons with them, those that are left are taken to hide nothing, and the text under them counts as shown.

`coreHidden` also counts what the edge of the page hides, the `CropBox` reduced to the `MediaBox`.
It is measured on the glyph's ink box where the font gives one, as embedded TrueType programs of Type 0 fonts and `d1` Type 3 glyphs do.
Elsewhere, as with Type 1, CFF and standard 14 fonts, a box from 0.12 em below the baseline to 0.88 em above it stands in for the ink.
The edge of the page cuts a Latin letter, a digit or common punctuation in such a font only past the heights the character reaches in most typefaces, so text on a page cropped to it is not cut.
Other characters keep the whole box, so on a page cropped tightly to them they can be reported as cut where only blank space is.

### Optional content and renderer differences

By default optional content is read under the document's default configuration, as [ISO 32000-1:2008, 8.11.4.5](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf) has a printing application read it.
A glyph has `invisibleBecause: 'optional-content'` when it is in:

- an optional content group or membership dictionary that the configuration turns off
- a form or image whose `OC` entry does
- an annotation whose `OC` entry does

A Type 3 glyph whose procedure paints only in such content has it too, and a fill there covers nothing.

`optionalContent: 'print'` also applies each group's own `PrintState`, as [Optional content](#optional-content) under Spot colorants describes.
`optionalContent: 'ignore'` reads every glyph as a reader without optional content support draws it.
An `OptionalContentSelection` turns on the groups it names and turns off every other, as under Spot colorants.

Renderers and RIPs do not all draw what the specification hides:

- Ghostscript 10.05.1 draws an annotation whose `OC` entry hides it and ignores visibility expressions (`VE`), reading `OCGs` and `P` instead.
- MuPDF 1.25.1 also ignores `VE`, reads `AllOn` and `AnyOff` of groups in different states the other way, and draws a `d0` Type 3 glyph shown in hidden content.
- Poppler 25.03 agreed with the specification on every case tested.

`optionalContent: 'print'` applies a group's own `PrintState` in both directions, as MuPDF 1.25.1 prints, where Ghostscript 10.05.1 with `-dPrinted` and pdf.js apply only OFF; the differences listed above remain in this mode.
`optionalContent: 'ignore'` matches a device that draws all optional content.
An `OptionalContentSelection` matches a viewer with the selected groups on, and the differences listed above remain under it.
No mode matches one that hides some of it and draws the rest, as Ghostscript does with annotations, so a caller printing through such a device checks what it draws there itself.

### Annotations

`extractText`'s `annotations` option reads the normal appearances of the annotations it chooses after the page content, none by default: `'printable'` those that print, `'view'` those displayed on a screen, as `renderPage` draws by default, and `'all'` every one.

### CMaps

`extractText`'s `cmapProvider` option supplies predefined CMaps, as that of `listFonts`, `listColorants`, `listOptionalContent` and `walkPaints` does.
The name it is asked for is read from the document and is untrusted: a font's Encoding, a CMap's `usecmap` operator or `UseCMap` entry, or the registry and ordering of a CIDSystemInfo can give any name, so a provider that uses it as a path, a key or a lookup validates it first.
A CMap the provider returns keeps at most 512 UTF-16 code units of each destination too, with no warning of its own, so a glyph's `encodingText` from a UCS2 CMap with a longer destination is cut as a ToUnicode destination is; where it is the CMap that a ToUnicode CMap's `usecmap` operator or `UseCMap` entry names, the font's `to-unicode-unreadable` warning counts its cut destinations.
Identity-H and Identity-V are built in, and without a provider a string in another CMap of ISO 32000-1 Table 118 has `reason: 'predefined-cmap-unavailable'`.
A caller loads such files, for example from Adobe's `cmap-resources` and `mapping-resources-pdf` repositories, before extracting, since extraction is synchronous.

### Grouping and ordering glyphs

`groupGlyphs(glyphs, layout)` returns, for each layout:

- `rows`: one group per row (top to bottom, with glyphs left to right)
- `columns-rtl`: one group per column (right to left, with glyphs top to bottom)
- `content`: one group in the order the content stream draws the glyphs in

Empty input returns no groups for any layout.
Use the groups to insert line breaks or spaces when joining text.

`orderGlyphs(glyphs, layout)` returns the same glyphs in a flat array.
Neither function detects the layout.
Mixed layouts on one page, rotated pages and bidirectional text are not handled, and ruby set beside its base text becomes a row or column of its own, so a caller selects the glyphs to order (by region, font or size) first.

## Checking the text of a proof

`matchText(page, intended)` compares the text a page shows with an intended text, such as a printed name, code point for code point.
A caller checking a print proof extracts with `annotations: 'printable'` and treats any status but `match` as a rejection.

Text that optional content hides is left out of the comparison.
`listFonts` reads every font the content shows, hidden or not, so [the README example](../README.md#checking-the-text-of-a-proof) still requires a font shown only in hidden content to be embedded, as a RIP that ignores optional content prints it.
The README example accepts the first page of a proof only when it matches the name and every font it shows is embedded or draws vector Type 3 glyphs.

### Which glyphs are compared

By default the glyphs compared are those that paint (or are empty Type 3 glyphs, which count as missing where they stand for text) and are not covered, not entirely hidden, by the edge of the page included, not clipped out and not under a clip whose shape is unknown (ISO 32000-1:2008, 14.11.2).
A visible glyph whose clip is unknown, as in a tiling pattern's cell or under a clip made of text, may still print, so it leaves the result `unverified` (`clip-unknown`), unless it is ignored white space.
A later opaque rectangle or the CropBox that hides such a glyph takes it out of that list, except in a tiling pattern's cell, directly or in a form the cell draws, because the cell is painted again at other places.
`select` replaces that choice, `clip-unknown` included, and `order` reads them in another layout.

### Folds

Neither text is normalised: NFC rewrites compatibility ideographs such as 神 (U+FA19) to another registered form, and NFKC erases the difference between full-width and half-width forms that a print must keep.
Instead, a few folds read characters on the page's side as the characters they commonly stand in for:

- `radicals` reads CJK radicals as their Unicode Equivalent_Unified_Ideograph, except U+2F2A, U+2F2C and U+2F3E.
- `vertical-forms` reads vertical presentation forms as the characters they stand for.
- `ligatures` reads Latin ligatures as their letters.
- `shared-glyphs` reads U+2027 as U+30FB.

The `folds` option chooses them and `equivalents` adds pairs a caller has verified.
The result lists each fold used, and `embedded-cmap` among them when a glyph was accepted for an intended character because its font's embedded cmap maps that character to exactly the glyph drawn.

When the selected glyphs are two or more consecutive copies of one run, each shifted from the first by less than a quarter of the font size and half the run's advance, only the last copy drawn is compared unless `duplicates` is `'keep'`.
White space and variation selectors follow the `whitespace` and `variationSelectors` options.

### Statuses

The status is `mismatch` when:

- a glyph is `.notdef` or empty (`missing-glyph`)
- a glyph has no text (`unmapped`)
- the texts differ (`substituted`, `missing`, `extra`)
- font evidence contradicts the glyph's text (`glyph-disagrees`, `encoding-disagrees`)

The two font-evidence reasons mean:

- `glyph-disagrees`: the embedded cmap or glyph width contradicts the text. The cmap maps it to another glyph; does not list it but maps other characters, such as the text before folds, to the drawn glyph; or cannot confirm a full-width character drawn half an em wide in a font without proportional widths for such characters.
- `encoding-disagrees`: a simple TrueType font's ToUnicode text contradicts its encoding text. A ligature written as its letters, or the other character of a glyph name that stands for two, such as a no-break space for `space`, does not contradict it.

It is `unverified`, which a person must check, when the texts agree only on weaker evidence:

- `actual-text-disagrees`: an ActualText span says something its glyphs' own text does not. The glyphs' own text is compared, since a span can name the source character of a glyph that an OpenType feature such as `jis78` replaced.
- `variant-unverified`: only an ActualText span carries an intended variation selector.
- `glyph-unchecked`: a Type 0 font with a `CIDFontType2` descendant embeds a TrueType program without a usable Unicode cmap, so nothing confirms which glyph a code shows.
- `no-glyph-evidence`: an ActualText span none of whose glyphs is compared lies between compared glyphs.
- `partly-hidden`: the clip, later opaque rectangles or the edge of the page cut more than 0.1 em into compared glyphs, measured as `coreHidden` is.
- `clip-unknown`: visible glyphs that are not compared because their clip is unknown may print beside the compared text.
- `page-incomplete`: some of the page's content could not be read, so what it would have drawn is unknown.

A character whose Unicode `Vertical_Orientation` is `Tu` or `Tr` is often drawn in vertical text with a vertical alternate that the cmap does not give.
Such a character set upright in a column does not disagree for being drawn with another glyph than the cmap's, and wherever the cmap does not list it, it is not checked by its width or its own text.

### Evidence

`evidence` is:

- `glyph-checked` when the embedded cmap of every compared glyph's font maps the glyph's text to the glyph drawn.
- `glyph-text-only` when some glyph was checked by its text alone, as a Type 3 glyph or a simple font's always is.

### What `match` does not prove

`match` means every compared glyph is a real, painting glyph of its font, and the glyphs' own text, and any ActualText, which must agree with it, equals the intended text in the chosen order after the listed folds.

It does not prove:

- that the shapes are right where no embedded TrueType cmap confirms the glyph (Type 3 and simple fonts, `evidence: 'glyph-text-only'`) or where a substitution is invisible to the cmap
- that no fallback font was used (`fonts` lists them so a caller can require one)

It also does not check sizes, positions, colours or covering by anything but opaque rectangles.

`matchText`'s documentation lists what it cannot see, among them alpha near zero, a renderer that draws content optional content hides, and a glyph whose ToUnicode claims another character than the one it shows, without an ActualText span, when the font's embedded cmap does not list that character.
Of these, only half-width forms of full-width characters are caught, by their width.

## Chromium proofs

Chromium's print-to-PDF writes different font structures according to the font's outlines, which affects what `matchText` can check.

- Chromium's print-to-PDF writes a static TrueType-outline face such as IPAGothic as a `Type0` font with a `CIDFontType2` subset in `FontFile2`, an `Identity-H` CMap and a ToUnicode CMap; `matchText` checks each glyph against the subset's own cmap and reports `glyph-checked`.
- Chromium's print-to-PDF writes a CFF-outline face such as Noto Sans CJK JP as Type 3 fonts whose glyph procedures draw vector paths; `matchText` compares their ToUnicode text and reports `glyph-text-only`.
- Chromium's print-to-PDF writes a character missing from the chosen face in another installed font as a separate font resource, which `listFonts` lists independently and `matchText` includes in `fonts`.
- Chromium's print-to-PDF writes vertical text one glyph at a time with an `Identity-H` CMap, so `extractText` reports writing mode 0 for those glyphs (ISO 32000-1:2008, 9.7.5.2, Table 118).

A preflight that rejects Type 3 fonts outright rejects proofs using those fonts; one that accepts vector Type 3 glyphs tests `font.type3?.glyphs === 'vector'`.
