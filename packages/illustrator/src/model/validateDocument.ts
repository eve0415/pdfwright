import type {
  Coordinate,
  GradientPaint,
  Group,
  IllustratorDocument,
  Item,
  PageText,
  Paint,
  PathGeometry,
  PathItem,
  Point,
  ProcessSwatch,
  RasterBounds,
  RasterItem,
  RasterMatrix,
  SpotColor,
  Stroke,
  Subpath,
} from './illustratorDocument.ts';
import type { Length } from '@pdfwright/core';

import { InvalidArgumentError, UnsupportedFeatureError, ValidationError, add, formatLength, formatNumber, pdfDate, pt, subtract } from '@pdfwright/core';
import { isUint8Array } from '@pdfwright/core/codec';

import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { IllustratorValidationError } from '../error/illustratorValidationError.ts';
import { matrixOf } from '../error/optionChecks.ts';
import { coordinateLength, coordinateNumber, writtenNumber } from '../geometry/coordinateNumber.ts';
import { matrixCorners, singularMatrix } from '../geometry/rasterMatrix.ts';
import { isCodedBlendMode, isUnconfirmedBlendMode } from '../syntax/blendModeCodes.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';
import { gradientRamp, radialRamp, linearVector } from '../syntax/gradientRamp.ts';
import { rasterWithoutArea } from '../syntax/rasterTokens.ts';

import { ARTBOARD_LIMIT, matchesArtboard } from './artboardPages.ts';
import { bleedSides } from './bleedSides.ts';
import { CANVAS_SIZE, rulerOffset } from './canvas.ts';
import { ARTBOARD_SIZE_LIMIT, DEFAULT_REGISTRATION_NAME, GROUP_NESTING_LIMIT } from './documentLimits.ts';
import { firstArtboard } from './firstArtboard.ts';
import { plateSpot, swatchNameKey, swatchPlate } from './processSwatch.ts';
import { fillsLayout } from './rasterPlanes.ts';
import { sameAlternate } from './spotAlternate.ts';
import { pageColorantBytes, spotNameKey } from './spotName.ts';

/** The lowest and highest midpoint of a gradient stop, the 13 % and 87 % Illustrator's scripting reference gives `GradientStop.midPoint`. */
const MIDPOINT_RANGE = [0.13, 0.87] as const;

// The widest stroke the writer writes, in points.
const STROKE_WIDTH_LIMIT = 14_400;

// The most pixels of a spot raster given without samples: no array or plane its caller made bounds them, and writing them digests one byte for each (CWE-400).
const FULL_TINT_PIXEL_LIMIT = 2 ** 32;

const aboveZero = (value: Coordinate): boolean => (typeof value === 'number' ? value > 0 : value.numerator > 0n);

/** Whether a stroke width, in points, is wider than the writer writes. */
export const exceedsStrokeWidthLimit = (width: number): boolean => width > STROKE_WIDTH_LIMIT;

/** Whether a page with reals of `fractionDigits` fractional digits, 5 by default, writes a positive width or height as 0, where the native copy keeps up to ten digits: a stroke of width 0 is the thinnest line of the device (ISO 32000-1:2008, 8.4.3.2). */
export const vanishesOnPage = (value: Coordinate, fractionDigits = 5): boolean =>
  aboveZero(value) && coordinateNumber(value) < 1 && writtenNumber(value, fractionDigits) === 0;

/** Whether a page with reals of `fractionDigits` fractional digits writes a raster's placement as a matrix without area, which paints nothing. */
export const rasterVanishesOnPage = ({ bounds, matrix }: RasterItem, fractionDigits: number): boolean => {
  const written = (entry: Coordinate): number => writtenNumber(entry, fractionDigits);
  return matrix === undefined
    ? vanishesOnPage(bounds.width, fractionDigits) || vanishesOnPage(bounds.height, fractionDigits)
    : singularMatrix([written(matrix[0]), written(matrix[1]), written(matrix[2]), written(matrix[3])]);
};

// What tells one solid fill from another, or undefined for none and for a gradient.
const solidKey = (fill: PathItem['fill']): string | undefined => {
  if (fill === undefined || fill.paint.kind === 'gradient') {
    return undefined;
  }
  const { paint, overprint = false } = fill;
  // A name has one definition in a document.
  const color = paint.kind === 'process' ? paint.cmyk : [paint.kind === 'spot' ? paint.spot.name : '', paint.tint ?? 1];
  return JSON.stringify([paint.kind, overprint, color]);
};

// Whether the native copy can write a number, whose whole part it holds to 15 significant digits.
const fitsNative = (value: Coordinate): boolean => {
  try {
    formatNativeNumber(value);
    return true;
  } catch (error) {
    if (error instanceof InvalidArgumentError) {
      return false;
    }
    throw error;
  }
};

/** Why the writer does not write a stroke's miter limit or dash with the page's reals at `fractionDigits` fractional digits, or undefined where it does: the page has to write the miter limit exactly, so that the page, the native copy and the bounds hold one limit (ISO 32000-1:2008, 8.4.3.5), and no positive dash length as 0, which would draw an empty dash where the native copy draws one (8.4.3.6), and the native copy's numbers hold 15 digits. */
export const strokeStyleProblem = ({ miterLimit = 10, dash }: Pick<Stroke, 'miterLimit' | 'dash'>, fractionDigits = 5): string | undefined => {
  if (!(miterLimit >= 1)) {
    return 'miter limit must be a finite number of at least 1';
  }
  if (![miterLimit, ...(dash === undefined ? [] : [dash.phase, ...dash.array])].every(value => fitsNative(value))) {
    return 'a miter limit, dash length or dash phase exceeds the native number budget';
  }
  if (Number(formatNumber(miterLimit, fractionDigits)) !== miterLimit) {
    return 'miter limit must be written exactly at fractionDigits';
  }
  if (dash === undefined) {
    return undefined;
  }
  const written = dash.array.map(entry => writtenNumber(entry, fractionDigits));
  if (written.length > 0 && written.every(entry => entry === 0)) {
    return 'dash lengths cannot all round to 0';
  }
  if (dash.array.some((entry, index) => written[index] === 0 && aboveZero(entry))) {
    return 'a positive dash length cannot round to 0';
  }
  return coordinateNumber(dash.phase) < 0 ? 'dash phase cannot be negative' : undefined;
};

/** The lowest and highest native coordinate on one axis of the Illustrator canvas, whose `CANVAS_SIZE` points the first artboard's size along that axis centres it in; a coordinate outside them is refused. */
export const canvasRange = (artboardSize: number): readonly [number, number] => {
  const ruler = rulerOffset(artboardSize);
  return [-ruler, CANVAS_SIZE - ruler];
};

// A number or exact length that is finite; `name` names the field in the error.
const coordinate = (value: unknown, name = 'coordinate'): number => {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new IllustratorValidationError(`${name} must be finite`, 'illustrator-model');
    }
    return value;
  }
  if (typeof value !== 'object' || value === null || !('numerator' in value) || !('denominator' in value)) {
    throw new IllustratorValidationError(`${name} must be a number or rational length`, 'illustrator-model');
  }
  const { numerator, denominator } = value;
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint') {
    throw new IllustratorValidationError(`${name} must be a number or rational length`, 'illustrator-model');
  }
  if (denominator <= 0n) {
    throw new IllustratorValidationError(`${name} must have a positive denominator`, 'illustrator-model');
  }
  const number = coordinateNumber({ numerator, denominator });
  if (!Number.isFinite(number)) {
    throw new IllustratorValidationError(`${name} must be finite`, 'illustrator-model');
  }
  return number;
};

const pair = (value: unknown): boolean => Array.isArray(value) && value.length === 2;

const optionalBoolean = (value: unknown, name: string): void => {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new IllustratorValidationError(`${name} must be a boolean`, 'illustrator-model');
  }
};

const unitInterval = (value: unknown, name: string): void => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new IllustratorValidationError(`${name} must be between 0 and 1`, 'illustrator-model');
  }
};

const componentValues = (value: unknown, length: number, name: string): void => {
  if (!Array.isArray(value) || value.length !== length) {
    throw new IllustratorValidationError(`${name} must hold ${String(length)} components`, 'illustrator-model');
  }
  for (const component of value) {
    unitInterval(component, name);
  }
};

const checkAlternate = (alternate: unknown): void => {
  if (typeof alternate !== 'object' || alternate === null) {
    throw new IllustratorValidationError('spot alternate must be an object', 'illustrator-model');
  }
  const space = 'space' in alternate ? alternate.space : undefined;
  const components = 'components' in alternate ? alternate.components : undefined;
  if (space === 'cmyk') {
    knownFields(alternate, ['space', 'components'], 'CMYK spot alternate');
    componentValues(components, 4, 'spot CMYK alternate');
  } else if (space === 'rgb') {
    knownFields(alternate, ['space', 'components', 'nativeCmyk'], 'RGB spot alternate');
    componentValues(components, 3, 'spot RGB alternate');
    componentValues('nativeCmyk' in alternate ? alternate.nativeCmyk : undefined, 4, 'spot native CMYK components');
  } else {
    throw new IllustratorValidationError('spot alternate space must be cmyk or rgb', 'illustrator-model');
  }
};

// Native strings are written as UTF-8 in a literal string on one native line, which a C0 control or U+007F could end or break.
const nativeText = (value: unknown, name: string): string => {
  if (typeof value !== 'string') {
    throw new IllustratorValidationError(`${name} must be a string`, 'illustrator-model');
  }
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code !== undefined && (code < 32 || code === 127)) {
      throw new IllustratorValidationError(`${name} cannot contain control characters`, 'illustrator-model');
    }
    if (code !== undefined && code >= 0xd8_00 && code <= 0xdf_ff) {
      throw new IllustratorValidationError(`${name} cannot contain lone surrogates`, 'illustrator-model');
    }
  }
  return value;
};

const nativeName = (value: unknown, name: string): void => {
  if (nativeText(value, name).length === 0) {
    throw new IllustratorValidationError(`${name} cannot be empty`, 'illustrator-model');
  }
};

// ISO 32000-1:2008, 8.6.6.4 gives these colorants special meanings in Separation spaces.
const SPECIAL_COLORANTS = new Set(['All', 'None'].map(name => spotNameKey(new TextEncoder().encode(name))));

const objectValue = (value: unknown, context: string): object => {
  if (typeof value !== 'object' || value === null) {
    throw new IllustratorValidationError(`${context} must be an object`, 'illustrator-model');
  }
  return value;
};

const knownFields = (value: unknown, names: ReadonlyArray<string>, context: string): void => {
  for (const name of Object.keys(objectValue(value, context))) {
    if (!names.includes(name)) {
      throw new UnsupportedFeatureError(`${context} field ${name} is unsupported`);
    }
  }
};

// ISO 32000-1:2008, 7.9.4: a caller without type checking can give a date `pdfDate` did not make, whose fields the page, the native header and the document information would write as they are.
const checkDate = (value: IllustratorDocument['lastModified']): void => {
  objectValue(value, 'lastModified');
  if (value.offset !== 'Z') {
    objectValue(value.offset, 'lastModified offset');
  }
  try {
    pdfDate(value);
  } catch (error: unknown) {
    if (error instanceof ValidationError) {
      throw new IllustratorValidationError(`lastModified must be a PDF date: ${error.message}`, 'illustrator-model');
    }
    throw error;
  }
};
// ISO 32000-1:2008, 11.3.5, Tables 136 and 137 name the 16 standard blend modes; the native codes of four of them are not confirmed.
const checkBlendMode = (value: unknown): void => {
  if (value === undefined || isCodedBlendMode(value)) {
    return;
  }
  if (isUnconfirmedBlendMode(value)) {
    throw new IllustratorUnsupportedFeatureError(`blend mode ${value} has no confirmed native code`, 'illustrator-blend-mode');
  }
  throw new IllustratorValidationError('blendMode must be one of the 16 standard blend modes', 'illustrator-model');
};
// What a one-component raster's samples give, `'ink'` when absent.
const sampleForm = (value: unknown): 'ink' | 'complement' => {
  if (value !== undefined && value !== 'ink' && value !== 'complement') {
    throw new IllustratorValidationError('raster samplesAre must be ink or complement', 'illustrator-model');
  }
  return value ?? 'ink';
};
const knownVariant = (kind: string, names: ReadonlyArray<string>, context: string): void => {
  if (!names.includes(kind)) {
    throw new UnsupportedFeatureError(`${context} kind is unsupported`);
  }
};

const bleedSideValues = (bleed: unknown): ReadonlyArray<unknown> => {
  if (typeof bleed !== 'object' || bleed === null) {
    throw new IllustratorValidationError('bleed sides must be an object', 'illustrator-model');
  }
  return [
    'top' in bleed ? bleed.top : undefined,
    'right' in bleed ? bleed.right : undefined,
    'bottom' in bleed ? bleed.bottom : undefined,
    'left' in bleed ? bleed.left : undefined,
  ];
};

const validateBleed = (bleed: unknown, width: number, height: number): void => {
  if (bleed !== undefined) {
    if (typeof bleed !== 'number' && (typeof bleed !== 'object' || bleed === null)) {
      throw new IllustratorValidationError('bleed must be a coordinate or sides', 'illustrator-model');
    }
    if (typeof bleed === 'object' && !('numerator' in bleed)) {
      knownFields(bleed, ['top', 'right', 'bottom', 'left'], 'bleed');
    }
    const sides = typeof bleed === 'number' || 'numerator' in bleed ? [bleed] : bleedSideValues(bleed);
    const amounts = sides.map(side => coordinate(side));
    for (const amount of amounts) {
      if (amount < 0) {
        throw new IllustratorValidationError('bleed cannot be negative', 'illustrator-model');
      }
    }
    const [top = 0, right = top, bottom = top, left = top] = amounts;
    if (width + left + right > ARTBOARD_SIZE_LIMIT || height + top + bottom > ARTBOARD_SIZE_LIMIT) {
      throw new IllustratorValidationError(`page dimensions including bleed cannot exceed ${String(ARTBOARD_SIZE_LIMIT)} points`, 'illustrator-model');
    }
  }
};

// Each artboard has a size within the page limit, a name the native copy can hold, and a corner that is a coordinate; the first is the model's origin, so its corner is 0 0. Every artboard's page, with the bleed, stays within the page limit.
const validateArtboards = (document: IllustratorDocument): void => {
  const artboards: unknown = document.artboards;
  if (!Array.isArray(artboards) || artboards.length === 0) {
    throw new IllustratorValidationError('artboards must be a non-empty array', 'illustrator-model');
  }
  if (artboards.length > ARTBOARD_LIMIT) {
    throw new IllustratorValidationError(`a document cannot have more than ${String(ARTBOARD_LIMIT)} artboards`, 'illustrator-model');
  }
  for (const [index, artboard] of document.artboards.entries()) {
    knownFields(artboard, ['x', 'y', 'width', 'height', 'name'], 'artboard');
    const width = coordinate(artboard.width, 'artboard width');
    const height = coordinate(artboard.height, 'artboard height');
    if (width <= 0 || height <= 0 || width > ARTBOARD_SIZE_LIMIT || height > ARTBOARD_SIZE_LIMIT) {
      throw new IllustratorValidationError(`artboard dimensions must be in (0, ${String(ARTBOARD_SIZE_LIMIT)}] points`, 'illustrator-model');
    }
    const x = artboard.x === undefined ? 0 : coordinate(artboard.x, 'artboard x');
    const y = artboard.y === undefined ? 0 : coordinate(artboard.y, 'artboard y');
    if (index === 0 && (x !== 0 || y !== 0)) {
      throw new IllustratorValidationError('the first artboard must have its lower-left corner at 0 0', 'illustrator-model');
    }
    if (artboard.name !== undefined) {
      nativeName(artboard.name, 'artboard name');
    }
    validateBleed(document.bleed, width, height);
  }
};

const validateHeader = (document: IllustratorDocument): void => {
  const title: unknown = document.title;
  // Unlike a name, the title may be empty, which is written as ().
  if (title !== undefined) {
    nativeText(title, 'title');
  }
  validateArtboards(document);
};

// A side of an artboard as the native copy writes its two corners.
const nativeSide = (corner: Coordinate, side: Coordinate): Length => {
  const low = coordinateNumber(corner);
  return subtract(pt(Number(formatNativeNumber(low + coordinateNumber(side)))), pt(Number(formatNativeNumber(low))));
};

// The page of each of several artboards has to be its artboard's size as the reader measures both: the TrimBox from its edges as the page writes them, and the artboard from its corners as the native copy does.
const checkPageSizes = (document: IllustratorDocument, fractionDigits: number): void => {
  const { artboards } = document;
  if (artboards.length < 2) {
    return;
  }
  const sides = bleedSides(document);
  const written = (value: Length): Length => pt(Number(formatLength(value, fractionDigits)));
  const pageSide = (edge: Coordinate, side: Coordinate): Length =>
    subtract(written(add(coordinateLength(edge), coordinateLength(side))), written(coordinateLength(edge)));
  for (const [index, { x = 0, y = 0, width, height }] of artboards.entries()) {
    if (!matchesArtboard(pageSide(sides.left, width), nativeSide(x, width)) || !matchesArtboard(pageSide(sides.bottom, height), nativeSide(y, height))) {
      throw new IllustratorValidationError(`fractionDigits rounds page ${String(index + 1)} away from the size of its artboard`, 'illustrator-page-size');
    }
  }
};

/** Validates every model value before any output is emitted, with the page's reals written with `fractionDigits` fractional digits, 5 by default; `prepareDocument`, which names the gradients, refuses one gradient name given two definitions. */
export const validateDocument = (document: IllustratorDocument, fractionDigits = 5): void => {
  knownFields(document, ['artboards', 'bleed', 'layers', 'lastModified', 'title', 'registrationName', 'gradientName'], 'document');
  if (document.gradientName !== undefined) {
    nativeName(document.gradientName, 'gradientName');
  }
  if (document.registrationName !== undefined) {
    nativeName(document.registrationName, 'registrationName');
  }
  checkDate(document.lastModified);
  validateHeader(document);
  const width = coordinate(firstArtboard(document).width);
  const height = coordinate(firstArtboard(document).height);

  const [lowestX, highestX] = canvasRange(width);
  const [lowestY, highestY] = canvasRange(height);
  const point = (value: Point): void => {
    if (!pair(value)) {
      throw new IllustratorValidationError('a point must hold two coordinates', 'illustrator-model');
    }
    const x = coordinate(value[0]);
    const y = coordinate(value[1]);
    if (x < lowestX || x > highestX || y < lowestY || y > highestY) {
      throw new IllustratorValidationError('native coordinate lies outside the Illustrator canvas', 'illustrator-model');
    }
  };
  // Every artboard's corners are native coordinates, measured from the first artboard as the items are, so each artboard lies on the canvas the first one places.
  for (const artboard of document.artboards) {
    const x = artboard.x ?? 0;
    const y = artboard.y ?? 0;
    const top = coordinate(y) + coordinate(artboard.height);
    point([x, y]);
    point([coordinate(x) + coordinate(artboard.width), top]);
    // The canvas starts at 0 above the artboards, where a RulerOrigin would be negative. The first artboard's is rounded down to a whole point and the highest native coordinate up, so this lies less than 2 pt below that coordinate.
    if (height - top < lowestY) {
      throw new IllustratorValidationError('an artboard reaches above the Illustrator canvas', 'illustrator-model');
    }
  }
  checkPageSizes(document, fractionDigits);
  const positive = (value: Coordinate, name: string): number => {
    const number = coordinate(value);
    if (number < 0) {
      throw new IllustratorValidationError(`${name} cannot be negative`, 'illustrator-model');
    }
    return number;
  };
  const spots = new Map<string, SpotColor>();
  const spotNames = new Map<string, string>();
  const checkSpot = (spot: SpotColor): void => {
    knownFields(spot, ['name', 'nameBytes', 'alternate'], 'spot');
    nativeName(spot.name, 'spot.name');
    if (spot.nameBytes !== undefined && !isUint8Array(spot.nameBytes)) {
      throw new IllustratorValidationError('spot.nameBytes must be a Uint8Array', 'illustrator-model');
    }
    const field = spot.nameBytes === undefined ? 'spot.name' : 'spot.nameBytes';
    const nameBytes = pageColorantBytes(spot);
    // ISO 32000-1:2008, 7.3.5 excludes NUL from name bytes and Annex C, Table C.1 limits their number to 127.
    if (nameBytes.length === 0 || nameBytes.length > 127 || nameBytes.includes(0)) {
      throw new IllustratorValidationError(`${field} must have 1 to 127 bytes and no NUL byte`, 'illustrator-model');
    }
    const key = spotNameKey(nameBytes);
    if (SPECIAL_COLORANTS.has(key)) {
      throw new ValidationError(`${field} cannot name the special colorant All or None`, 'reserved-colorant');
    }
    checkAlternate(spot.alternate);
    // The native copy holds one palette swatch per name and the page one Separation per colorant, so a name and its page colorant go together.
    const earlierKey = spotNames.get(spot.name);
    if (earlierKey !== undefined && earlierKey !== key) {
      throw new IllustratorValidationError('spot name has conflicting colorant bytes', 'illustrator-spot-identity');
    }
    const earlier = spots.get(key);
    if (earlier !== undefined && (earlier.name !== spot.name || !sameAlternate(earlier.alternate, spot.alternate))) {
      throw new IllustratorValidationError('spot colorant bytes have conflicting definitions', 'illustrator-spot-identity');
    }
    spotNames.set(spot.name, key);
    spots.set(key, spot);
  };
  const swatches = new Map<string, ProcessSwatch>();
  const checkSwatch = (swatch: ProcessSwatch): void => {
    knownFields(swatch, ['name', 'cmyk'], 'process swatch');
    nativeName(swatch.name, 'swatch.name');
    componentValues(swatch.cmyk, 4, 'process swatch');
    const plate = swatchPlate(swatch.cmyk);
    if (plate === undefined) {
      throw new IllustratorUnsupportedFeatureError('a raster can tint a process swatch of one plate only', 'illustrator-raster-process-swatch');
    }
    const key = swatchNameKey(swatch.name);
    const earlier = swatches.get(key);
    if (earlier !== undefined && swatchPlate(earlier.cmyk) !== plate) {
      throw new IllustratorValidationError('process swatches with one name must have one colour', 'illustrator-model');
    }
    swatches.set(key, swatch);
  };
  // Checked once every spot and swatch is known: Illustrator names each swatch of a document once, whether spot or process, and holds its registration swatch in every document, whether or not a path paints it; the page paints a process-swatch raster in the Separation of its plate, which a spot of that colorant shares.
  const checkSwatchesAgainstSpots = (): void => {
    const registrationName = document.registrationName ?? DEFAULT_REGISTRATION_NAME;
    if (spotNames.has(registrationName) || [...swatches.values()].some(swatch => swatch.name === registrationName)) {
      throw new IllustratorValidationError('a spot or process swatch cannot have the registration name', 'illustrator-model');
    }
    for (const swatch of swatches.values()) {
      if (spotNames.has(swatch.name)) {
        throw new IllustratorValidationError('a process swatch and a spot cannot have one name', 'illustrator-model');
      }
      const plate = swatchPlate(swatch.cmyk);
      const separation = plate === undefined ? undefined : plateSpot(swatch, plate);
      const spot = separation === undefined ? undefined : spots.get(spotNameKey(pageColorantBytes(separation)));
      if (separation !== undefined && spot !== undefined && !sameAlternate(spot.alternate, separation.alternate)) {
        throw new IllustratorValidationError('a spot that names a process colorant has another colour than the process swatch', 'illustrator-spot-identity');
      }
    }
  };
  const checkPaint = (paint: Paint): void => {
    objectValue(paint, 'paint');
    knownVariant(paint.kind, ['process', 'spot', 'registration'], 'paint');
    if (paint.kind === 'process') {
      knownFields(paint, ['kind', 'cmyk'], 'process paint');
      componentValues(paint.cmyk, 4, 'process CMYK');
    } else if (paint.kind === 'registration') {
      knownFields(paint, ['kind', 'tint'], 'registration paint');
      if (paint.tint !== undefined) {
        unitInterval(paint.tint, 'registration tint');
      }
    } else {
      knownFields(paint, ['kind', 'spot', 'tint'], 'spot paint');
      checkSpot(paint.spot);
      if (paint.tint !== undefined) {
        unitInterval(paint.tint, 'spot tint');
      }
    }
  };
  const checkGradientFill = (item: PathItem, paint: GradientPaint, overprint: boolean | undefined): void => {
    if (item.stroke !== undefined) {
      throw new IllustratorUnsupportedFeatureError('a gradient-filled path cannot have a stroke', 'illustrator-gradient');
    }
    if (item.geometry.subpaths.length > 1) {
      throw new IllustratorUnsupportedFeatureError('a gradient fills a path of one subpath only', 'illustrator-gradient');
    }
    if (overprint === true) {
      throw new IllustratorUnsupportedFeatureError('a gradient fill cannot overprint', 'illustrator-gradient');
    }
    knownFields(paint, ['kind', 'gradient'], 'gradient paint');
    const { gradient } = paint;
    knownFields(gradient, ['shape', 'stops', 'name'], 'gradient');
    const shape: unknown = gradient.shape;
    if (typeof shape !== 'object' || shape === null) {
      throw new IllustratorValidationError('a gradient requires a shape', 'illustrator-model');
    }
    knownFields(gradient.shape, gradient.shape.kind === 'radial' ? ['kind', 'center', 'radius'] : ['kind', 'start', 'end'], 'gradient shape');
    knownVariant(gradient.shape.kind, ['linear', 'radial'], 'gradient shape');
    if (gradient.name !== undefined) {
      nativeName(gradient.name, 'gradient name');
    }
    const stops: unknown = gradient.stops;
    if (!Array.isArray(stops) || stops.length < 2) {
      throw new IllustratorValidationError('a gradient requires at least two stops', 'illustrator-model');
    }
    let previous = 0;
    for (const [index, stop] of gradient.stops.entries()) {
      knownFields(stop, ['offset', 'midpoint', 'color'], 'gradient stop');
      const offset: unknown = stop.offset;
      if (typeof offset !== 'number' || !(offset >= previous && offset <= 1)) {
        throw new IllustratorValidationError('gradient stop offsets must rise from 0 to 1', 'illustrator-model');
      }
      previous = offset;
      const midpoint: unknown = stop.midpoint;
      if (midpoint !== undefined && index === gradient.stops.length - 1) {
        throw new IllustratorValidationError('the last gradient stop has no midpoint', 'illustrator-model');
      }
      if (midpoint !== undefined && (typeof midpoint !== 'number' || !(midpoint >= MIDPOINT_RANGE[0] && midpoint <= MIDPOINT_RANGE[1]))) {
        throw new IllustratorValidationError('a gradient stop midpoint must be from 0.13 to 0.87', 'illustrator-model');
      }
      const color: unknown = stop.color;
      if (typeof color !== 'object' || color === null) {
        throw new IllustratorValidationError('a gradient stop colour must be an object', 'illustrator-model');
      }
      knownVariant(stop.color.kind, ['process', 'spot'], 'gradient stop colour');
      checkPaint(stop.color);
    }
    if (gradient.shape.kind === 'radial') {
      const { center, radius } = gradient.shape;
      if (!pair(center)) {
        throw new IllustratorValidationError('a radial gradient requires a centre', 'illustrator-model');
      }
      point(center);
      const [outline] = item.geometry.subpaths;
      if (coordinate(radius) <= 0 || !fitsNative(radius) || outline === undefined || radialRamp(outline, gradient.shape, [0, 0]) === undefined) {
        throw new IllustratorValidationError('a radial gradient requires a positive radius and outline extent at native precision', 'illustrator-model');
      }
      return;
    }
    const { start, end } = gradient.shape;
    if (!pair(start) || !pair(end)) {
      throw new IllustratorValidationError('a linear gradient requires two points', 'illustrator-model');
    }
    const sx = coordinate(start[0]);
    const sy = coordinate(start[1]);
    coordinate(end[0]);
    coordinate(end[1]);
    if (![...start, ...end].every(value => Math.abs(coordinateNumber(value)) < 100_000)) {
      throw new IllustratorValidationError('gradient coordinates exceed the canvas', 'illustrator-model');
    }
    // A perpendicular shift changes no colour (ISO 32000-1:2008, 8.7.4.5.3).
    // A pair fits if the start line intersects the canvas restricted to starts whose translated ends also fit.
    const [a, b] = linearVector(start, end);
    const x0 = lowestX - Math.min(0, a);
    const x1 = highestX - Math.max(0, a);
    const y0 = lowestY - Math.min(0, b);
    const y1 = highestY - Math.max(0, b);
    const dot = sx * a + sy * b;
    const tolerance = (Math.abs(a) + Math.abs(b)) * 1e-9;
    if (
      x0 > x1 ||
      y0 > y1 ||
      dot < Math.min(x0 * a, x1 * a) + Math.min(y0 * b, y1 * b) - tolerance ||
      dot > Math.max(x0 * a, x1 * a) + Math.max(y0 * b, y1 * b) + tolerance
    ) {
      throw new IllustratorValidationError('gradient lies outside the Illustrator canvas', 'illustrator-model');
    }
    const [subpath] = item.geometry.subpaths;
    const ramp = subpath === undefined ? undefined : gradientRamp(subpath, start, end, [0, 0]);
    if (ramp === undefined) {
      throw new IllustratorValidationError('a gradient must have a direction and positive outline extent at native precision', 'illustrator-model');
    }
  };
  const subpath = (value: Subpath): void => {
    knownFields(value, ['start', 'segments', 'closed', 'anchors'], 'subpath');
    optionalBoolean(value.closed, 'subpath closed');
    const anchors: unknown = value.anchors;
    if (anchors !== undefined && anchors !== 'corner' && anchors !== 'tangent') {
      throw new IllustratorValidationError('subpath anchors must be corner or tangent', 'illustrator-model');
    }
    point(value.start);
    const segments: unknown = value.segments;
    if (!Array.isArray(segments) || segments.length === 0) {
      throw new IllustratorValidationError('subpath requires at least one segment', 'illustrator-model');
    }
    for (const segment of value.segments) {
      objectValue(segment, 'path segment');
      knownVariant(segment.kind, ['line', 'curve', 'quadratic'], 'path segment');
      point(segment.to);
      if (segment.kind === 'curve') {
        knownFields(segment, ['kind', 'control1', 'control2', 'to', 'anchor'], 'curve segment');
        point(segment.control1);
        point(segment.control2);
      } else if (segment.kind === 'quadratic') {
        knownFields(segment, ['kind', 'control', 'to', 'anchor'], 'quadratic segment');
        point(segment.control);
      } else {
        knownFields(segment, ['kind', 'to', 'anchor'], 'line segment');
      }
      const anchor: unknown = segment.anchor;
      if (anchor !== undefined && anchor !== 'corner' && anchor !== 'smooth') {
        throw new IllustratorValidationError('segment anchor must be corner or smooth', 'illustrator-model');
      }
    }
  };
  const geometry = (value: PathGeometry): void => {
    knownFields(value, ['subpaths', 'fillRule'], 'path geometry');
    const rule: unknown = value.fillRule;
    if (rule !== undefined && rule !== 'nonzero' && rule !== 'evenodd') {
      throw new IllustratorValidationError('fill rule must be nonzero or evenodd', 'illustrator-model');
    }
    const subpaths: unknown = value.subpaths;
    if (!Array.isArray(subpaths) || subpaths.length === 0) {
      throw new IllustratorValidationError('path requires at least one subpath', 'illustrator-model');
    }
    for (const entry of value.subpaths) {
      subpath(entry);
    }
  };
  const checkPath = (item: PathItem): void => {
    knownFields(item, ['kind', 'locked', 'geometry', 'fill', 'stroke', 'transparency'], 'path');
    optionalBoolean(item.locked, 'path locked');
    geometry(item.geometry);
    if (item.fill === undefined && item.stroke === undefined) {
      throw new IllustratorValidationError('path requires a fill or stroke', 'illustrator-model');
    }
    if (item.fill !== undefined) {
      knownFields(item.fill, ['paint', 'overprint'], 'fill');
      optionalBoolean(item.fill.overprint, 'fill overprint');
      objectValue(item.fill.paint, 'fill paint');
      if (item.fill.paint.kind === 'gradient') {
        checkGradientFill(item, item.fill.paint, item.fill.overprint);
      } else {
        checkPaint(item.fill.paint);
      }
    }
    if (item.stroke !== undefined) {
      knownFields(item.stroke, ['paint', 'width', 'overprint', 'cap', 'join', 'miterLimit', 'dash'], 'stroke');
      optionalBoolean(item.stroke.overprint, 'stroke overprint');
      objectValue(item.stroke.paint, 'stroke paint');
      const strokeKind: unknown = item.stroke.paint.kind;
      if (strokeKind === 'gradient') {
        throw new IllustratorUnsupportedFeatureError('a gradient cannot paint a stroke', 'illustrator-gradient');
      }
      checkPaint(item.stroke.paint);
      if (exceedsStrokeWidthLimit(positive(item.stroke.width, 'stroke width'))) {
        throw new IllustratorValidationError(`stroke width cannot exceed ${String(STROKE_WIDTH_LIMIT)} points`, 'illustrator-model');
      }
      checkStrokeStyle(item.stroke);
    }
  };
  // ISO 32000-1:2008, 8.4.3.3 to 8.4.3.6: three cap and join styles, dash lengths that are not negative, and a miter limit and dash `strokeStyleProblem` finds nothing against.
  const checkStrokeStyle = ({ cap, join, miterLimit, dash }: Stroke): void => {
    const capValue: unknown = cap;
    if (capValue !== undefined && capValue !== 'butt' && capValue !== 'round' && capValue !== 'projecting') {
      throw new IllustratorValidationError('line cap must be butt, round or projecting', 'illustrator-model');
    }
    const joinValue: unknown = join;
    if (joinValue !== undefined && joinValue !== 'miter' && joinValue !== 'round' && joinValue !== 'bevel') {
      throw new IllustratorValidationError('line join must be miter, round or bevel', 'illustrator-model');
    }
    const limit: unknown = miterLimit;
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit))) {
      throw new IllustratorValidationError('miter limit must be a finite number of at least 1', 'illustrator-model');
    }
    if (dash !== undefined) {
      knownFields(dash, ['array', 'phase'], 'dash pattern');
      const array: unknown = dash.array;
      if (!Array.isArray(array)) {
        throw new IllustratorValidationError('dash array must be an array', 'illustrator-model');
      }
      for (const entry of dash.array) {
        positive(entry, 'dash length');
      }
      coordinate(dash.phase, 'dash phase');
    }
    const problem = strokeStyleProblem({ ...(miterLimit === undefined ? null : { miterLimit }), ...(dash === undefined ? null : { dash }) }, fractionDigits);
    if (problem !== undefined) {
      throw new IllustratorValidationError(problem, 'illustrator-model');
    }
  };
  const checkBounds = (item: RasterItem, bounds: RasterBounds): void => {
    knownFields(bounds, ['x', 'y', 'width', 'height'], 'raster bounds');
    const x = coordinate(bounds.x);
    const y = coordinate(bounds.y);
    const rasterWidth = positive(bounds.width, 'raster width');
    const rasterHeight = positive(bounds.height, 'raster height');
    if (rasterWidth === 0 || rasterHeight === 0) {
      throw new IllustratorValidationError('raster placement must have positive size', 'illustrator-model');
    }
    if (formatNativeNumber(rasterWidth / item.width) === '0' || formatNativeNumber(rasterHeight / item.height) === '0') {
      throw new IllustratorValidationError('raster scale rounds to zero in native data', 'illustrator-model');
    }
    point([x, y]);
    point([x + rasterWidth, y + rasterHeight]);
  };
  // Every corner of the parallelogram is checked against the canvas, since a turned raster's extremes can lie at any of them.
  const checkMatrix = (item: RasterItem & { readonly matrix: RasterMatrix }): void => {
    const { matrix } = item;
    const entries: unknown = matrix;
    if (!Array.isArray(entries) || entries.length !== 6) {
      throw new IllustratorValidationError('raster matrix must have six entries', 'illustrator-model');
    }
    for (const entry of matrix) {
      coordinate(entry, 'raster matrix entry');
    }
    for (const corner of matrixCorners(matrix)) {
      point(corner);
    }
    if (rasterWithoutArea(matrix, item)) {
      throw new IllustratorValidationError('raster matrix must have area as given and as the native copy writes it', 'illustrator-model');
    }
  };
  const checkRaster = (item: RasterItem): void => {
    knownFields(item, ['kind', 'locked', 'width', 'height', 'bounds', 'matrix', 'color', 'alpha', 'transparency'], 'raster');
    optionalBoolean(item.locked, 'raster locked');
    if ((item.bounds === undefined) === (item.matrix === undefined)) {
      throw new IllustratorValidationError('raster requires exactly one of bounds and matrix', 'illustrator-model');
    }
    if (!Number.isSafeInteger(item.width) || !Number.isSafeInteger(item.height) || item.width <= 0 || item.height <= 0) {
      throw new IllustratorValidationError('raster dimensions must be positive integers', 'illustrator-model');
    }
    const pixels = item.width * item.height;
    if (!Number.isSafeInteger(pixels)) {
      throw new IllustratorValidationError('raster pixel count is too large', 'illustrator-model');
    }
    if (item.matrix === undefined) {
      checkBounds(item, item.bounds);
    } else {
      checkMatrix(item);
    }
    const fills = (samples: unknown, components: 1 | 4): boolean => fillsLayout(samples, { width: item.width, height: item.height, components });
    if (item.alpha !== undefined && !fills(item.alpha, 1)) {
      throw new IllustratorValidationError('raster alpha length does not match dimensions', 'illustrator-model');
    }
    objectValue(item.color, 'raster color');
    knownVariant(item.color.space, ['gray', 'cmyk', 'spot', 'process'], 'raster color space');
    if (item.color.space === 'cmyk' || item.color.space === 'gray') {
      knownFields(item.color, ['space', 'samples'], 'device raster');
      if (!fills(item.color.samples, item.color.space === 'gray' ? 1 : 4)) {
        throw new IllustratorValidationError('device sample length does not match dimensions', 'illustrator-model');
      }
    } else if (item.color.space === 'process') {
      knownFields(item.color, ['space', 'swatch', 'samples', 'samplesAre'], 'process raster');
      sampleForm(item.color.samplesAre);
      checkSwatch(item.color.swatch);
      if (!fills(item.color.samples, 1)) {
        throw new IllustratorValidationError('process sample length does not match dimensions', 'illustrator-model');
      }
    } else {
      knownFields(item.color, ['space', 'spot', 'samples', 'samplesAre', 'overprint'], 'spot raster');
      optionalBoolean(item.color.overprint, 'raster overprint');
      // Absent samples are the full tint whatever they would be the complement of, so the form would change nothing and hide a missing plane.
      if (sampleForm(item.color.samplesAre) === 'complement' && item.color.samples === undefined) {
        throw new IllustratorValidationError('a spot raster without samples cannot give them as complements', 'illustrator-model');
      }
      checkSpot(item.color.spot);
      if (item.color.samples === undefined && pixels > FULL_TINT_PIXEL_LIMIT) {
        throw new IllustratorValidationError('raster pixel count is too large', 'illustrator-model');
      }
      if (item.color.samples !== undefined && !fills(item.color.samples, 1)) {
        throw new IllustratorValidationError('spot sample length does not match dimensions', 'illustrator-model');
      }
    }
  };
  const checkPageText = ({ items: outlines, opacity = 1, isolated = false, blendMode = 'Normal' }: Group, text: PageText): void => {
    knownFields(text, ['text', 'font', 'fontSize', 'matrix', 'characterSpacing'], 'page text');
    if (opacity !== 1 || isolated || blendMode !== 'Normal') {
      throw new IllustratorValidationError('a group with page text must be opaque, not isolated and Normal', 'illustrator-model');
    }
    const fills = new Set(outlines.map(item => (item.kind === 'path' && item.stroke === undefined ? solidKey(item.fill) : undefined)));
    if (fills.size !== 1 || fills.has(undefined)) {
      throw new IllustratorValidationError('the items under page text must be paths with one fill and no stroke', 'illustrator-model');
    }
    const {
      text: characters,
      font,
      fontSize,
      characterSpacing = 0,
    }: { readonly text: unknown; readonly font: unknown; readonly fontSize: unknown; readonly characterSpacing?: unknown } = text;
    if (typeof characters !== 'string' || characters === '') {
      throw new IllustratorValidationError('page text must be a string that is not empty', 'illustrator-model');
    }
    if (typeof font !== 'object' || font === null) {
      throw new IllustratorValidationError('page text must have a font of parseOpenTypeFont', 'illustrator-model');
    }
    if (typeof fontSize !== 'number' || !Number.isFinite(fontSize) || fontSize <= 0 || writtenNumber(fontSize, fractionDigits) === 0) {
      throw new IllustratorValidationError('the font size of page text must be a finite number above 0, also as the page writes it', 'illustrator-model');
    }
    if (typeof characterSpacing !== 'number' || !Number.isFinite(characterSpacing)) {
      throw new IllustratorValidationError('the character spacing of page text must be a finite number', 'illustrator-model');
    }
    const [a, b, c, d] = matrixOf(text.matrix, 'the matrix of page text', 'writeIllustratorPdf');
    const written = (entry: number): number => writtenNumber(entry, fractionDigits);
    if (singularMatrix([written(a), written(b), written(c), written(d)])) {
      throw new IllustratorValidationError('the matrix of page text must have area as the page writes it', 'illustrator-model');
    }
  };
  const items = (values: ReadonlyArray<Item>, depth: number): void => {
    if (depth > GROUP_NESTING_LIMIT) {
      throw new IllustratorValidationError(`group nesting cannot exceed ${String(GROUP_NESTING_LIMIT)} levels`, 'illustrator-model');
    }
    const list: unknown = values;
    if (!Array.isArray(list)) {
      throw new IllustratorValidationError('items must be an array', 'illustrator-model');
    }
    for (const item of values) {
      const value: unknown = item;
      if (typeof value !== 'object' || value === null) {
        throw new IllustratorValidationError('item must be an object', 'illustrator-model');
      }
      if ((item.kind === 'path' || item.kind === 'raster') && item.transparency !== undefined) {
        const value = item.transparency;
        knownFields(value, ['opacity', 'blendMode', 'alphaIsShape'], 'object transparency');
        if (value.opacity !== undefined) {
          unitInterval(value.opacity, 'object opacity');
        }
        optionalBoolean(value.alphaIsShape, 'alphaIsShape');
        checkBlendMode(value.blendMode);
      }
      switch (item.kind) {
        case 'path': {
          checkPath(item);
          break;
        }
        case 'raster': {
          checkRaster(item);
          break;
        }
        case 'clipGroup': {
          knownFields(item, ['kind', 'locked', 'clip', 'items'], 'clip group');
          optionalBoolean(item.locked, 'clip group locked');
          geometry(item.clip);
          items(item.items, depth + 1);
          break;
        }
        case 'group': {
          knownFields(item, ['kind', 'locked', 'opacity', 'isolated', 'blendMode', 'items', 'pageText'], 'group');
          optionalBoolean(item.locked, 'group locked');
          checkBlendMode(item.blendMode);
          // An empty array, not a missing one, which `items` refuses.
          if (Array.isArray(item.items) && item.items.length === 0) {
            throw new IllustratorValidationError('group cannot be empty', 'illustrator-model');
          }
          if (item.opacity !== undefined) {
            unitInterval(item.opacity, 'group opacity');
          }
          optionalBoolean(item.isolated, 'group isolated');
          items(item.items, depth + 1);
          if (item.pageText !== undefined) {
            checkPageText(item, item.pageText);
          }
          break;
        }
        default: {
          throw new UnsupportedFeatureError('item kind is unsupported');
        }
      }
    }
  };

  const layers: unknown = document.layers;
  if (!Array.isArray(layers)) {
    throw new IllustratorValidationError('layers must be an array', 'illustrator-model');
  }
  for (const layer of document.layers) {
    knownFields(layer, ['name', 'visible', 'printable', 'locked', 'opacity', 'color', 'items'], 'layer');
    optionalBoolean(layer.visible, 'layer visible');
    optionalBoolean(layer.printable, 'layer printable');
    optionalBoolean(layer.locked, 'layer locked');
    nativeName(layer.name, 'layer name');
    if (layer.opacity !== undefined) {
      unitInterval(layer.opacity, 'layer opacity');
    }
    const color: unknown = layer.color;
    if (
      color !== undefined &&
      // An array's holes are not visited by `every`, so its entries are read by index.
      !(
        Array.isArray(color) &&
        color.length === 3 &&
        [color[0], color[1], color[2]].every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255)
      )
    ) {
      throw new IllustratorValidationError('layer color must hold three bytes', 'illustrator-model');
    }
    items(layer.items, 0);
  }
  checkSwatchesAgainstSpots();
};
