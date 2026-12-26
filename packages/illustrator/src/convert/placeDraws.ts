import type { ItemPoints } from '../geometry/itemPoints.ts';
import type { AffineMatrix } from '../geometry/transform.ts';
import type { PathGeometry, PathItem } from '../model/illustratorDocument.ts';
import type { Approximation, PlacedItems, RefusedConstruct } from './convertPageToItems.ts';
import type { PageFill, PageRaster, PageStroke } from './pageDraws.ts';
import type { PageReader } from './pageReader.ts';
import type { Pen } from './strokePen.ts';

import { strokeGeometryOf } from '../geometry/pathGeometry.ts';

import { glyphPoints } from './convertText.ts';
import { geometriesOf } from './pageDraws.ts';
import { boundsOutline, rasterOf } from './placedRaster.ts';
import { PlacedTree } from './placedTree.ts';
import { penUnder, strokeOf } from './strokePen.ts';

const strokeItems = (draw: PageStroke, pen: Pen, outlines: ReadonlyArray<PathGeometry>): ReadonlyArray<PathItem> => {
  const stroke = strokeOf(draw, pen);
  return outlines.map(geometry => ({ kind: 'path', geometry, stroke }));
};

// The items of a fill drawn under `matrix`, each with the stroke painted with it where there is one.
const fillItems = (
  draw: PageFill,
  stroked: { readonly draw: PageStroke; readonly pen: Pen } | undefined,
  matrix: AffineMatrix,
  outlines: ReadonlyArray<PathGeometry>,
): ReadonlyArray<PathItem> => {
  const fill = draw.overprint ? { paint: draw.paint, overprint: true } : { paint: draw.paint };
  if (stroked === undefined) {
    return outlines.map(geometry => ({ kind: 'path', geometry, fill }));
  }
  const stroke = strokeOf(stroked.draw, stroked.pen);
  // A stroke needs the ends of the subpaths it does not close, which make no difference to the fill painted with it (ISO 32000-1:2008, 8.5.3.1); every subpath of a glyph is closed.
  const open = 'segments' in draw.shape ? strokeGeometryOf(draw.shape, matrix) : undefined;
  return outlines.map(geometry => ({ kind: 'path', geometry: open ?? geometry, fill, stroke }));
};

/** The items of one placement clipped by `clip`, built from the page's draws by mapping their coordinates with `matrix`, the page's space to model coordinates, inside a clipping group of the box where `box` is given. */
export const place = (page: PageReader, clip: PathGeometry, matrix: AffineMatrix, box: PathGeometry | undefined, points: ItemPoints): PlacedItems => {
  const { draws, refusals } = page;
  const refused = new Map<RefusedConstruct, number>();
  const refuse = (construct: RefusedConstruct, count = 1): void => {
    refused.set(construct, (refused.get(construct) ?? 0) + count);
  };
  const approximated = new Map<Approximation, number>();
  const approximate = (...draws: ReadonlyArray<PageFill | PageStroke | PageRaster | undefined>): void => {
    for (const draw of draws) {
      for (const approximation of draw?.approximations ?? []) {
        approximated.set(approximation, (approximated.get(approximation) ?? 0) + 1);
      }
    }
  };
  const tree = new PlacedTree(clip, matrix, box, points);
  for (let at = 0; at < draws.length; at++) {
    const draw = draws[at];
    if (draw === undefined) {
      continue;
    }
    if (draw.kind === 'refused') {
      refuse(draw.construct, refusals.get(draw.construct));
      continue;
    }
    const chain = page.containers(draw.chain);
    if (draw.kind === 'image') {
      const raster = rasterOf(draw, matrix);
      const outcome =
        typeof raster === 'string'
          ? raster
          : tree.emit(chain, 'raster', { outlines: () => [boundsOutline(raster.bounds)], dashLengths: 0, itemsOf: () => [raster.item()] }, draw.alpha);
      if (outcome === undefined) {
        approximate(draw);
      } else {
        refuse(outcome);
      }
      continue;
    }
    const next = draws[at + 1];
    const pair = draw.kind === 'fill' && next?.kind === 'stroke' && next.paired ? next : undefined;
    if (pair !== undefined) {
      at++;
    }
    // Every draw has a segment, which keeps a geometry under any matrix. A path's geometry, which the walk's limit on one path's points bounds, is built here; a text paint's, which maps an outline again for each glyph showing it, only once its points are checked against what maxItemPoints leaves.
    const shown = 'segments' in draw.shape ? geometriesOf(draw, matrix) : glyphPoints(draw.shape);
    if (shown === 0 || (typeof shown !== 'number' && shown.length === 0)) {
      continue;
    }
    const outlines = (): ReadonlyArray<PathGeometry> => {
      if (typeof shown !== 'number') {
        return shown;
      }
      points.ensure(shown);
      return geometriesOf(draw, matrix);
    };
    if (draw.kind === 'stroke') {
      const pen = penUnder(draw, matrix);
      const outcome =
        typeof pen === 'string'
          ? pen
          : tree.emit(chain, 'path', { outlines, dashLengths: draw.line.dash.length, itemsOf: mapped => strokeItems(draw, pen, mapped) }, draw.alpha);
      if (typeof outcome === 'string') {
        refuse(outcome);
      } else {
        approximate(draw);
      }
      continue;
    }
    const pen = pair === undefined ? undefined : penUnder(pair, matrix);
    if (typeof pen === 'string') {
      refuse(pen);
      // Below an alpha constant of 1 the stroke knocks out the fill its operator paints under it, so neither is written (ISO 32000-1:2008, 11.7.4.4).
      if (draw.alpha < 1) {
        refuse('knockout');
        continue;
      }
    }
    const stroked = pair === undefined || pen === undefined || typeof pen === 'string' ? undefined : { draw: pair, pen };
    const dashLengths = stroked?.draw.line.dash.length ?? 0;
    const outcome = tree.emit(chain, 'path', { outlines, dashLengths, itemsOf: mapped => fillItems(draw, stroked, matrix, mapped) }, draw.alpha);
    if (outcome !== undefined) {
      refuse(outcome, stroked === undefined ? 1 : 2);
    } else {
      approximate(draw, stroked?.draw);
    }
  }
  return {
    item: tree.finish(),
    refused: Array.from(refused, ([construct, count]) => ({ construct, count })),
    approximated: Array.from(approximated, ([approximation, count]) => ({ approximation, count })),
  };
};
