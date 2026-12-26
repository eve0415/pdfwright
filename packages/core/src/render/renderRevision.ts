/**
 * For the pages this package's render revision test pins, identical input and options produce identical RGBA samples from renderPage and identical PNG bytes from encodePng in every supported runtime while this revision stays the same, and so does the PNG of a detailed page of 256 by 192 pixels it computes, and the fixed rows it reduces with resampleRows: 8-bit RGBA of 37 by 23 samples onto 10 by 7, 2-bit grey of 19 by 11 onto 6 by 5 and 16-bit RGB of 9 by 7 onto 4 by 3, which give identical codes, and the fixed rows it reduces with subsampleRows: 4-bit grey of 19 by 11 samples onto 6 by 5 and 8-bit RGBA of 37 by 23 onto 10 by 7, which give identical rows.
 *
 * - `fillRules` fills a star and two nested squares wound the same way under the nonzero and even-odd rules.
 * - `strokes` strokes open polylines with each cap and join, a dashed curve with round caps, and a filled and stroked rectangle.
 * - `thinStrokes` strokes a line of 0.001 point, a rectangle of width 0, a dashed circle of 0.001 point with round caps, and two lines of width 0.05 under a matrix that scales x by 100 and y by 0.1.
 * - `tightCurves` strokes with miter joins a curve 9 points wide that turns almost on the spot, open, closed and dashed with butt caps, and a cusp at half scale.
 * - `clips` fills inside a rectangular clip, a curved clip and the clip of two TrueType glyphs in render mode 7.
 * - `trueTypeText`, `cffText` and `type3Text` show glyphs of an embedded TrueType font, an embedded CFF font, and Type 3 glyph sets with `d0` and `d1`.
 * - `pastCidWidths` shows glyphs selected by CID through an embedded CMap, one of them CID 65,536, past the largest CID, which a `c [w1 … wn]` group of `W` lists and which advances by `DW` (ISO 32000-1:2008, Annex C, Table C.1).
 * - `largeCidWidths` and `largeCidVerticalMetrics` draw boxes for two adjacent large CIDs whose metrics differ in horizontal and vertical writing.
 * - `colourSpaces` fills in DeviceCMYK, an Indexed space, a Separation space, DeviceGray and DeviceRGB.
 * - `constantAlpha` fills and strokes at constant alpha 0.3 over opaque fills.
 * - `rotatedPage` draws a page rotated 90 degrees with a CropBox inside its MediaBox and a UserUnit of 2.
 * - `rgbSoftMask` draws a Flate DeviceRGB image with an SMask of its size over a fill.
 * - `cmykImage`, `indexedImage` and `sixteenBit` draw a DeviceCMYK image, an image of two-bit indices into an Indexed space and a DeviceRGB image of 16-bit samples.
 * - `spotSoftMask` draws a Separation image with an SMask of another size over a fill.
 * - `stencilMask` paints the fill colour through a stencil mask.
 * - `jpegImage` draws a baseline grey JPEG.
 * - `unendedJpeg` draws the same samples from a progressive JPEG with a comment after its last scan and no EOI marker.
 * - `groupAlpha` draws a pair of overlapping fills in a transparency group at ca 0.3, composited as a unit.
 * - `nestedGroups` draws a group at ca 0.6 holding a group at ca 0.5 and a group at alpha 1.
 * - `luminosityMask` draws through a luminosity soft mask with a backdrop colour, a transfer function and a group colour space, over a bounding box smaller than the page.
 * - `alphaMask` draws through an alpha soft mask whose group paints at three alphas.
 * - `maskedImages` draws a layer group at ca 0.6 under a luminosity mask holding a DeviceRGB and a DeviceGray image with SMasks, as Illustrator writes it.
 * - `textClipOutlines` fills through the clip of 8,000 TrueType glyphs, each shown twice in render mode 7, inside six nested transparency groups.
 * - `sharedProfile` fills in an ICCBased space and then in a Separation space whose alternate names the same profile, the second counting within 480 bytes of the colour resolver's bound.
 * - `defaultSpaceForms` fills in an Indexed space over DeviceGray given through a reference and in DeviceGray given by name, under a DefaultGray that only the name counts within the colour resolver's bound for, so that the first fill is drawn in DeviceGray and the second, in a lighter grey, through the DefaultGray.
 * - `editedProviderFlags` shows the same glyph twice from one selection and one program from fontProvider, which edits the font descriptor at its first request.
 * - `editedProviderProgram` shows the same glyph twice from one selection and one program from fontProvider, which replaces the font descriptor at its first request by one that embeds another program.
 * - `editedProviderOrdering` shows the same glyph from two selections of a Type 0 font under a predefined CMap that gives its own CIDSystemInfo, with fontProvider editing the Ordering the descendant's CIDSystemInfo names at its first request, so that the second selection is asked for again with the edited Ordering.
 * - `editedPlainAgain` and `editedSavedAgain` draw a glyph of a TrueType font that fontProvider edits during the call and the content interpreter's font cache reads again, after the font as read before the edit was drawn again through a selection or a restored graphics state; `editedPlain` and `editedSaved` are the same pages without that second draw, controls whose pixels the change does not move.
 * - `maskPageEdge` draws a stripe and a fill through a luminosity mask whose group's BBox is the page box and whose content fills it, on a page whose box ends inside its last column and row.
 * - `editedReleased` draws a glyph of the same font from the graphics state a Q restores after the dropped fonts that states keep released it, which reads it again as edited.
 * - `addedPastListed` shows a glyph of a TrueType font whose Widths names the number past the highest the cross-reference stream lists, which fontProvider adds an object at, and shows it twice more after the content interpreter's font cache reads the font again with that width.
 * - `blendModes` fills a bar under each standard blend mode, alternately at alpha 1 and 0.7, across two stripes and the empty page above them, and fills and strokes a rectangle together under Hue.
 * - `nonIsolatedBlend` draws a non-isolated group at ca 0.6 holding a Multiply fill and a non-isolated group drawn under Screen at ca 0.5 that holds a Difference fill, and an isolated group drawn under Multiply that holds a ColorBurn fill, over two stripes.
 * - `ascii85PastLimit` draws, under a `maxDecodedBytes` of 100, a DeviceGray image of one sample behind ASCIIHexDecode and ASCII85Decode whose ASCII85 data ends in a final group of one byte while the ASCIIHexDecode data runs past 100 bytes of output to an error, which the row read no longer reaches.
 * - `shadings` paints with `sh` an axial shading extended at its start, a radial shading in DeviceCMYK whose circles cross, extended at both ends, a function-based shading under a rotating Matrix, and an axial shading at ca 0.6 under a rotated CTM.
 * - `meshShadings` paints with `sh` a free-form mesh whose vertices take flags 1 and 2, a lattice-form mesh with a Function, a Coons patch with curved sides and a tensor-product patch whose interior points pull its surface.
 * - `shadingPatterns` fills a rectangle through a radial shading pattern with a Matrix, a Background and a BBox, and fills and strokes a path with an axial shading pattern as one object, which draws it in its flat colour.
 * - `tilingPatterns` fills a path through a coloured tiling pattern under a rotating Matrix whose BBox is wider than its steps, strokes a line through an uncoloured one whose steps are not whole pixels, and fills a rectangle at ca 0.6 under Multiply through a coloured pattern whose cell fills with another.
 * - `tintFunctions` fills bars through the tint transforms of a DeviceN space of nine colorants, a sampled function between the samples of two axes, and of three Separation spaces: a sampled function of Order 3 between two samples, a calculator function that leaves its input under its outputs, and an exponential function whose Range names an object the file does not hold.
 * - `inlineImageEnds` paints a bar after each of five inline images whose data ends at an EI no white space precedes or holds one among its samples: gray samples, ASCII base-85 text, Indexed samples whose space is an array, samples in a space the resources name, and an image that writes its width twice.
 * - `indirectPatternFamily` fills a rectangle through an uncoloured tiling pattern in a Pattern space whose family name is an indirect object.
 * - `providedSymbol` shows five glyphs of Symbol, which embeds no program and has no Encoding, from a CFF program fontProvider gives, selected by the names the Symbol encoding of ISO 32000-1:2008, Annex D.5 gives their codes rather than through the program's own built-in encoding.
 * - `nonFiniteOutlines` fills A in three CFF fonts, whose outline has a point no double holds in each, from a charstring whose lines add up past it, a FontMatrix and a seac accent offset, and then clips with each A in render mode 7 and fills the page, so that each glyph is drawn as the box of a font that cannot be drawn.
 * - `damagedStreams` draws a form followed by another keyword in place of endobj, a form whose endobj runs into the header of the next object, and the form that header begins.
 * - `profileCurves` fills in an ICCBased space whose profile has a malformed copyright tag and a parametric curve that takes a power of a negative base, in one whose Gray profile holds RGB TRC tags beside its grayTRC tag, in a Separation space whose type 4 tint transform truncates a base-10 logarithm, and in an ICCBased space whose CMY profile's full ink is not black.
 * - `irregularFonts` shows A in two CFF fonts with faults no outline depends on, a TrueType font that finds A by a post name beside an index that names no string, and a CIDFontType2 font whose CIDToGIDMap refers to null.
 * - `partlyReadFonts` shows A in three TrueType fonts, whose only cmap subtable is a (0, 3) one, whose cmap segments overlap and whose loca table is an entry short, two CFF fonts whose FontFile3 is mislabelled or has no Subtype, a TrueType font whose cmap is damaged, as a box, and AAB in a font whose Widths holds null.
 * - `postNamedGlyph` shows Q and Q_alt of a nonsymbolic TrueType font whose (3, 1) subtable maps Q and whose post table alone names Q_alt.
 *
 * Raise this revision whenever identical input and options produce different pixels, PNG bytes or resampled codes, including when correcting the output.
 */
export const RENDER_REVISION: number = 40;
