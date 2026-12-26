import type { IllustratorDocument, Item, Paint, ProcessSwatch, RasterSamples, SpotColor } from '../model/illustratorDocument.ts';
import type { PreparedDocument } from '../model/prepareDocument.ts';
import type { NativeCompatibility } from './nativeCompatibility.ts';
import type { NativeOrigin } from './nativeOrigin.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { InvalidArgumentError, add, formatInteger, multiply, pt, subtract } from '@pdfwright/core';
import { isUint8Array } from '@pdfwright/core/codec';

import { integerBounds } from '../geometry/bounds.ts';
import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { CANVAS_CENTRE, CANVAS_SIZE, rulerOrigin } from '../model/canvas.ts';
import { firstArtboard } from '../model/firstArtboard.ts';
import { PROCESS_PLATES, swatchNameKey, swatchPlate } from '../model/processSwatch.ts';
import { complementHasInk } from '../model/rasterPlanes.ts';
import { DEFAULT_REGISTRATION_NAME } from '../model/validateDocument.ts';
import { formatNativeNumber, nativeFractionDigits } from '../syntax/formatNativeNumber.ts';
import { escapeNativeString } from '../syntax/nativeString.ts';

import { nativeArtBounds } from './nativeArtBounds.ts';

export interface HeaderOptions {
  readonly creator?: string;
  readonly nativeOrigin?: NativeOrigin;
  readonly compatibility?: NativeCompatibility;
  readonly prepared?: PreparedDocument;
}

export interface DocumentColors {
  readonly spots: ReadonlyArray<SpotColor>;
  /** The process swatches that rasters tint, in the order of their names' UTF-8 bytes. */
  readonly swatches: ReadonlyArray<ProcessSwatch>;
  readonly process: ReadonlyArray<string>;
  /** Whether a path paints registration, on a visible layer or not, so that the header and the palette list the registration swatch. */
  readonly registration: boolean;
}

const encoder = new TextEncoder();
const ALL_PLATES = (1 << PROCESS_PLATES.length) - 1;
const number = coordinateNumber;

// The native copy names a spot or swatch by `name` in UTF-8, and lists each kind in the order of those bytes.
const inNameOrder = <T>(named: ReadonlyMap<string, T>): Array<T> =>
  [...named].toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, value]) => value);

export const documentColors = (document: IllustratorDocument): DocumentColors => {
  const spots = new Map<string, SpotColor>();
  const swatches = new Map<string, ProcessSwatch>();
  const used = new Set<string>();
  let registration = false;
  const paint = (value: Paint, visible: boolean): void => {
    if (value.kind === 'spot') {
      spots.set(swatchNameKey(value.spot.name), value.spot);
    } else if (value.kind === 'registration') {
      registration = true;
      // Registration puts its tint on every plate (ISO 32000-1:2008, 8.6.6.4).
      if (visible && (value.tint ?? 1) > 0) {
        for (const plate of PROCESS_PLATES) {
          used.add(plate);
        }
      }
    } else if (visible) {
      for (const [index, component] of value.cmyk.entries()) {
        if (component > 0) {
          used.add(PROCESS_PLATES[index] ?? '');
        }
      }
    }
  };
  // Sample `index` belongs to plate `index % 4`, and only whether each plate has a nonzero sample is read, so the scan ends once all four have.
  const scanRaster = (samples: RasterSamples): void => {
    if (!isUint8Array(samples)) {
      for (const [index, plate] of PROCESS_PLATES.entries()) {
        if (samples.nonzero[index] === true) {
          used.add(plate);
        }
      }
      return;
    }
    let seen = 0;
    for (const [bit, plate] of PROCESS_PLATES.entries()) {
      if (used.has(plate)) {
        seen |= 1 << bit;
      }
    }
    for (let index = 0; index < samples.length && seen !== ALL_PLATES; index++) {
      if ((samples[index] ?? 0) > 0) {
        seen |= 1 << (index & 3);
      }
    }
    for (const [bit, plate] of PROCESS_PLATES.entries()) {
      if ((seen & (1 << bit)) !== 0) {
        used.add(plate);
      }
    }
  };
  const visit = (items: ReadonlyArray<Item>, visible: boolean): void => {
    for (const item of items) {
      switch (item.kind) {
        case 'path': {
          if (item.fill?.paint.kind === 'gradient') {
            for (const stop of item.fill.paint.gradient.stops) {
              paint(stop.color, visible);
            }
          } else if (item.fill !== undefined) {
            paint(item.fill.paint, visible);
          }
          if (item.stroke !== undefined) {
            paint(item.stroke.paint, visible);
          }
          break;
        }
        case 'raster': {
          if (item.color.space === 'spot') {
            spots.set(swatchNameKey(item.color.spot.name), item.color.spot);
          } else if (item.color.space === 'process') {
            const { swatch, samples, samplesAre } = item.color;
            swatches.set(swatchNameKey(swatch.name), swatch);
            const plate = swatchPlate(swatch.cmyk);
            // Ink amounts put ink where a sample is above 0, and their complements where one is below 255, which a plane does not record, so a plane of complements that is not all 0 is read only for a plate not yet listed: inflated in full once to check the stream, and again up to its first sample below 255.
            if (
              visible &&
              plate !== undefined &&
              !used.has(plate) &&
              (samplesAre === 'complement'
                ? complementHasInk(samples)
                : isUint8Array(samples)
                  ? samples.some(sample => sample > 0)
                  : samples.nonzero[0] === true)
            ) {
              used.add(plate);
            }
          } else if (item.color.space === 'gray') {
            // Files saved by Illustrator 28 to 31 list Black even for a white image.
            if (visible) {
              used.add('Black');
            }
          } else if (visible) {
            scanRaster(item.color.samples);
          }
          break;
        }
        case 'clipGroup':
        case 'group': {
          visit(item.items, visible);
          break;
        }
        default: {
          break;
        }
      }
    }
  };
  for (const layer of document.layers) {
    visit(layer.items, layer.visible !== false);
  }
  return {
    spots: inNameOrder(spots),
    swatches: inNameOrder(swatches),
    process: PROCESS_PLATES.filter(name => used.has(name)),
    registration,
  };
};

const writeSpotComments = (writer: NativeWriter, spots: ReadonlyArray<SpotColor>): void => {
  for (const [index, spot] of spots.entries()) {
    writer.line(index === 0 ? '%%DocumentCustomColors:' : '%%+', { utf8: spot.name });
  }
  for (const space of ['cmyk', 'rgb'] as const) {
    let prefix = space === 'cmyk' ? '%%CMYKCustomColor:' : '%%RGBCustomColor:';
    for (const spot of spots) {
      const { alternate } = spot;
      if (alternate.space === space) {
        writer.line(prefix, ...alternate.components.map(formatNativeNumber), { utf8: spot.name });
        prefix = '%%+';
      }
    }
  }
};

// The registration swatch, when a path paints it, comes first, and the process swatches that rasters tint follow.
const writeSwatchComments = (writer: NativeWriter, swatches: ReadonlyArray<ProcessSwatch>, registrationName: string | undefined): void => {
  let prefix = '%%CMYKProcessColor:';
  if (registrationName !== undefined) {
    writer.line(prefix, '1 1 1 1', { utf8: registrationName });
    prefix = '%%+';
  }
  for (const { name, cmyk } of swatches) {
    writer.line(prefix, ...cmyk.map(component => formatNativeNumber(component)), { utf8: name });
    prefix = '%%+';
  }
};

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

/**
 * Rounds a bound down or up to a whole number of units of `fractionDigits` decimal digits.
 * The edges of written points, raster placements and strokes, which reach half a written width either side, all fall on a unit one digit finer, so the bound is first taken to the nearest such unit, which absorbs the binary rounding of the sums behind it without moving an edge the written numbers reach.
 */
const roundOutward = (value: number, fractionDigits: number, toward: 'down' | 'up'): number => {
  const { numerator, denominator } = pt(value);
  const scaled = numerator * 10n ** BigInt(fractionDigits + 1);
  // Dividing bigints truncates toward zero, and the remainder takes the sign of the numerator.
  const remainder = scaled % denominator;
  const finer = scaled / denominator + (2n * (remainder < 0n ? -remainder : remainder) >= denominator ? (scaled < 0n ? -1n : 1n) : 0n);
  let units = finer / 10n;
  if (finer % 10n !== 0n) {
    if (toward === 'down' && finer < 0n) {
      units -= 1n;
    } else if (toward === 'up' && finer > 0n) {
      units += 1n;
    }
  }
  return Number(units) / Number(10n ** BigInt(fractionDigits));
};

const edge = (value: number, toward: 'down' | 'up'): string => formatNativeNumber(roundOutward(value, nativeFractionDigits(value), toward));

/** Writes the native header through `%%EndComments` and returns its byte length for `/AIMetaData`. */
export const writeHeader = (writer: NativeWriter, document: IllustratorDocument, options: HeaderOptions = {}): number => {
  const colors = options.prepared?.colors ?? documentColors(document);
  const artboard = firstArtboard(document);
  const width = number(artboard.width);
  const height = number(artboard.height);
  const current = options.compatibility !== 'illustrator-17';
  // Files saved by Illustrator at compatibility 17 name version 17.0 of the format here, whichever version saved them, and name that one in %%AI8_CreatorVersion.
  const creator = options.creator ?? (current ? '@pdfwright/illustrator' : 'Adobe Illustrator(R) 17.0');
  // A JavaScript caller can pass an array, whose items would each be checked by their first character only.
  const given: unknown = creator;
  if (typeof given !== 'string' || /[^ -~]/u.test(given)) {
    throw new InvalidArgumentError('creator requires printable ASCII');
  }
  const topLeft = options.nativeOrigin === 'artboard-top-left';
  const [rulerX, rulerY] = rulerOrigin(width, height, topLeft);
  // The bounding boxes are taken from the numbers the artwork lines store, so a document read back from those lines writes the same boxes.
  // Without art the boxes are the artboard as the cropmarks store it, which a document read back has.
  const storedWidth = Number(formatNativeNumber(width));
  const storedHeight = Number(formatNativeNumber(height));
  const art = nativeArtBounds(document.layers, topLeft ? -height : 0) ?? {
    minX: 0,
    minY: topLeft ? -storedHeight : 0,
    maxX: storedWidth,
    maxY: topLeft ? 0 : storedHeight,
  };
  // Document Structuring Conventions 3.0, 5.1: %%BoundingBox "encloses all marks painted", so each high-resolution edge is rounded away from the art, and the integer box encloses both the art, which can reach between the units the high-resolution edges are taken to, and the high-resolution box as written.
  const hiRes = { minX: edge(art.minX, 'down'), minY: edge(art.minY, 'down'), maxX: edge(art.maxX, 'up'), maxY: edge(art.maxY, 'up') };
  const [minX, minY, maxX, maxY] = integerBounds({
    minX: Math.min(art.minX, Number(hiRes.minX)),
    minY: Math.min(art.minY, Number(hiRes.minY)),
    maxX: Math.max(art.maxX, Number(hiRes.maxX)),
    maxY: Math.max(art.maxY, Number(hiRes.maxY)),
  });
  writer.line('%!PS-Adobe-3.0 ');
  writer.line(`%%Creator: ${creator}`);
  writer.line('%%AI8_CreatorVersion: 30.8.2');
  writer.line('%%For: () ()');
  writer.raw(encoder.encode('%%Title: '));
  // The title is the literal string's UTF-8 bytes, with only the parentheses and the backslash escaped (PostScript Language Reference, 3.2.2).
  writer.raw(escapeNativeString(document.title ?? ''));
  writer.line();
  const { year, month, day, hour, minute } = document.lastModified;
  writer.line(`%%CreationDate: ${pad(year, 4)}/${pad(month, 2)}/${pad(day, 2)} ${pad(hour, 2)}:${pad(minute, 2)}`);
  writer.line(`%%Canvassize: ${String(CANVAS_SIZE)}`);
  writer.line(`%%BoundingBox: ${String(minX)} ${String(minY)} ${String(maxX)} ${String(maxY)}`);
  writer.line(`%%HiResBoundingBox: ${hiRes.minX} ${hiRes.minY} ${hiRes.maxX} ${hiRes.maxY}`);
  const { spots, swatches, process, registration } = colors;
  if (process.length > 0) {
    writer.line(`%%DocumentProcessColors: ${process.join(' ')}`);
  }
  writer.line(current ? '%AI5_FileFormat 14.0' : '%AI5_FileFormat 13.0');
  writer.line('%AI12_BuildNumber: 7');
  writer.line('%AI3_ColorUsage: Color');
  writer.line('%AI7_ImageSettings: 0');
  writeSpotComments(writer, spots);
  writeSwatchComments(writer, swatches, registration ? (document.registrationName ?? DEFAULT_REGISTRATION_NAME) : undefined);
  writer.line(`%AI3_Cropmarks: 0 ${topLeft ? formatNativeNumber(-height) : '0'} ${formatNativeNumber(width)} ${topLeft ? '0' : formatNativeNumber(height)}`);
  const templateX = CANVAS_CENTRE - rulerX;
  const templateY = topLeft ? rulerY - CANVAS_CENTRE : rulerY + height - CANVAS_CENTRE;
  writer.line(
    `%AI3_TemplateBox: ${formatNativeNumber(templateX)} ${formatNativeNumber(templateY)} ${formatNativeNumber(templateX)} ${formatNativeNumber(templateY)}`,
  );
  const roundedWidth = pt(Number(formatNativeNumber(artboard.width)));
  const roundedHeight = pt(Number(formatNativeNumber(artboard.height)));
  const halfWidth = multiply(roundedWidth, 0.5);
  const halfHeight = multiply(roundedHeight, 0.5);
  const tileBottom = subtract(halfHeight, pt(279.5));
  const tileTop = add(halfHeight, pt(279.5));
  const tile = [
    subtract(halfWidth, pt(403)),
    topLeft ? subtract(tileBottom, roundedHeight) : tileBottom,
    add(halfWidth, pt(380)),
    topLeft ? subtract(tileTop, roundedHeight) : tileTop,
  ];
  writer.line(`%AI3_TileBox: ${tile.map(value => formatNativeNumber(value)).join(' ')}`);
  writer.line('%AI3_DocumentPreview: None');
  writer.line('%AI5_ArtSize: 14400 14400');
  writer.line('%AI5_RulerUnits: 1');
  if (current) {
    writer.line('%AI24_LargeCanvasScale: 1');
  }
  writer.line('%AI9_ColorModel: 2');
  writer.line('%AI5_ArtFlags: 0 0 0 1 0 0 1 0 0');
  writer.line('%AI5_TargetResolution: 800');
  writer.line(`%AI5_NumLayers: ${formatInteger(document.layers.length)}`);
  const viewLeft = Math.round(width / 2 - 954);
  const viewTop = Math.round((topLeft ? -height : height) / 2 + 474);
  const viewPrefix = `${String(viewLeft)} ${String(viewTop)} 1`;
  const openToView = `%AI9_OpenToView: ${viewPrefix} 1908 1024 26 0 0 1926 50 0 0 0 1 1 0 1 1 0 1`;
  if (current) {
    writer.line('%AI17_Begin_Content_if_version_gt:24 4');
    writer.line(`%AI10_OpenToVie: ${viewPrefix} 0 0 0 1908 1024 26 0 0 1926 50 0 0 0 1 1 0 1 1 0 1`);
    writer.line('%AI17_Alternate_Content');
    writer.line(openToView);
    writer.line('%AI17_End_Versioned_Content');
  } else {
    writer.line(openToView);
  }
  writer.line(
    `%AI5_OpenViewLayers: ${document.layers
      .toReversed()
      .map(layer => String((layer.visible === false ? 6 : 7) - (layer.locked === true ? 4 : 0)))
      .join('')}`,
  );
  if (current) {
    writer.line('%AI17_Begin_Content_if_version_gt:24 4');
    writer.line('%AI17_Alternate_Content');
    writer.line('%AI17_End_Versioned_Content');
  }
  writer.line(`%%PageOrigin:0 ${topLeft ? '0' : formatNativeNumber(height)}`);
  writer.line('%AI7_GridSettings: 72 8 72 8 0 0 0.8 0.8 0.8 0.9 0.9 0.9');
  writer.line('%AI9_Flatten: 1');
  writer.line('%AI12_CMSettings: 00.MS');
  writer.line('%%EndComments');
  return writer.offset;
};
