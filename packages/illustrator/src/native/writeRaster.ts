import type { RasterItem } from '../model/illustratorDocument.ts';
import type { NativeCompatibility } from './nativeCompatibility.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { UnsupportedFeatureError, md5 } from '@pdfwright/core';

import { allocateBytes } from '../allocateBytes.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';
import { invertedSamples } from '../model/invertedSamples.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';
import { nameBasedUuidOfDigest } from './nameBasedUuid.ts';
import { escapeNativeString } from './nativeString.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';
import { writeSwatchFill } from './writeSwatchFill.ts';

export interface NativeRasterOptions {
  readonly itemPath: string;
  readonly yOffset?: number;
  readonly compatibility?: NativeCompatibility;
}

const encoder = new TextEncoder();
const number = coordinateNumber;

const writeUuid = (writer: NativeWriter, key: string, uuid: string): void => {
  writer.raw(encoder.encode('%_'));
  writer.raw(escapeNativeString(uuid, 'ascii'));
  writer.line(` /UnicodeString (${key}) ,`);
};

/** The tokens of a raster's placement matrix as the native copy stores them: the per-pixel scales and the image's top-left corner, with y moved by `yOffset`. */
export const rasterMatrix = (item: RasterItem, yOffset: number): readonly [string, string, string, string, string, string] => {
  const scaleX = number(item.bounds.width) / item.width;
  const scaleY = number(item.bounds.height) / item.height;
  const tx = number(item.bounds.x);
  const ty = number(item.bounds.y) + number(item.bounds.height) + yOffset;
  const zero = formatNativeNumber(0);
  return [formatNativeNumber(scaleX), zero, zero, formatNativeNumber(scaleY), formatNativeNumber(tx), formatNativeNumber(ty)];
};

/** How the native copy holds a raster's colour plane. */
interface NativeColorPlane {
  /** The bytes stored, one for each component of each pixel. */
  readonly stored: Uint8Array;
  /** The bytes the plane's identifier is derived from. */
  readonly identified: Uint8Array;
  readonly components: '1' | '4';
  /** The placement line's kind: 0 for CMYK, 3 for a one-component plate whose ink amounts are stored as given, and 2 for one stored as 255 less each ink amount. */
  readonly kind: '0' | '2' | '3';
}

const colorPlane = (item: RasterItem, compatibility: NativeCompatibility): NativeColorPlane => {
  const { color } = item;
  switch (color.space) {
    case 'cmyk': {
      return { stored: color.samples, identified: color.samples, components: '4', kind: '0' };
    }
    case 'spot': {
      const samples = color.samples ?? allocateBytes(item.width * item.height, 'opaque spot raster samples').fill(255);
      return compatibility === 'illustrator-17'
        ? { stored: invertedSamples(samples), identified: samples, components: '1', kind: '2' }
        : { stored: samples, identified: samples, components: '1', kind: '3' };
    }
    case 'process': {
      return { stored: invertedSamples(color.samples), identified: color.samples, components: '1', kind: '2' };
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
  if (color.space === 'cmyk') {
    writer.line('/DeviceCMYK XN');
    return;
  }
  const [components, name, space] =
    color.space === 'spot'
      ? ([color.spot.alternate.components, color.spot.name, '/Separation'] as const)
      : ([color.swatch.cmyk, color.swatch.name, '/Process'] as const);
  writer.line(`1 [${components.map(component => formatNativeNumber(component)).join(' ')} /DeviceCMYK`, { utf8: name }, `${space}] XC`);
};

/** Writes one CMYK, spot or process-swatch raster with raw colour bytes and a separate alpha plane. A process-swatch raster takes the form of files saved by Illustrator at compatibility 17. */
export const writeRaster = (writer: NativeWriter, item: RasterItem, options: NativeRasterOptions): void => {
  const compatibility = options.compatibility ?? 'pdf';
  const { stored, identified, components, kind } = colorPlane(item, compatibility);
  const colorIdentity = md5(identified);
  const alphaIdentity = md5(item.alpha);
  const oneComponent = components === '1';
  const tokens = rasterMatrix(item, options.yOffset ?? 0);
  const matrix = `[ ${tokens.join(' ')} ]`;
  writeRasterFill(writer, item);
  writer.line('0 1 0 0 0 Xy');
  writer.line('0 J 0 j 1 w 10 M []0 d');
  writer.line('0 XR');
  writer.line('%AI5_File:');
  writer.line('%AI5_BeginRaster');
  // Files saved at compatibility 17 give every embedded raster with an alpha plane the flag 1.
  writer.line(oneComponent || compatibility === 'illustrator-17' ? '() 1 XG' : '() 0 XG');
  writeColorDeclaration(writer, item);
  const size = `${String(item.width)} ${String(item.height)}`;
  writer.line(`${matrix} ${size} ${kind} Xh`);
  writer.line(`${matrix} 0 0 ${size} ${size} 8 ${components} 1 ${oneComponent ? '16' : '18'} 1 ${kind} 4 4 0 0`);
  writer.line(`%%BeginData: ${String(3 + stored.length)}`);
  writer.raw(encoder.encode('XI\n'));
  writer.plane(stored, colorIdentity);
  writer.plane(item.alpha, alphaIdentity);
  writer.line('%%EndData');
  writer.line('XH');
  if (compatibility === 'pdf') {
    writer.line('%AI17_Begin_Content_if_version_gt:24 17');
    writer.line('72 72 Xr');
    writer.line('%AI17_End_Versioned_Content');
  }
  writer.line('%AI5_EndRaster');
  writer.line(oneComponent ? 'F' : 'N');
  writer.line('%_/ArtDictionary :');
  writer.line(`%_${tokens[0]} /Real (Raster Art Original Scale) ,`);
  writeUuid(writer, 'AI24 ImageRawDataUUID', nameBasedUuidOfDigest('raster-color', colorIdentity, options.itemPath));
  writeUuid(writer, 'AI24 ImageAlphaRawDataUUID', nameBasedUuidOfDigest('raster-alpha', alphaIdentity, options.itemPath));
  writer.line('%_;');
  writer.line('%_');
};
