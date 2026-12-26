import type { Anchor, Coordinate, PathGeometry, Point, Segment, Subpath } from '../model/illustratorDocument.ts';
import type { AffineMatrix, ConvertPageToItemsOptions, PagePlacement } from './convertPageToItems.ts';
import type { BoxName, ImageRowsOptions, LoadedDocument } from '@pdfwright/core';
import type { WalkGeometryOptions } from '@pdfwright/core/inspect';

import { InvalidArgumentError, createBudget } from '@pdfwright/core';

import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';

/** The options of a conversion, checked and copied before the document is read. */
export interface ConvertSettings {
  readonly placements: ReadonlyArray<PagePlacement>;
  readonly box: BoxName;
  readonly walk: WalkGeometryOptions;
  readonly rows: ImageRowsOptions;
  readonly maxProcessedBytes: number | undefined;
  readonly maxItemPoints: number;
  readonly maxRasterBytes: number;
  readonly maxTintEvaluationBytes: number;
}

/** The default of `maxItemPoints`, 2,097,152. */
export const DEFAULT_MAX_ITEM_POINTS: number = 2 ** 21;
const DEFAULT_MAX_RASTER_BYTES = 2 ** 28;
const DEFAULT_MAX_TINT_EVALUATION_BYTES = 2 ** 28;

const refuseIn = (caller: string, argument: string, message: string): never => {
  throw new InvalidArgumentError(`${caller}: ${argument} ${message}`, undefined, argument);
};

// A value as a refusal shows it, as the refusals of @pdfwright/core do: a string quoted, a number or boolean as it is written, and anything else but null by its type.
const shown = (value: unknown): string =>
  typeof value === 'string'
    ? JSON.stringify(value)
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : value === null
        ? 'null'
        : typeof value;

/** Refuses a value `caller` was given as its document that loadDocument did not return with InvalidArgumentError reason `document-handle`, as every function of @pdfwright/core that takes a loaded document does. */
export const requireLoaded = (document: LoadedDocument, caller: string): void => {
  try {
    createBudget([document]);
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError && error.reason === 'document-handle') {
      throw new InvalidArgumentError(`${caller}: document is not a document loadDocument returned`, 'document-handle', 'document');
    }
    throw error;
  }
};

/** Refuses a page index that is not one of the document's pages with InvalidArgumentError reason `page-index`, naming `caller`. */
export const requirePageIndex = (document: LoadedDocument, pageIndex: unknown, caller: string): void => {
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= document.pageCount) {
    throw new InvalidArgumentError(
      `${caller}: page index ${shown(pageIndex)} is not a page of the document, which has ${String(document.pageCount)}`,
      'page-index',
      'pageIndex',
    );
  }
};

const refuse = (argument: string, message: string): never => refuseIn('convertPageToItems', argument, message);

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

/** A limit given, or undefined; anything but a safe integer of `least` or more, null included, is refused with InvalidArgumentError reason `invalid-limit`, naming `caller` and `options.<name>`, as the functions of @pdfwright/core refuse theirs. */
export const limit = (value: unknown, name: string, caller: string, least: 0 | 1): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < least) {
    throw new InvalidArgumentError(
      `${caller}: ${name} ${shown(value)} is not a ${least === 0 ? 'non-negative' : 'positive'} safe integer`,
      'invalid-limit',
      `options.${name}`,
    );
  }
  return value;
};

// A finite number or an exact length with a positive denominator and a finite value, copied.
const coordinate = (value: unknown, argument: string): Coordinate => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : refuse(argument, 'has a coordinate that is not finite');
  }
  if (isObject(value) && 'numerator' in value && 'denominator' in value) {
    const { numerator, denominator } = value;
    if (typeof numerator === 'bigint' && typeof denominator === 'bigint' && denominator > 0n) {
      const length = { numerator, denominator };
      return Number.isFinite(coordinateNumber(length)) ? length : refuse(argument, 'has a coordinate that is not finite');
    }
  }
  return refuse(argument, 'has a coordinate that is neither a number nor a rational length');
};

const point = (value: unknown, argument: string): Point => {
  if (!Array.isArray(value) || value.length !== 2) {
    return refuse(argument, 'has a point that is not two coordinates');
  }
  const coordinates: ReadonlyArray<unknown> = value;
  const [x, y] = coordinates;
  return [coordinate(x, argument), coordinate(y, argument)];
};

const anchorOf = (value: unknown, argument: string): Anchor | undefined =>
  value === undefined || value === 'corner' || value === 'smooth' ? value : refuse(argument, 'has an anchor that is neither corner nor smooth');

const segment = (value: unknown, argument: string): Segment => {
  if (!isObject(value) || !('kind' in value) || !('to' in value)) {
    return refuse(argument, 'has a segment without a kind and an end point');
  }
  const to = point(value.to, argument);
  const anchor = anchorOf('anchor' in value ? value.anchor : undefined, argument);
  const anchored = anchor === undefined ? null : { anchor };
  if (value.kind === 'line') {
    return { kind: 'line', to, ...anchored };
  }
  if (value.kind === 'curve' && 'control1' in value && 'control2' in value) {
    return { kind: 'curve', control1: point(value.control1, argument), control2: point(value.control2, argument), to, ...anchored };
  }
  if (value.kind === 'quadratic' && 'control' in value) {
    return { kind: 'quadratic', control: point(value.control, argument), to, ...anchored };
  }
  return refuse(argument, 'has a segment that is not a line, a curve or a quadratic segment with its points');
};

// A subpath copied.
const subpath = (value: unknown, argument: string): Subpath => {
  if (!isObject(value) || !('start' in value) || !('segments' in value)) {
    return refuse(argument, 'has a subpath without a start and segments');
  }
  const closed = 'closed' in value ? value.closed : undefined;
  if (closed !== undefined && typeof closed !== 'boolean') {
    return refuse(argument, 'has a subpath whose closed field is not a boolean');
  }
  const anchors = 'anchors' in value ? value.anchors : undefined;
  if (anchors !== undefined && anchors !== 'corner' && anchors !== 'tangent') {
    return refuse(argument, "has a subpath whose anchors field is neither 'corner' nor 'tangent'");
  }
  const start = point(value.start, argument);
  const { segments } = value;
  if (!Array.isArray(segments) || segments.length === 0) {
    return refuse(argument, 'has a subpath without a segment');
  }
  // Array.from visits a hole as undefined, which is refused, where map would skip it.
  const copied: ReadonlyArray<unknown> = segments;
  return {
    start,
    segments: Array.from(copied, entry => segment(entry, argument)),
    ...(closed === false ? { closed } : null),
    ...(anchors === undefined ? null : { anchors }),
  };
};

// A clip copied as a PathGeometry the writer accepts.
const clipOf = (value: unknown, argument: string): PathGeometry => {
  if (!isObject(value) || !('subpaths' in value)) {
    return refuse(argument, 'must be a path geometry');
  }
  const rule = 'fillRule' in value ? value.fillRule : undefined;
  if (rule !== undefined && rule !== 'nonzero' && rule !== 'evenodd') {
    return refuse(argument, 'has a fill rule that is neither nonzero nor evenodd');
  }
  const { subpaths } = value;
  if (!Array.isArray(subpaths) || subpaths.length === 0) {
    return refuse(argument, 'requires at least one subpath');
  }
  const copied: ReadonlyArray<unknown> = subpaths;
  const read = Array.from(copied, entry => subpath(entry, argument));
  return rule === undefined ? { subpaths: read } : { subpaths: read, fillRule: rule };
};

/** A matrix copied, with six finite entries and a finite determinant other than 0, so that one whose determinant overflows is refused as well; otherwise InvalidArgumentError naming `caller` and `argument`. */
export const matrixOf = (value: unknown, argument: string, caller = 'convertPageToItems'): AffineMatrix => {
  if (!Array.isArray(value) || value.length !== 6) {
    return refuseIn(caller, argument, 'must be an array of six numbers');
  }
  const entries: ReadonlyArray<unknown> = value;
  const [a, b, c, d, e, f] = entries.map(entry => (typeof entry === 'number' && Number.isFinite(entry) ? entry : Number.NaN));
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    e === undefined ||
    f === undefined ||
    ![a, b, c, d, e, f].every(entry => Number.isFinite(entry))
  ) {
    return refuseIn(caller, argument, 'must be six finite numbers');
  }
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || determinant === 0) {
    return refuseIn(caller, argument, 'must have a finite determinant other than 0');
  }
  return [a, b, c, d, e, f];
};

// Each placement read once, in order, with its matrix and clip read once and copied, so that nothing the caller changes or a getter gives later reaches the conversion.
const placementsOf = (value: unknown): ReadonlyArray<PagePlacement> => {
  if (!Array.isArray(value)) {
    return refuse('options.placements', 'must be an array');
  }
  const given: ReadonlyArray<unknown> = value;
  const { length } = given;
  const placements: Array<PagePlacement> = [];
  for (let at = 0; at < length; at++) {
    const argument = `options.placements[${String(at)}]`;
    const placement = given[at];
    if (!isObject(placement) || !('matrix' in placement) || !('clip' in placement)) {
      return refuse(argument, 'must be an object with a matrix and a clip');
    }
    const matrix = matrixOf(placement.matrix, `${argument}.matrix`);
    placements.push({ matrix, clip: clipOf(placement.clip, `${argument}.clip`) });
  }
  return placements;
};

/** Checks the options and copies what the conversion reads of them, before it reads the document: InvalidArgumentError, naming the option, for any that is refused. */
export const convertSettings = (options: ConvertPageToItemsOptions): ConvertSettings => {
  const given: unknown = options;
  if (!isObject(given)) {
    return refuse('options', 'must be an object');
  }
  const placements = placementsOf(options.placements);
  const read = (name: keyof ConvertPageToItemsOptions, least: 0 | 1 = 0): number | undefined => limit(options[name], name, 'convertPageToItems', least);
  const maxItemPoints = read('maxItemPoints', 1) ?? DEFAULT_MAX_ITEM_POINTS;
  const maxRasterBytes = read('maxRasterBytes', 1) ?? DEFAULT_MAX_RASTER_BYTES;
  const maxTintEvaluationBytes = read('maxTintEvaluationBytes', 1) ?? DEFAULT_MAX_TINT_EVALUATION_BYTES;
  const maxProcessedBytes = read('maxProcessedBytes');
  const maxOperations = read('maxOperations');
  const maxContentBytes = read('maxContentBytes');
  const maxGlyphs = read('maxGlyphs');
  const maxPathPoints = read('maxPathPoints');
  const maxHeldBytes = read('maxHeldBytes');
  const maxRowBytes = read('maxRowBytes');
  const maxFilterOutputBytes = read('maxFilterOutputBytes');
  const maxCoefficientBytes = read('maxCoefficientBytes', 1);
  const maxScans = read('maxScans', 1);
  const maxFontBytes = read('maxFontBytes');
  const { predictorRows, cmapProvider, fontProvider, optionalContent, annotations = 'printable', box = 'CropBox' } = options;
  const boxName: unknown = box;
  if (boxName !== 'MediaBox' && boxName !== 'CropBox' && boxName !== 'BleedBox' && boxName !== 'TrimBox' && boxName !== 'ArtBox') {
    throw new InvalidArgumentError(
      `convertPageToItems: box ${shown(boxName)} is not one of MediaBox, CropBox, BleedBox, TrimBox, ArtBox`,
      'page-box-name',
      'options.box',
    );
  }
  const appearances: unknown = annotations;
  if (appearances !== 'none' && appearances !== 'view' && appearances !== 'printable' && appearances !== 'all') {
    return refuse('options.annotations', 'must be none, view, printable or all');
  }
  const rows: unknown = predictorRows;
  if (rows !== undefined && rows !== 'within-image-row' && rows !== 'any') {
    return refuse('options.predictorRows', 'must be within-image-row or any');
  }
  const cmaps: unknown = cmapProvider;
  if (cmaps !== undefined && !(isObject(cmaps) && 'cmap' in cmaps && typeof cmaps.cmap === 'function')) {
    return refuse('options.cmapProvider', 'must be an object with a cmap function');
  }
  const provider: unknown = fontProvider;
  if (provider !== undefined && typeof provider !== 'function') {
    return refuse('options.fontProvider', 'must be a function');
  }
  const held = maxHeldBytes === undefined ? null : { maxHeldBytes };
  return {
    placements,
    box,
    walk: {
      annotations,
      glyphOutlines: 'read',
      ...held,
      ...(optionalContent === undefined ? null : { optionalContent }),
      ...(cmapProvider === undefined ? null : { cmapProvider }),
      ...(maxOperations === undefined ? null : { maxOperations }),
      ...(maxContentBytes === undefined ? null : { maxContentBytes }),
      ...(maxGlyphs === undefined ? null : { maxGlyphs }),
      ...(maxPathPoints === undefined ? null : { maxPathPoints }),
      ...(fontProvider === undefined ? null : { fontProvider }),
      ...(maxFontBytes === undefined ? null : { maxFontBytes }),
    },
    rows: {
      ...held,
      ...(predictorRows === undefined ? null : { predictorRows }),
      ...(maxRowBytes === undefined ? null : { maxRowBytes }),
      ...(maxFilterOutputBytes === undefined ? null : { maxFilterOutputBytes }),
      ...(maxCoefficientBytes === undefined ? null : { maxCoefficientBytes }),
      ...(maxScans === undefined ? null : { maxScans }),
    },
    maxProcessedBytes,
    maxItemPoints,
    maxRasterBytes,
    maxTintEvaluationBytes,
  };
};

/** The points of the items of a call, counted against `maxItemPoints` before each item is built or added (CWE-770): across the placements of `convertPageToItems`, or over the glyphs of an `outlineText` label. */
export class ItemPoints {
  private readonly maxItemPoints: number;
  private readonly caller: string;
  private counted = 0;
  private held = 0;

  /** `caller` names the function whose refusal the IllustratorResourceLimitError reports. */
  constructor(maxItemPoints: number, caller: string) {
    this.maxItemPoints = maxItemPoints;
    this.caller = caller;
  }

  /** Counts `points` more, or throws IllustratorResourceLimitError `max-item-points` where they would take the call past `maxItemPoints`. */
  count(points: number): void {
    this.ensure(points);
    this.counted += points;
  }

  /** Throws IllustratorResourceLimitError `max-item-points` where `points` more would take the call past `maxItemPoints` with the points held, counting none of them, so that items can be checked before they are built. */
  ensure(points: number): void {
    if (points > this.maxItemPoints - this.counted - this.held) {
      throw new IllustratorResourceLimitError('max-item-points', `${this.caller}: the items' points exceed maxItemPoints (${String(this.maxItemPoints)})`);
    }
  }

  /** Holds `points` more against `maxItemPoints` for geometry kept before the result holds it, or throws IllustratorResourceLimitError `max-item-points` where they would take the call past it. */
  hold(points: number): void {
    this.ensure(points);
    this.held += points;
  }

  /** Stops holding `points` that `hold` held, once the result counts their geometry or nothing keeps it. */
  release(points: number): void {
    this.held -= points;
  }

  /** Counts the control points of a geometry: a subpath's start, and the end point and control points of each of its segments. */
  countGeometry(geometry: PathGeometry): void {
    let points = 0;
    for (const { segments } of geometry.subpaths) {
      points++;
      for (const { kind } of segments) {
        points += kind === 'curve' ? 3 : kind === 'quadratic' ? 2 : 1;
      }
    }
    this.count(points);
  }
}
