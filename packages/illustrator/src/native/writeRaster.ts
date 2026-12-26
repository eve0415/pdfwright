import type { RasterItem, RasterPlacement, RasterSamples } from '../model/illustratorDocument.ts';
import type { RasterPlaneStore } from '../model/rasterPlanes.ts';
import type { NativeCompatibility } from './nativeCompatibility.ts';
import type { NativePlane, NativeWriter } from './nativeWriter.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';

import { coordinateNumber } from '../model/coordinateNumber.ts';
import { invertedSamples } from '../model/invertedSamples.ts';
import { checkPlaneLayout, createRasterPlaneStore, runIdentity, sampleBytes, sampleIdentity } from '../model/rasterPlanes.ts';

import { objectLine } from './blendModeCodes.ts';
import { formatNativeNumber } from './formatNativeNumber.ts';
import { nameBasedUuid, nameBasedUuidOfDigest } from './nameBasedUuid.ts';
import { escapeNativeString } from './nativeString.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';
import { writeSwatchFill } from './writeSwatchFill.ts';

export interface NativeRasterOptions {
  readonly itemPath: string;
  readonly yOffset?: number;
  readonly compatibility?: NativeCompatibility;
  /** The compressed planes of the write; a fresh store is used when omitted. */
  readonly planes?: RasterPlaneStore;
}

const encoder = new TextEncoder();
const number = coordinateNumber;

const writeUuid = (writer: NativeWriter, key: string, uuid: string): void => {
  writer.raw(encoder.encode('%_'));
  writer.raw(escapeNativeString(uuid, 'ascii'));
  writer.line(` /UnicodeString (${key}) ,`);
};

/** The pixel size of a raster, read once so that its samples, byte counts, size lines and scales agree. */
interface RasterSize {
  readonly width: number;
  readonly height: number;
}

/**
 * The tokens of a raster's placement matrix as the native copy stores them: the per-pixel scales for a raster of `size` and the image's top-left corner, with y moved by `yOffset`.
 * The `Xh` of Illustrator's `Adobe_ColorImage_AI6` procset concatenates this matrix and images the samples through `[W 0 0 -H 0 0]`, so sample (i, j), rows counted down, lands at N·(i, −j); an image matrix M puts it at M·(i/W, 1 − j/H) (ISO 32000-1:2008, 8.9.4), so N is `[a/W b/W c/H d/H e+c f+d]`.
 */
export const rasterMatrix = (
  item: RasterPlacement,
  { width, height }: RasterSize,
  yOffset: number,
): readonly [string, string, string, string, string, string] => {
  if (item.matrix !== undefined) {
    const [a, b, c, d, e, f] = item.matrix;
    return [
      formatNativeNumber(number(a) / width),
      formatNativeNumber(number(b) / width),
      formatNativeNumber(number(c) / height),
      formatNativeNumber(number(d) / height),
      formatNativeNumber(number(e) + number(c)),
      formatNativeNumber(number(f) + number(d) + yOffset),
    ];
  }
  const scaleX = number(item.bounds.width) / width;
  const scaleY = number(item.bounds.height) / height;
  const tx = number(item.bounds.x);
  const ty = number(item.bounds.y) + number(item.bounds.height) + yOffset;
  const zero = formatNativeNumber(0);
  return [formatNativeNumber(scaleX), zero, zero, formatNativeNumber(scaleY), formatNativeNumber(tx), formatNativeNumber(ty)];
};

// The length of the matrix's first column, the scale of a pixel along a row, which an upright raster stores as its first token.
const originalScale = ([scaleX, skewY]: readonly [string, string, ...Array<string>]): string => {
  if (skewY === '0') {
    return scaleX.replace('-', '');
  }
  const [x, y] = [Number(scaleX), Number(skewY)];
  return formatNativeNumber(Math.sqrt(x * x + y * y));
};

/** How the native copy holds a raster's colour plane. */
interface NativeColorPlane {
  readonly samples: RasterSamples;
  readonly components: 1 | 4;
  /** The placement line's kind: 0 for gray or CMYK, 3 for a one-component plate whose ink amounts are stored as given, and 2 for one stored as 255 less each ink amount. */
  readonly kind: '0' | '2' | '3';
  /** Whether the samples give 255 less each ink amount. */
  readonly complement: boolean;
}

const colorPlane = ({ color }: RasterItem, { width, height }: RasterSize, planes: RasterPlaneStore, compatibility: NativeCompatibility): NativeColorPlane => {
  switch (color.space) {
    case 'gray': {
      return { samples: color.samples, components: 1, kind: '0', complement: false };
    }
    case 'cmyk': {
      return { samples: color.samples, components: 4, kind: '0', complement: false };
    }
    case 'spot': {
      // Files saved by Illustrator 28 to 31 use kind 3 for ink and kind 2 for complements.
      // Keep the supplied packing on RGB-alternate plates so attaching one never needs an inverted run.
      const complement = color.samplesAre === 'complement';
      const inverted = color.spot.alternate.space === 'rgb' ? complement : compatibility === 'illustrator-17';
      return {
        samples: color.samples ?? planes.fullTint(width, height, compatibility),
        components: 1,
        kind: inverted ? '2' : '3',
        complement,
      };
    }
    case 'process': {
      return { samples: color.samples, components: 1, kind: '2', complement: color.samplesAre === 'complement' };
    }
    default: {
      throw new UnsupportedFeatureError('unknown Illustrator raster colour space');
    }
  }
};

// The fill paint a one-component raster tints, which the native copy sets before it.
const writeRasterFill = (writer: NativeWriter, { color }: RasterItem): void => {
  if (color.space === 'spot') {
    writer.line('0 O');
    writeSpotPaint(writer, color.spot, 1, 'fill');
  } else if (color.space === 'process') {
    writer.line('0 O');
    writeSwatchFill(writer, color.swatch);
  }
};

const writeColorDeclaration = (writer: NativeWriter, { color }: RasterItem): void => {
  // Files saved by Illustrator 28 to 31 declare gray directly and give XC the CMYK values of the fill even for an RGB alternate.
  if (color.space === 'gray') {
    writer.line('/DeviceGray XN');
    return;
  }
  if (color.space === 'cmyk') {
    writer.line('/DeviceCMYK XN');
    return;
  }
  const [components, name, space] =
    color.space === 'spot'
      ? ([color.spot.alternate.space === 'rgb' ? color.spot.alternate.nativeCmyk : color.spot.alternate.components, color.spot.name, '/Separation'] as const)
      : ([color.swatch.cmyk, color.swatch.name, '/Process'] as const);
  writer.line(`1 [${components.map(component => formatNativeNumber(component)).join(' ')} /DeviceCMYK`, { utf8: name }, `${space}] XC`);
};

/** Writes one gray, CMYK, spot or process-swatch raster with raw colour bytes and an optional separate alpha plane. A process-swatch raster takes the form of files saved by Illustrator at compatibility 17. */
export const writeRaster = (writer: NativeWriter, item: RasterItem, options: NativeRasterOptions): void => {
  const compatibility = options.compatibility ?? 'pdf';
  const planes = options.planes ?? createRasterPlaneStore();
  const { width, height } = item;
  const { samples, components, kind, complement } = colorPlane(item, { width, height }, planes, compatibility);
  const oneComponent = components === 1;
  // The identity of a plane and the role its identifier is made under, which names what the identity digests, so that equal digests of samples of opposite meaning, or of a checksum and of samples, give different identifiers (RFC 9562, 6.5).
  const nativePlane = (values: RasterSamples, count: 1 | 4, role: string, inverted: boolean): { readonly plane: NativePlane; readonly role: string } => {
    const layout = { width, height, components: count };
    // Every compatibility declares the byte count from the layout, including the one that copies the samples uncompressed.
    checkPlaneLayout(values, layout);
    const compressed = () => planes.plane(values, layout);
    // The form of compatibility 17 is written from compressed planes, so its identifiers come from the digests made as those were compressed; a plane made without a digest is identified by its checksum in both forms, so that it is not inflated for its identifier.
    const { digest, checksum } = compatibility === 'illustrator-17' ? runIdentity(compressed().run) : sampleIdentity(values);
    return {
      plane: {
        byteLength: width * height * count,
        identity: digest,
        bytes: () => (inverted ? invertedSamples(sampleBytes(values)) : sampleBytes(values)),
        run: () => (inverted ? planes.inverted(compressed()) : compressed().run),
      },
      role: checksum ? `${role}-adler32` : role,
    };
  };
  // Kind 2 stores 255 less each ink amount, so ink samples are inverted for it and complement samples stored as they are, and kind 3 the other way round.
  const color = nativePlane(samples, components, complement ? 'raster-color-complement' : 'raster-color', (kind === '2') !== complement);
  const alpha = item.alpha === undefined ? undefined : nativePlane(item.alpha, 1, 'raster-alpha', false);
  const tokens = rasterMatrix(item, { width, height }, options.yOffset ?? 0);
  const matrix = `[ ${tokens.join(' ')} ]`;
  writeRasterFill(writer, item);
  writer.line(objectLine(item.transparency));
  writer.line('0 J 0 j 1 w 10 M []0 d');
  writer.line('0 XR');
  writer.line('%AI5_File:');
  writer.line('%AI5_BeginRaster');
  // Files saved at compatibility 17 give every embedded raster with an alpha plane the flag 1.
  writer.line(oneComponent || compatibility === 'illustrator-17' ? '() 1 XG' : '() 0 XG');
  writeColorDeclaration(writer, item);
  // In files saved by Illustrator 28 to 31 bit 4 marks a separate alpha plane and bit 1 marks CMYK.
  const flags = (alpha === undefined ? 0 : 16) + (oneComponent ? 0 : 2);
  const size = `${String(width)} ${String(height)}`;
  writer.line(`${matrix} ${size} ${kind} Xh`);
  writer.line(`${matrix} 0 0 ${size} ${size} 8 ${String(components)} ${alpha === undefined ? '0' : '1'} ${String(flags)} 1 ${kind} 4 4 0 0`);
  writer.line(`%%BeginData: ${String(3 + color.plane.byteLength)}`);
  writer.raw(encoder.encode('XI\n'));
  writer.plane(color.plane);
  if (alpha !== undefined) {
    writer.plane(alpha.plane);
  }
  writer.line('%%EndData');
  writer.line('XH');
  if (compatibility === 'pdf') {
    writer.line('%AI17_Begin_Content_if_version_gt:24 17');
    writer.line('72 72 Xr');
    writer.line('%AI17_End_Versioned_Content');
  }
  writer.line('%AI5_EndRaster');
  writer.line(kind === '0' ? 'N' : 'F');
  writer.line('%_/ArtDictionary :');
  writer.line(`%_${originalScale(tokens)} /Real (Raster Art Original Scale) ,`);
  writeUuid(writer, 'AI24 ImageRawDataUUID', nameBasedUuidOfDigest(color.role, color.plane.identity, options.itemPath));
  writeUuid(
    writer,
    'AI24 ImageAlphaRawDataUUID',
    alpha === undefined
      ? nameBasedUuid('raster-no-alpha', new Uint8Array(), options.itemPath)
      : nameBasedUuidOfDigest(alpha.role, alpha.plane.identity, options.itemPath),
  );
  writer.line('%_;');
  writer.line('%_');
};
