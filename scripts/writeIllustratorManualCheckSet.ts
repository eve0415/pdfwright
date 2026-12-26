import type { NativeData, PrivateDataOptions } from '../packages/illustrator/src/container/privateData.ts';
import type { Coordinate, IllustratorDocument } from '../packages/illustrator/src/model/illustratorDocument.ts';

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env } from 'node:process';
import { pathToFileURL } from 'node:url';

import { cmyk, createDocument, loadDocument, mm, pdfDate, pdfName, pt, rect } from '../packages/core/src/index.ts';
import { attachIllustratorData } from '../packages/illustrator/src/attachIllustratorData.ts';
import { attachPrivateData } from '../packages/illustrator/src/container/privateData.ts';
import { firstArtboard } from '../packages/illustrator/src/model/firstArtboard.ts';
import { prepareDocument } from '../packages/illustrator/src/model/prepareDocument.ts';
import { formatNativeNumber } from '../packages/illustrator/src/native/formatNativeNumber.ts';
import { writeNative } from '../packages/illustrator/src/native/writeNative.ts';
import { drawPage } from '../packages/illustrator/src/page/drawPage.ts';
import {
  RAW_BLEND_CODES,
  artboardManualCheckModel,
  attachedPageManualCheckModel,
  blendManualCheckModel,
  compoundManualCheckModel,
  gradientManualCheckModel,
  radialManualCheckModel,
  objectManualCheckModel,
  lockedManualCheckModel,
  manualCheckModel,
  matrixRasterManualCheckModel,
  nonPrintingLayerManualCheckModel,
  openPathManualCheckModel,
  outlinedTextManualCheckModel,
  placedArtworkManualCheckModel,
  processRasterManualCheckModel,
  registrationManualCheckModel,
  strokeManualCheckModel,
} from '../packages/illustrator/src/testing/manualCheckModel.ts';
import { readIllustratorContainer } from '../packages/illustrator/src/testing/readIllustratorPdf.ts';
import { writeIllustratorPdf } from '../packages/illustrator/src/writeIllustratorPdf.ts';
import { encodeZstandardFrame } from '../packages/illustrator/src/zstd/frame.ts';

const FILENAMES = [
  '01-standard.pdf',
  '02-content-size.pdf',
  '04-raw-blocks.pdf',
  '05-top-left.pdf',
  '06-unequal-dates.pdf',
  '07-locked.pdf',
  '08-compound.pdf',
  '09-stroke-styles.pdf',
  '10-open-paths.pdf',
  '11-artboards.pdf',
  '12-process-raster.pdf',
  '13-compatibility-17.ai',
  '14-compatibility-17-spots.ai',
  '15-placed-artwork.pdf',
  '16-outlined-text.pdf',
  '17-attached-page.ai',
  '18-non-printing-layer.ai',
  '19-blend-modes.pdf',
  '20-registration.pdf',
  '21-matrix-rasters.pdf',
  '22-gradients.ai',
  '23-radial.ai',
  '24-objects.ai',
  '25-artboards-17.ai',
] as const;
const CHECKLIST = `# Illustrator 30.8.2 manual check

Every file must open with the artboard in view. For each file, record the initial artboard view and zoom, the result and zoom of View → Fit Artboard in Window, and whether \`app.activeDocument.geometricBounds\` and \`app.activeDocument.artboards.getActiveArtboardIndex()\` return values. Inspect the Layers panel, the Design raster's soft ellipse and horizontal alpha ramp, the White and Primer raster edges, and the Cut, White, Primer and ＣＵＴ spot swatches. Record any warning or changed appearance.

- \`01-standard.pdf\`: Check six editable layers in panel order: Die (outer), Spot shapes, White, Primer 30%, Design, 非表示. Check hidden 非表示, 30% Primer opacity, a 100 × 70 mm artboard with 3 mm bleed, soft edges and the ramp, all four swatches, the initial view, Fit Artboard, and both bounds queries. The die strokes and fill-plus-stroke rectangle should each remain one path.
- \`02-content-size.pdf\`: Check the same six layers, soft edges and ramp, four swatches, initial view, Fit Artboard, and both bounds queries with the frame content-size variant.
- \`04-raw-blocks.pdf\`: Check the same six layers, soft edges and ramp, four swatches, initial view, Fit Artboard, and both bounds queries with raw Zstandard blocks.
- \`05-top-left.pdf\`: Check the same six layers, soft edges and ramp, four swatches, initial view, Fit Artboard, and both bounds queries. Compare artboard size, bleed, and artwork positions with 01.
- \`06-unequal-dates.pdf\`: Record the date-mismatch dialog. For the default keep-editing choice, check the same six layers, soft edges and ramp, four swatches, initial view, Fit Artboard, and both bounds queries. Reopen and choose accept changes; check the imported page's Layers panel, soft edges and ramp, initial view, Fit Artboard, both bounds queries, swatches, and whether the White and Primer plates survive page import.
- \`07-locked.pdf\`: Check padlocks on Locked layer, the path inside Locked object while its layer stays unlocked, and Locked and hidden while its eye is off. Reopen the PDF and check that all three locks survive.
- \`08-compound.pdf\`: This file has its own artwork. Check three layers in panel order: Compound die, Compound fills, Even-odd clip. In Compound die, check that the Cut stroke is one compound path of the rounded outline and the round hole. In Even-odd clip, check that the pale cyan raster shows inside the rounded outline but not inside the round hole, and that the clipping path is one compound path. In Compound fills, check that the left pair of squares fills solid and holds the arch, and that the right pair leaves a square hole. Record the fill rule the Attributes panel shows for the left compound path, the right compound path and the clipping path, and whether the Layers panel names each one Compound Path.
- \`09-stroke-styles.pdf\`: This file has its own artwork, with each stroke style. Check two layers in panel order: Dashes, Joins. In Joins, check that the Stroke panel shows, from left to right, a miter join with limit 10, a round join, a bevel join, and a miter join with limit 2, and that the fourth triangle's apex is beveled while its base corners stay mitered. In Dashes, check that each rectangle shows 4 mm dashes and 3 mm gaps, with butt, round and projecting caps from left to right, and record where the first dash of each rectangle begins, which a 2 mm phase moves along the path. Then save the file as a PDF with Preserve Illustrator Editing Capabilities and name that save as \`strokeSample\` in the export manifest.
- \`10-open-paths.pdf\`: This file has its own artwork, written with open subpaths. Check three layers in panel order: Open clip, Open fills, Open strokes. In Open strokes, check that each chevron is an open path with two ends, and that the Stroke panel shows, from left to right, butt caps with a miter join, round caps with a round join, and projecting caps with a bevel join. In Open fills, check that both paths are open, each a bottom and a right side with no segment along the diagonal from its upper right corner back to its lower left one, that the orange fill still covers the triangle that diagonal closes, and that the right path's black stroke runs along the bottom and right sides only. In Open clip, check that the clipping path is open, missing its left side, and that the cyan rectangle shows only inside the clipping path's rectangle. Then save the file as a PDF with Preserve Illustrator Editing Capabilities and name that save as \`openPathSample\` in the export manifest.
- \`11-artboards.pdf\`: This file has its own artwork, written with three artboards. If Illustrator asks which pages to import, it has not taken the native data. Check that the Artboards panel lists Front, Back and 帯 ラベル in that order, at 100 × 70 mm, 60 × 50 mm and 80 × 30 mm, with Back 120 mm right of Front's left edge and 30 mm below its bottom edge and 帯 ラベル 10 mm left of Front's left edge and 90 mm above its bottom edge, and that Front is the active artboard. Check two layers in panel order: Frames, Fills. On each artboard, check a black frame 5 mm inside its edges and one filled rectangle in its lower left: cyan on Front, magenta on Back and yellow on 帯 ラベル, each 15, 25 and 35 mm wide. Record each artboard's ruler origin. Then save the file as a PDF with Preserve Illustrator Editing Capabilities and name that save as \`artboardSample\` in the export manifest.
- \`12-process-raster.pdf\`: This file has its own artwork, written with rasters that tint a process swatch. Check five layers in panel order: Cut line, Ramp, デザイン, 白, プライマー. The ramp runs from no ink on the left to full black on the right. With デザイン hidden, 白 is a solid black disc with a soft edge on a transparent background, not a white one, and プライマー is the same disc at 30%. The Swatches panel holds C=0 M=0 Y=0 K=100 as a process colour and no spot called Black. Save a copy with Preserve Illustrator Editing Capabilities and reopen it: all of this stays the same.
- \`13-compatibility-17.ai\`: The artwork of 12 in the native form of compatibility 17. It must open as editable layers without the dialog that offers to import the visible page. Make every check of 12, then save a copy as an Illustrator file at Illustrator CC compatibility and reopen it: all of this stays the same. If only the visible page opens, the container or the header is refused; if the plates are inverted, the sample polarity is wrong.
- \`14-compatibility-17-spots.ai\`: The artwork of 01 in the native form of compatibility 17. Make every check of 01, and check that the White and Primer plates are full tint inside their soft edges and empty outside.
- \`15-placed-artwork.pdf\`: This file has its own artwork, four copies of one generated PDF page converted to editable items and written with \`writeIllustratorPdf\`. Check one layer, Placed artwork, holding four clip groups in the Layers panel, each clipped by an octagon, the lower right copy turned a quarter anticlockwise. In each copy, check a raster whose cyan rises to the right and whose magenta rises downward in the upright copies, shown only inside its square clipping path; a square filled with the spot swatch 特色, which the Swatches panel lists once as a spot colour; a group at 50% opacity in the Transparency panel holding a magenta square and a yellow square that covers it where they overlap, since the group fades as a whole; and a black bar whose Attributes panel shows Overprint Fill. In the turned copy, check that the raster and the clipping path turn with the rest of the artwork.
- \`16-outlined-text.pdf\`: This file has its own artwork, four text labels outlined with \`outlineText\` from two generated fonts, one TrueType and one CFF, and a generated PDF page of text in those fonts converted with \`convertPageToItems\`, written with \`writeIllustratorPdf\`. Check two layers in panel order: Converted text, Outlined text. Outlined text holds four groups in the Layers panel, each holding one path for each glyph. In the upper left group, in black, check from left to right a ring whose hole shows the artboard through it, an equals sign of two bars, a tall bar with a small square below it and another above it, and after a gap a narrow bar; the two small squares are listed below the tall bar in the Layers panel, since they are drawn before it. The upper right group is a black square with a square hole whose bottom side bows downward. The lower left group is the ring and the equals sign stroked in magenta at 1 pt with no fill, each contour of the ring stroked. The lower right group is the ring and the narrow bar in cyan, turned a quarter anticlockwise so that they read upward. Check that the Layers panel names each ring, each square with a hole and each equals sign Compound Path, that the Attributes panel shows the non-zero winding fill rule for them, and that each hole stays empty. Converted text holds one clip group along the top of the artboard, clipped by a rectangle, holding no group around its glyphs: from left to right a tall bar, a ring and an equals sign, each filled black and stroked cyan at 1 pt as one path; a magenta square with a square hole whose bottom side bows downward; and a clip group whose clipping path is a ring, holding a yellow rectangle that shows only inside the ring's band, its hole showing the artboard. In Converted text, check that the Layers panel names the stroked ring, the equals sign, the square with a hole and the clipping ring Compound Path, and that each hole stays empty.
- \`17-attached-page.ai\`: This file has its own artwork, a page drawn by \`@pdfwright/core\` at PDF 1.7 with no optional content, to which \`attachIllustratorData\` attached the native copy of the same artwork. It must open with no dialog offering to import the page and no date-mismatch dialog. Check two layers in panel order, Attached cut line and Attached artwork, names the drawn page does not hold, so they can only come from the native copy. Check that the artboard is 100 × 70 mm and that each shape lies where the drawn page shows it, comparing with the file in a PDF viewer: an orange rectangle in the lower left, a raster of four squares, cyan, magenta, yellow and black, on the right, and a frame 5 mm inside the artboard's edges. Check that the Swatches panel lists Cut as a spot colour. Save a copy with Preserve Illustrator Editing Capabilities and reopen it: all of this stays the same. If the page is imported instead, record it; at PDF 1.7 that leaves open whether the version or the container is the cause, since the only files of this container Illustrator has opened are PDF 1.5.
- \`18-non-printing-layer.ai\`: This file has its own artwork, four unlabelled rectangles, told apart by colour and position, that \`@pdfwright/core\` drew on a page with no optional content, to which \`attachIllustratorData\` attached the native copy, as for 17. It must open with no dialog offering to import the page. Check four layers in panel order: \`Prints\`, \`Does not print\`, \`Hidden\` and \`Hidden, prints\`. \`Prints\` holds a black rectangle on the left and \`Does not print\` a yellow one beside it; \`Hidden\` and \`Hidden, prints\` have their eyes off and, once shown, hold a cyan and a magenta rectangle to the right. Check that the Layers panel names \`Does not print\` in italics, that its Layer Options show Print cleared and Show set, and that the Layer Options of the other three show Print set; \`Hidden, prints\` was given as not printing, and its native copy records it as printing because it is hidden. Save a copy with Preserve Illustrator Editing Capabilities and read it with \`readIllustratorPdf\`: the four layers must keep the same shown and printing flags, and a refusal of that read is the finding to report. Record that copy's \`%AI5_OpenViewLayers\`, \`%%DocumentProcessColors\` and \`%%BoundingBox\` lines.
- \`19-blend-modes.pdf\`: This file has its own artwork, a 4 by 4 grid of magenta squares, each a group on a layer of its own over an orange and a blue stripe, and a clipping group above the grid. Check eighteen layers in panel order: \`Clipped Multiply 50%\`, then the layers of the grid from \`15 Luminosity\` down to \`0 Normal\`, then \`Backdrop\`. Select each square's group and record the blend mode and opacity the Transparency panel shows. Codes 0, 1, 3, 7 and 15 must show Normal, Multiply, Overlay, Color Burn and Luminosity at 100%; codes 2, 6, 10, 11, 12, 13 and 14 should show Screen, Color Dodge, Difference, Exclusion, Hue, Saturation and Color, and are recorded either way. For \`4 raw\`, \`5 raw\`, \`8 raw\` and \`9 raw\`, record which of Darken, Lighten, Hard Light and Soft Light each shows: their codes are written only in the native copy, so on the visible page, and in a viewer, those four squares are drawn under Normal at 99.6%, 99.7%, 99.8% and 99.9% opacity. In \`Clipped Multiply 50%\`, check that the clipping path shows Normal at 100% in the Transparency panel, that the group inside the clip group shows Multiply at 50%, and that the magenta rectangle stays clipped to the clipping path's rectangle. Then save a copy with Preserve Illustrator Editing Capabilities and keep it.
- \`20-registration.pdf\`: This file has its own artwork: on a 100 × 70 mm artboard, the layer \`Spot\` holds a rectangle filled with the spot \`特色\` over the left half, and the layer \`Registration\` above it holds crop marks at the four corners stroked in registration at 0.25 pt and 100 %, a square filled in registration at 30 % lying half over the spot rectangle, and a square stroked in registration at 1 pt and 100 %, all under the registration name \`[Registration]\`. Check that the Swatches panel lists one registration swatch, record the name Illustrator shows for it, and check that no second swatch named \`[Registration]\` appears; if one does, record it, since the name written for registration then needs revisiting for that language. Select the 30 % square and check that the Color panel shows the registration swatch at 30 %. In Separations Preview, check that the crop marks and both squares show on Cyan, Magenta, Yellow, Black and 特色, the half of the 30 % square outside the spot rectangle and the marks on the right included. Then save a copy with Preserve Illustrator Editing Capabilities and read it with \`readIllustratorPdf\`: the paths must keep the same paints, and a refusal of that read is the finding to report.
- \`21-matrix-rasters.pdf\`: This file has its own artwork: on a 400 × 250 pt artboard, the layer \`Matrices\` holds six rasters of 3 × 2 pixels, each with a cyan top-left pixel, a magenta top-right one, a yellow bottom-left one and a black bottom-right one, white between them, and a spot plate of \`特色\` whose two rows each ramp from no ink on the left to full tint on the right; above each, a black square marks where its top-left corner must land. Measured in points from the artboard's lower-left corner: the upright raster at the top left lies between x 30 and 90 and y 170 and 194, with cyan at its upper left, magenta upper right, yellow lower left and black lower right, its top-left corner at (30, 194); the mirrored one beside it, between x 150 and 210, shows cyan at its upper right, magenta upper left, yellow lower right and black lower left, its top-left corner at (210, 194); the one turned a quarter anticlockwise, between x 266 and 290 and y 150 and 210, shows cyan at its lower left, magenta upper left, yellow lower right and black upper right, its top-left corner at (266, 150); the one turned a quarter clockwise, between x 330 and 354, shows cyan at its upper right, magenta lower right, yellow upper left and black lower left, its top-left corner at (354, 210); the one turned 30 degrees anticlockwise, its bottom-left corner at (60, 40), shows cyan at its top-left corner, at (48, 60.78), magenta at its highest corner, black at its rightmost and yellow at its lowest; the skewed one, its bottom edge from x 170 to 230 at y 50 and its top edge from x 186 to 246 at y 74, shows cyan upper left, magenta upper right, yellow lower left and black lower right, its top-left corner at (186, 74); and the spot plate, turned 30 degrees anticlockwise from its bottom-left corner at (280, 30), shows no ink along its left edge, whose top lies at (264, 57.71), and full tint along its right edge. Check that each corner lies in its black square and shows the colour named, that the Links or the Properties panel reports each raster as embedded and shows its rotation, and that the Swatches panel lists \`特色\` as a spot colour. Then save a copy with Preserve Illustrator Editing Capabilities and read it with \`readIllustratorPdf\`: the mirrored, turned and skewed rasters must read back with the same matrices and the upright one with the same bounds, and a refusal of that read or a raster left out is the finding to report.
- \`22-gradients.ai\`: This file has its own artwork, a 400 × 300 pt page drawn by \`@pdfwright/core\`, which cannot paint a gradient: the page shows no gradients, only a black outline of each gradient-filled shape, with a filled square on the start of its ramp and a hollow one on its end, and \`attachIllustratorData\` attached the native copy with the gradients, as for 17. It must open with no dialog offering to import the page. Measured in points from the artboard's lower-left corner, the layer \`Gradients\` holds eight paths in three rows. Top row: a rectangle from x 20 to 120 and y 200 to 260 filled with \`Cyan to black\`, cyan at 0 % to black at 100 %, at 0°, its ramp from (40, 230) to (100, 230), 20 % inside each side; a shape from x 150 to 250 whose top is a curve, filled with the same \`Cyan to black\` at 30°, its ramp from (170, 190) to (221.9615, 220); and a rectangle from x 280 to 380 filled with \`Yellow to cyan\`, yellow to cyan, pointing down and to the left at about −148°, its ramp from (370, 255) to (290, 205). Middle row, y 100 to 160, each ramp running at 0° from the left edge to the right: \`Three stops\`, white at 0 %, magenta at 30 % and black at 100 %, with the midpoint between white and magenta at 20 % and the one between magenta and black at 80 %; \`Gold to white\`, the spot \`Gold\` at 30 % tint to white; and \`Sky to yellow\`, the spot \`Sky\`, whose alternate is RGB, at 100 % to process yellow. Bottom row, y 20 to 80: a rectangle from x 20 to 120 with an unnamed gradient from magenta at the bottom to yellow at the top, at 90°, and an open path from (150, 20) to (250, 20) to (200, 80) filled with \`Open path\`, black to cyan, from (150, 50) to (250, 50). Select each object and check that it is one path whose Gradient panel shows a Linear gradient with the angle, stop locations, colours, tints and midpoints given here: the asymmetric midpoints of \`Three stops\` show which stop's line carries a span's midpoint, and \`Gold\` at 30 % shows whether the tint is written as the tint or as its complement. Check the ramp ends along the direction of the gradient against the squares. The position across the ramp is arbitrary. Record the definition names and whether Illustrator adds printing steps on save. The reader refuses those steps.
- \`23-radial.ai\`: Check two circular gradients named Farbverlauf and Farbverlauf 2. The rectangle runs from cyan to black over 35 pt. The curved path runs from magenta to yellow over 48 pt at 65 % opacity with a 30 % midpoint. Check the centre at (180, 52.5) on the curve bounds. The page marks both centres and radii.
- \`24-objects.ai\`: Check that both layers named Art are independently editable. The lower one holds four opaque steps from black to white below four fading Sky tints with an RGB alternate above. Check Multiply at 70 % on Sky and Screen at 40 % on the upper layer's magenta compound frame. The page shows the outlines.
- \`25-artboards-17.ai\`: The artwork of 11 in the native form of compatibility 17. It must open as editable layers without the dialog that offers to import pages. Make every check of 11 but its save, then save a copy as an Illustrator file at Illustrator CC compatibility and record any warning.
`;

/** Re-encodes the native data as a single-segment Zstandard frame that declares its 4-byte content size (RFC 8878, 3.1.1.1.1 and 3.1.1.1.4). */
export const contentSizeFrame = (native: Uint8Array): Uint8Array => {
  const frame = encodeZstandardFrame(native);
  const output = new Uint8Array(frame.length + 3);
  output.set(frame.subarray(0, 4));
  output[4] = 0xa0;
  new DataView(output.buffer).setUint32(5, native.length, true);
  output.set(frame.subarray(6), 9);
  return output;
};
const coordinate = (value: Coordinate): number => (typeof value === 'number' ? value : Number(value.numerator) / Number(value.denominator));

const makePdf = (model: IllustratorDocument, native: NativeData, options: PrivateDataOptions): Uint8Array => {
  const document = createDocument();
  const pages = drawPage(document, model, prepareDocument(model));
  attachPrivateData(document, pages, { native, lastModified: model.lastModified, options });
  return document.save().toBytes();
};

// Attaches the native copy of the model to a page another writer drew and saves the file in full.
const attachedTo = (pdf: Uint8Array, model: IllustratorDocument): Uint8Array => {
  const document = loadDocument(pdf);
  const { digest } = attachIllustratorData(document, model);
  // ISO 32000-1:2008, 14.4: the first string stays the source's, and the second changes with the update.
  const id = document.structure.trailer.get(pdfName('ID').bytes);
  const [first] = id?.kind === 'array' ? id.items : [];
  return document.save({ mode: 'full', fileIdentifier: [first?.kind === 'string' ? first.bytes : digest, digest] }).toBytes();
};

// A page another writer drew: core's own drawing of the artwork, with no optional content, to which the native copy is attached and saved in full.
const attachedPage = (model: IllustratorDocument): Uint8Array => {
  const page = createDocument();
  const cut = page.separation({ name: new TextEncoder().encode('Cut'), alternate: cmyk(0, 1, 0, 0) });
  const raster = page.image({
    width: 2,
    height: 2,
    colorSpace: 'DeviceCMYK',
    bitsPerComponent: 8,
    samples: Uint8Array.of(255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255),
  });
  page.addPage({ mediaBox: rect(pt(0), pt(0), mm(100), mm(70)) }).draw(content => {
    content.fillColor(cmyk(0, 0.6, 1, 0));
    content.path(path => path.rect(mm(10), mm(10), mm(40), mm(30)));
    content.fill('nonzero');
    content.image(raster, [mm(30), 0, 0, mm(30), mm(60), mm(15)]);
    content.strokeColor(cut, 1);
    content.lineWidth(mm(0.5));
    content.path(path => path.rect(mm(5), mm(5), mm(90), mm(60)));
    content.stroke();
  });
  return attachedTo(page.save().toBytes(), model);
};

// Core's drawing of the four rectangles of the non-printing layer check, hidden ones included, with the native copy attached and saved in full. The rectangles carry no labels: core draws text only in an embedded font, and the generated fonts in testing/labelFonts.ts hold no glyphs for the layer names, so the checklist tells the rectangles apart by colour and position.
const nonPrintingLayerPage = (model: IllustratorDocument): Uint8Array => {
  const page = createDocument();
  const rectangles = [
    { left: 6, color: cmyk(0, 0, 0, 1) },
    { left: 30, color: cmyk(0, 0, 1, 0) },
    { left: 54, color: cmyk(1, 0, 0, 0) },
    { left: 78, color: cmyk(0, 1, 0, 0) },
  ];
  page.addPage({ mediaBox: rect(pt(0), pt(0), mm(100), mm(70)) }).draw(content => {
    for (const { left, color } of rectangles) {
      content.fillColor(color);
      content.path(path => path.rect(mm(left), mm(10), mm(18), mm(50)));
      content.fill('nonzero');
    }
  });
  return attachedTo(page.save().toBytes(), model);
};

// Draw the outlines and mark the ends along each ramp on the reference page.
const referencePage = (model: IllustratorDocument): Uint8Array => {
  const page = createDocument();
  const artboard = firstArtboard(model);
  const items = model.layers.flatMap(layer => layer.items);
  page.addPage({ mediaBox: rect(pt(0), pt(0), pt(coordinate(artboard.width)), pt(coordinate(artboard.height))) }).draw(content => {
    content.strokeColor(cmyk(0, 0, 0, 1));
    content.fillColor(cmyk(0, 0, 0, 1));
    content.lineWidth(0.5);
    for (const item of items) {
      if (item.kind === 'raster' && item.bounds !== undefined) {
        const { x, y, width, height } = item.bounds;
        content.path(outline => outline.rect(coordinate(x), coordinate(y), coordinate(width), coordinate(height)));
        content.stroke();
      }
      if (item.kind !== 'path') {
        continue;
      }
      for (const subpath of item.geometry.subpaths) {
        content.path(outline => {
          outline.moveTo(coordinate(subpath.start[0]), coordinate(subpath.start[1]));
          for (const segment of subpath.segments) {
            if (segment.kind === 'line') {
              outline.lineTo(coordinate(segment.to[0]), coordinate(segment.to[1]));
            } else if (segment.kind === 'curve') {
              const [x1, y1, x2, y2, x, y] = [...segment.control1, ...segment.control2, ...segment.to].map(coordinate);
              outline.curveTo(x1 ?? 0, y1 ?? 0, x2 ?? 0, y2 ?? 0, x ?? 0, y ?? 0);
            }
          }
          return subpath.closed === false ? outline : outline.close();
        });
        content.stroke();
      }
      if (item.fill?.paint.kind !== 'gradient') {
        continue;
      }
      const { shape } = item.fill.paint.gradient;
      const start = shape.kind === 'linear' ? shape.start : shape.center;
      const end = shape.kind === 'linear' ? shape.end : ([coordinate(shape.center[0]) + coordinate(shape.radius), shape.center[1]] as const);
      content.path(square => square.rect(coordinate(start[0]) - 2, coordinate(start[1]) - 2, 4, 4));
      content.fill('nonzero');
      content.path(square => square.rect(coordinate(end[0]) - 2, coordinate(end[1]) - 2, 4, 4));
      content.stroke();
    }
  });
  return attachedTo(page.save().toBytes(), model);
};

const marker = (text: string): Buffer => Buffer.from(text);
const requireIndex = (bytes: Buffer, text: string, start = 0): number => {
  const index = bytes.indexOf(text, start);
  if (index === -1) {
    throw new Error(`diagnostic marker is absent: ${text}`);
  }
  return index;
};
const blockThrough = (bytes: Buffer, [startText, endText]: readonly [string, string], after = 0): Buffer => {
  const start = requireIndex(bytes, startText, after);
  const end = requireIndex(bytes, endText, start) + Buffer.byteLength(endText);
  return bytes.subarray(start, end);
};
const replaceOnce = (bytes: Buffer, oldBytes: Uint8Array, newBytes: Uint8Array): Buffer => {
  const start = bytes.indexOf(oldBytes);
  if (start === -1) {
    throw new Error('diagnostic replacement target is absent');
  }
  return Buffer.concat([bytes.subarray(0, start), newBytes, bytes.subarray(start + oldBytes.length)]);
};
const insertBefore = (bytes: Buffer, target: string, addition: Uint8Array): Buffer =>
  replaceOnce(bytes, marker(target), Buffer.concat([addition, marker(target)]));
const insertAfter = (bytes: Buffer, target: string, addition: Uint8Array): Buffer =>
  replaceOnce(bytes, marker(target), Buffer.concat([marker(target), addition]));
const artboardSpan = (bytes: Buffer): Buffer => {
  const endMarker = '%_; (ArtboardArray) ,\r';
  const end = requireIndex(bytes, endMarker) + Buffer.byteLength(endMarker);
  const start = bytes.lastIndexOf('%_/Array :\r', end);
  if (start === -1) {
    throw new Error('artboard array is absent');
  }
  return bytes.subarray(start, end);
};
const nativeData = (bytes: Buffer): NativeData => ({ bytes, metaDataLength: requireIndex(bytes, '%%EndComments\r') + Buffer.byteLength('%%EndComments\r') });

// The blend-mode artwork with each code whose mode is not confirmed written into its group's trailer in the native copy, in place of the opacity that marks the group there; the page keeps those groups under Normal at that opacity.
const blendModesPdf = (): Uint8Array => {
  const model = blendManualCheckModel();
  let native: Buffer = Buffer.from(writeNative(model).bytes);
  for (const [code, opacity] of RAW_BLEND_CODES) {
    native = replaceOnce(native, marker(`U\r0 ${formatNativeNumber(opacity)} 0 0 0 Xy\r`), marker(`U\r${String(code)} 1 0 0 0 Xy\r`));
  }
  return makePdf(model, nativeData(native), { compression: 'zstandard' });
};

/** Whether the target is the root or a path below it, compared by path segment so that a sibling whose name starts with the root's name is outside. */
export const isInsideDirectory = (root: string, target: string): boolean => {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** Writes the Illustrator open-test candidates and their checklist to an external directory. */
export const writeManualCheckSet = async (directory: string): Promise<ReadonlyArray<string>> => {
  const destination = path.resolve(directory);
  const repository = path.resolve(import.meta.dirname, '..');
  if (isInsideDirectory(repository, destination)) {
    throw new Error('manual-check output must be outside the repository');
  }
  await mkdir(destination, { recursive: true });
  const model = manualCheckModel();
  const native = writeNative(model);
  const standard = writeIllustratorPdf(model);
  const contentSize = makePdf(model, native, { compression: 'zstandard', frameOverride: contentSizeFrame(native.bytes) });
  const rawBlocks = writeIllustratorPdf(model, { compression: 'zstandard-raw-blocks' });
  const topLeft = writeIllustratorPdf(model, { nativeOrigin: 'artboard-top-left' });
  const changed = loadDocument(standard);
  changed.page(0).setLastModified(pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 1, second: 0, offset: 'Z' }));
  const unequal = changed.save({ mode: 'incremental' }).toBytes();
  const outputs = [
    standard,
    contentSize,
    rawBlocks,
    topLeft,
    unequal,
    writeIllustratorPdf(lockedManualCheckModel()),
    writeIllustratorPdf(compoundManualCheckModel()),
    writeIllustratorPdf(strokeManualCheckModel()),
    writeIllustratorPdf(openPathManualCheckModel()),
    writeIllustratorPdf(artboardManualCheckModel()),
    writeIllustratorPdf(processRasterManualCheckModel()),
    writeIllustratorPdf(processRasterManualCheckModel(), { compatibility: 'illustrator-17' }),
    writeIllustratorPdf(model, { compatibility: 'illustrator-17' }),
    writeIllustratorPdf(placedArtworkManualCheckModel()),
    writeIllustratorPdf(outlinedTextManualCheckModel()),
    attachedPage(attachedPageManualCheckModel()),
    nonPrintingLayerPage(nonPrintingLayerManualCheckModel()),
    blendModesPdf(),
    writeIllustratorPdf(registrationManualCheckModel()),
    writeIllustratorPdf(matrixRasterManualCheckModel()),
    referencePage(gradientManualCheckModel()),
    referencePage(radialManualCheckModel()),
    referencePage(objectManualCheckModel()),
    writeIllustratorPdf(artboardManualCheckModel(), { compatibility: 'illustrator-17' }),
  ];
  await Promise.all(
    FILENAMES.map(async (filename, index) => {
      const bytes = outputs[index];
      if (bytes === undefined) {
        throw new Error('manual-check output is missing');
      }
      await writeFile(path.join(destination, filename), bytes);
    }),
  );
  await writeFile(path.join(destination, 'CHECKLIST.md'), CHECKLIST);
  return FILENAMES;
};

const indirectIllustrator = (bytes: Uint8Array): Uint8Array => {
  const loaded = loadDocument(bytes);
  const page = loaded.page(0);
  const pageObject = loaded.get(page.reference);
  if (pageObject.kind !== 'dictionary') {
    throw new Error('diagnostic page dictionary is missing');
  }
  const pieceInfo = pageObject.entries.get(pdfName('PieceInfo').bytes);
  if (pieceInfo?.kind !== 'dictionary') {
    throw new Error('diagnostic PieceInfo is missing');
  }
  const illustrator = pieceInfo.entries.get(pdfName('Illustrator').bytes);
  if (illustrator?.kind !== 'dictionary') {
    throw new Error('diagnostic Illustrator data is missing');
  }
  pieceInfo.entries.set(pdfName('Illustrator').bytes, loaded.object(illustrator));
  pageObject.entries.set(pdfName('PieceInfo').bytes, pieceInfo);
  loaded.set(page.reference, pageObject);
  return loaded.save({ mode: 'full' }).toBytes();
};

const diagnosticNames = [
  'diagnostic-01-plugin-groups.pdf',
  'diagnostic-02-art-styles.pdf',
  'diagnostic-03-art-style-list.pdf',
  'diagnostic-04-symbol-list.pdf',
  'diagnostic-05-registration.pdf',
  'diagnostic-06-text-document.pdf',
  'diagnostic-07-document-data.pdf',
  'diagnostic-08-creator.pdf',
  'diagnostic-09-indirect-dictionary.pdf',
] as const;

/** Writes cumulative local-only transplants from a supplied Illustrator export. */
export const writeDiagnosticLadder = async (directory: string, relativeExport: string): Promise<ReadonlyArray<string>> => {
  const exportsDirectory = env['PDFWRIGHT_ADOBE_EXPORTS_DIR'];
  if (exportsDirectory === undefined) {
    throw new Error('PDFWRIGHT_ADOBE_EXPORTS_DIR is required for diagnostic transplants');
  }
  const root = path.resolve(exportsDirectory);
  const sourcePath = path.resolve(root, relativeExport);
  if (!sourcePath.startsWith(`${root}${path.sep}`)) {
    throw new Error('diagnostic export must be inside PDFWRIGHT_ADOBE_EXPORTS_DIR');
  }
  const destination = path.resolve(directory);
  const repository = path.resolve(import.meta.dirname, '..');
  if (isInsideDirectory(repository, destination)) {
    throw new Error('diagnostic output must be outside the repository');
  }
  await mkdir(destination, { recursive: true });
  const model = manualCheckModel();
  const base = Buffer.from(writeNative(model).bytes);
  const source = Buffer.from(readIllustratorContainer(await readFile(sourcePath)).native);
  const nonPrinting: Array<Buffer> = [];
  let search = requireIndex(source, '%%BeginSetup\r');
  for (let index = 0; index < 4; index++) {
    const block = blockThrough(source, ['%AI5_Begin_NonPrinting\r', '%AI5_End_NonPrinting--\r'], search);
    nonPrinting.push(block);
    search = source.indexOf(block, search) + block.length;
  }
  const outputs: Array<Uint8Array> = [];
  let current: Buffer = base;
  const add = (next: Buffer): void => {
    current = next;
    outputs.push(makePdf(model, nativeData(current), { compression: 'zstandard' }));
  };
  const [plugins, artStyles, styleList, symbolList] = nonPrinting;
  if (plugins === undefined || artStyles === undefined || styleList === undefined || symbolList === undefined) {
    throw new Error('diagnostic Setup blocks are missing');
  }
  add(insertBefore(current, '%AI5_BeginPalette\r', plugins));
  add(insertBefore(current, '%AI5_BeginPalette\r', artStyles));
  add(insertBefore(current, '%AI9_BeginDocumentData\r', styleList));
  add(insertBefore(current, '%AI9_BeginDocumentData\r', symbolList));
  const registration = blockThrough(source, ['1 1 1 1 (', 'Pc\r'], requireIndex(source, '%AI5_BeginPalette\r'));
  const registrationComment = blockThrough(source, ['%%CMYKProcessColor:', '\r']);
  add(insertAfter(insertBefore(current, '%AI3_Cropmarks:', registrationComment), '0 0 Pb\r', registration));
  const textDocument = blockThrough(source, ['%AI11_BeginTextDocument\r', '%AI11_EndTextDocument\r']);
  const artboard = firstArtboard(model);
  const rulerX = Math.floor(8191.5 - coordinate(artboard.width) / 2);
  const height = coordinate(artboard.height);
  const rulerY = Math.floor(8191.5 - height / 2) + height;
  const textDocumentString = textDocument.toString('utf8');
  if (!Buffer.from(textDocumentString).equals(textDocument)) {
    throw new Error('diagnostic text document is not UTF-8 safe to splice');
  }
  const revisedText = Buffer.from(
    textDocumentString.replace(/\d+(?:\.\d+)? \d+(?:\.\d+)? \/RulerOrigin ,/u, `${formatNativeNumber(rulerX)} ${formatNativeNumber(rulerY)} /RulerOrigin ,`),
  );
  add(insertBefore(current, '%%EndSetup\r', revisedText));
  const sourceData = blockThrough(source, ['%AI9_BeginDocumentData\r', '%AI9_EndDocumentData\r']);
  const generatedData = blockThrough(base, ['%AI9_BeginDocumentData\r', '%AI9_EndDocumentData\r']);
  const arrayEnd = requireIndex(base, '%_; (ArtboardArray) ,\r') + Buffer.byteLength('%_; (ArtboardArray) ,\r');
  const recorded = requireIndex(base, '%_; /Recorded ,\r', arrayEnd);
  const bleed = base.subarray(arrayEnd, recorded);
  const revisedData = replaceOnce(sourceData, artboardSpan(sourceData), Buffer.concat([artboardSpan(base), bleed]));
  add(replaceOnce(current, generatedData, revisedData));
  const creator = blockThrough(source, ['%%Creator:', '\r']);
  add(replaceOnce(current, marker('%%Creator: @pdfwright/illustrator\r'), creator));
  const direct = makePdf(model, nativeData(current), { compression: 'zstandard' });
  outputs.push(indirectIllustrator(direct));
  await Promise.all(
    diagnosticNames.map(async (filename, index) => {
      const bytes = outputs[index];
      if (bytes === undefined) {
        throw new Error('diagnostic output is missing');
      }
      await writeFile(path.join(destination, filename), bytes);
    }),
  );
  await writeFile(
    path.join(destination, 'DIAGNOSTICS.md'),
    '# Illustrator diagnostic variants\n\nEach file adds the named structure to the preceding variant. The first file that restores editable layers identifies the added structure.\n',
  );
  return diagnosticNames;
};

const [, invokedFile, destination, flag, exportFile] = process.argv;
if (invokedFile !== undefined && import.meta.url === pathToFileURL(invokedFile).href) {
  if (destination === undefined) {
    throw new Error('provide an output directory outside the repository');
  }
  await writeManualCheckSet(destination);
  if (flag !== undefined) {
    if (flag !== '--transplant-from' || exportFile === undefined) {
      throw new Error('use --transplant-from with a relative export path');
    }
    await writeDiagnosticLadder(destination, exportFile);
  }
  process.stdout.write(`${path.resolve(destination)}\n`);
}
