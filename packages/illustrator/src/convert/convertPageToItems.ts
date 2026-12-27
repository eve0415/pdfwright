import type { PathGeometry } from '../model/illustratorDocument.ts';
import type { ConvertSettings } from './convertOptions.ts';
import type { ConvertPageToItemsOptions, PageItems } from './pageItems.ts';
import type { LoadedDocument } from '@pdfwright/core';

import { createBudget } from '@pdfwright/core';
import { walkGeometry } from '@pdfwright/core/inspect';

import { requireLoaded, requirePageIndex } from '../error/optionChecks.ts';
import { ItemPoints } from '../geometry/itemPoints.ts';
import { compose } from '../geometry/transform.ts';

import { convertSettings } from './convertOptions.ts';
import { leavesBox } from './outlineBounds.ts';
import { ImageReads } from './pageImages.ts';
import { PageReader } from './pageReader.ts';
import { place } from './placeDraws.ts';

/**
 * Converts the paths, text, clips and images of a zero-based page to Illustrator items, once for each placement, reading the page once with `walkGeometry`.
 * Each placement gives one clipping group of its `clip` holding the page's converted paints, with the page box as a clipping group inside it where the outline leaves the box; clipping paths become nested clipping groups outermost first, a transparency group drawn at an alpha below 1 or in a blend mode other than Normal, or isolated around what overprints or blends, a group, and a paint at an alpha constant below 1 or in such a blend mode a group holding it alone, or a fill and the stroke its operator paints at the same constant in one group (11.7.4.4).
 * Text is converted to outlines, read with `walkGeometry`'s `glyphOutlines: 'read'` from the program `renderPage` draws each glyph from: each glyph with a contour becomes one path, in content order, among the items of the container its paint is in, its outline mapped to the page by the glyph's matrix, every subpath closed, filled by the nonzero winding number rule (ISO 32000-1:2008, 9.2.3) with its quadratic curves kept. Text in render modes 0, 2, 4 and 6 is filled and in modes 1, 2, 5 and 6 stroked (9.3.6, Table 106), modes 2 and 6 giving one path with both for each glyph, under the rules for the colour and the stroke of a path, the pen in user space (8.4.3.2). The clip text in modes 4 to 7 adds becomes a clipping group of every glyph's outline as one path clipped by the nonzero rule, as `renderPage` reads it, written as a compound clip where it has several subpaths. A Type 3 glyph's procedure gives paints of its own (9.6.5), which convert as any other.
 * Colours in DeviceCMYK and four-component ICCBased spaces become process colours of their components, DeviceGray the process colour `0 0 0 1−g` (ISO 32000-1:2008, 10.3.3), and Separation spaces whose alternate is DeviceCMYK or DeviceGray spots named by `readColorantName`, with the colorant's bytes as `nameBytes` where they are not the name in UTF-8, and the alternate at tint 1.0 as the spot's alternate. A colour that keeps its components but changes what defines them is converted and counted in `approximated`; whatever else cannot be written exactly is left out and counted in `refused`, never approximated silently.
 * An axial shading, or a radial one between circles around one centre, that `sh` paints or that fills a path or text as a shading pattern (8.7.4) becomes a linear or radial gradient, in stops between which its colours run evenly within a quarter of an 8-bit level of its functions, two at one offset where they jump; a calculator function (7.10.5), whose jumps are not known, is read at 257 places between two breaks and wherever halving the way between them shows a bend. The gradient fills the path itself where that has one subpath and the shading, with its Extend and BBox, covers it, and else a path of its own inside a clipping group of the path; a radial one always does, since the writer needs a path centred on it.
 * Each image XObject an image or image mask paint draws is read once with `LoadedDocument.imageRows`, with its soft mask, and unpacked once to 8-bit planes, however many paints and placements draw it: 1, 2, 4 and 8-bit samples through their Decode array (8.9.5.2), Indexed codes through their lookup table (8.6.6.3), and an image mask as the alpha of a raster of its paint's colour (8.9.6.2). It becomes a raster wherever the paint's matrix and the placement draw it upright, turned by a quarter turn or mirrored, with its samples permuted once for each of those eight ways and each placement drawing it one way sharing the same arrays. A DeviceCMYK image gives CMYK samples, a four-component ICCBased image its components, and a Separation image, whose tint transform is read through one `createPdfFunctionReader` for the call, once for each object it is read from or each colour space object it is a direct value in, and evaluated once at each level the samples of the images using it hold, the ink amounts of a spot. Data that is damaged or that the reader does not decode is refused as `image-data`, not thrown.
 * Throws what `walkGeometry` and the reads of an image throw for a limit, ResourceLimitError `max-processed-bytes` past `maxProcessedBytes`, IllustratorResourceLimitError `max-item-points` for points past `maxItemPoints`, `max-raster-bytes` for raster planes past `maxRasterBytes`, `max-tint-evaluation-bytes` for evaluations of tint transforms and shadings and the decoded function streams the call holds for them past `maxTintEvaluationBytes`, what the function reader the images' tint transforms share throws for a limit, ResourceLimitError `function-objects` past 65,536 function objects in the call among them, what `walkGeometry` throws for a page it cannot read, what `fontProvider` throws, ValidationError for a box with no area inside the MediaBox, and InvalidArgumentError, naming the option, before the document is read, for `placements` that is not an array of objects, a placement matrix that is not six finite numbers with a finite determinant other than 0, a clip that is not a path geometry the writer accepts, a `box` or `annotations` that names none of their values, a limit that is not a positive safe integer, a `maxFontBytes` that is not a non-negative safe integer, a `predictorRows` other than `within-image-row` and `any`, a `cmapProvider` without a `cmap` function, or a `fontProvider` that is not a function.
 */
export const convertPageToItems = (document: LoadedDocument, pageIndex: number, options: ConvertPageToItemsOptions): PageItems => {
  const settings = convertSettings(options);
  requireLoaded(document, 'convertPageToItems');
  requirePageIndex(document, pageIndex, 'convertPageToItems');
  const { maxProcessedBytes } = settings;
  return maxProcessedBytes === undefined
    ? convert(document, pageIndex, settings)
    : createBudget([document], { maxProcessedBytes }).run(() => convert(document, pageIndex, settings));
};

const convert = (document: LoadedDocument, pageIndex: number, settings: ConvertSettings): PageItems => {
  const { placements, box, walk: walkOptions, rows, maxItemPoints, maxRasterBytes, maxTintEvaluationBytes } = settings;
  const geometry = document.page(pageIndex).geometry(box);
  const matrices = placements.map(({ matrix }) => compose(geometry.matrix, matrix));
  const page = new PageReader(document, pageIndex, new ImageReads(document, { maxRasterBytes, maxTintEvaluationBytes, rows }), matrices);
  const walk = walkGeometry(
    document,
    pageIndex,
    item => {
      if (item.operation !== 'clip') {
        page.read(item);
      }
      return undefined;
    },
    walkOptions,
  );
  const { width, height } = geometry;
  const points = new ItemPoints(maxItemPoints, 'convertPageToItems');
  return {
    placements: placements.map(placement => {
      const [a, b, c, d, e, f] = placement.matrix;
      // The box, [0, 0, width, height] in the placed form's space, mapped by the placement.
      const boxClip: PathGeometry | undefined = leavesBox(placement.clip, placement.matrix, width, height)
        ? {
            subpaths: [
              {
                start: [e, f],
                segments: [
                  { kind: 'line', to: [a * width + e, b * width + f] },
                  { kind: 'line', to: [a * width + c * height + e, b * width + d * height + f] },
                  { kind: 'line', to: [c * height + e, d * height + f] },
                ],
              },
            ],
          }
        : undefined;
      return place(page, placement.clip, compose(geometry.matrix, placement.matrix), boxClip, points);
    }),
    complete: walk.complete,
    warnings: walk.warnings,
  };
};
