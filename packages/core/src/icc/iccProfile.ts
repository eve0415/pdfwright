import type { TableLut } from './iccLut.ts';
import type { MultiLut } from './iccMultiLut.ts';
import type { IccHeader, IccStructure, IccTagRecord, IccWarning, Xyz } from './iccStructure.ts';
import type { Curve, Matrix3 } from './iccTags.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';

import { readLut } from './iccLut.ts';
import { readMultiLut } from './iccMultiLut.ts';
import { iccSignature } from './iccSignature.ts';
import { colorSpaceChannels, parseBorrowedIccStructure, parseIccStructure } from './iccStructure.ts';
import { readCurve, readSf32, readXyz } from './iccTags.ts';
import { readIccText } from './iccText.ts';

/** Parsed ICC header, optional colour tags, profile bytes, identity, and warnings; `parseIccProfile` accepts at most 24 MiB by default and reports malformed tags with InvalidProfileError under ICC.1:2022, 7.2–7.3, except those no colour transform reads: `desc`, `cprt`, `bkpt` and `chad`, `kTRC` in a profile whose data is not Gray, and `rTRC`, `gTRC` and `bTRC` in one whose data is. A malformed one of these adds a `tag-unreadable` warning, and the value it would give is undefined. */
export interface IccProfile<Buffer extends ArrayBufferLike = ArrayBufferLike> {
  readonly header: IccHeader<Buffer | ArrayBuffer>;
  readonly description: string | undefined;
  readonly copyright: string | undefined;
  readonly mediaWhitePoint: Xyz | undefined;
  readonly mediaBlackPoint: Xyz | undefined;
  readonly chromaticAdaptation: Matrix3 | undefined;
  readonly colorants: { readonly red: Xyz; readonly green: Xyz; readonly blue: Xyz } | undefined;
  readonly trc:
    | { readonly red: Curve<Buffer | ArrayBuffer>; readonly green: Curve<Buffer | ArrayBuffer>; readonly blue: Curve<Buffer | ArrayBuffer> }
    | { readonly gray: Curve<Buffer | ArrayBuffer> }
    | undefined;
  readonly deviceToPcs: Readonly<Partial<Record<0 | 1 | 2, LutTag<Buffer>>>>;
  readonly pcsToDevice: Readonly<Partial<Record<0 | 1 | 2, LutTag<Buffer>>>>;
  readonly identity: Uint8Array<Buffer | ArrayBuffer>;
  readonly bytes: Uint8Array<Buffer>;
  readonly warnings: ReadonlyArray<IccWarning>;
}

/** A parsed table or multi-process lookup tag in an ICC conversion pipeline under ICC.1:2022, 10.10–10.13. */
export type LutTag<Buffer extends ArrayBufferLike = ArrayBufferLike> = TableLut<Buffer> | MultiLut<Buffer>;

/** Sets maxIccProfileBytes to 24 MiB by default and at least 132 bytes; an invalid option raises InvalidArgumentError, while a larger profile raises ResourceLimitError under ICC.1:2022, 7.2. */
export interface ParseIccProfileOptions {
  /** Maximum ICC profile size in bytes before parsing; defaults to 24 MiB and must be at least 132. */
  readonly maxIccProfileBytes?: number;
}

/** Parses an ICC profile, copying at most maxIccProfileBytes of input, 24 MiB by default. */
export const parseIccProfile = (source: Uint8Array, options: ParseIccProfileOptions = {}): IccProfile<ArrayBuffer> =>
  parseProfile(source, options, parseIccStructure);

/** Parses a profile for an immediate probe, borrowing the source bytes for the lifetime of the result. */
export const parseBorrowedIccProfile = (source: Uint8Array): IccProfile => parseProfile(source, {}, parseBorrowedIccStructure);

const parseProfile = <Buffer extends ArrayBufferLike>(
  source: Uint8Array,
  options: ParseIccProfileOptions,
  readStructure: (source: Uint8Array) => IccStructure<Buffer>,
): IccProfile<Buffer> => {
  const maxIccProfileBytes = options.maxIccProfileBytes ?? 24 * 1024 * 1024;
  if (!Number.isSafeInteger(maxIccProfileBytes) || maxIccProfileBytes < 132) {
    throw new InvalidArgumentError('maxIccProfileBytes must be an integer of at least 132');
  }
  if (source.length > maxIccProfileBytes) {
    throw new ResourceLimitError('max-icc-profile-bytes', 'ICC profile exceeds maxIccProfileBytes');
  }
  const structure = readStructure(source);
  if (
    structure.tags.some(tag => (tag.signature.startsWith('D2B') || tag.signature.startsWith('B2D')) && ['0', '1', '2', '3'].includes(tag.signature.charAt(3)))
  ) {
    // ICC.1:2022, 8.10.2 selects DToB/BToD before AToB/BToA; falling back would change the transform.
    throw new UnsupportedFeatureError('ICC multi-process element tags are unsupported', 'icc-mpet');
  }
  const tags = new Map<string, IccTagRecord>(structure.tags.map(tag => [tag.signature, tag]));
  const decodedLuts = new Map<string, LutTag<Buffer>>();
  const xyz = (name: string): Xyz | undefined => {
    const tag = tags.get(name);
    return tag === undefined ? undefined : readXyz(structure.bytes, tag.offset, tag.offset + tag.size);
  };
  const decodedCurves = new Map<string, Curve<ArrayBuffer>>();
  const curve = (name: string): Curve<ArrayBuffer> | undefined => {
    const tag = tags.get(name);
    if (tag === undefined) {
      return undefined;
    }
    // ICC.1:2022, 7.3.1: tags whose offset and size match share one element, so its curve is decoded once.
    const key = `${String(tag.offset)}:${String(tag.size)}`;
    let decoded = decodedCurves.get(key);
    if (decoded === undefined) {
      decoded = readCurve(structure.bytes, tag.offset, tag.offset + tag.size).curve;
      decodedCurves.set(key, decoded);
    }
    return decoded;
  };
  const warnings = [...structure.warnings];
  // Reads a tag that no colour transform uses, so that one with malformed data leaves the profile usable.
  const informational = <Value>(name: string, read: (bytes: Uint8Array, offset: number, limit: number) => Value): Value | undefined => {
    const tag = tags.get(name);
    if (tag === undefined) {
      return undefined;
    }
    try {
      return read(structure.bytes, tag.offset, tag.offset + tag.size);
    } catch (error: unknown) {
      if (!(error instanceof InvalidProfileError)) {
        throw error;
      }
      warnings.push({ code: 'tag-unreadable', offset: error.offset, tag: name });
      return undefined;
    }
  };
  const red = xyz('rXYZ');
  const green = xyz('gXYZ');
  const blue = xyz('bXYZ');
  const readDirection = (prefix: 'A2B' | 'B2A'): Partial<Record<0 | 1 | 2, LutTag<Buffer>>> => {
    const result: Partial<Record<0 | 1 | 2, LutTag<Buffer>>> = {};
    for (const intent of [0, 1, 2] as const) {
      const tag = tags.get(`${prefix}${String(intent)}`);
      if (tag === undefined) {
        continue;
      }
      const type = iccSignature(structure.bytes, tag.offset);
      if ((type === 'mAB ' && prefix === 'B2A') || (type === 'mBA ' && prefix === 'A2B')) {
        throw new InvalidProfileError('ICC LUT type disagrees with direction', 'tag-type-mismatch', { offset: tag.offset, tag: tag.signature });
      }
      const key = `${String(tag.offset)}:${String(tag.size)}`;
      let lut = decodedLuts.get(key);
      if (lut === undefined) {
        // ICC.1:2022, 7.3.1 allows tags to share an element when both its offset and size match.
        lut =
          type === 'mAB ' || type === 'mBA '
            ? readMultiLut(structure.bytes, tag.offset, tag.offset + tag.size)
            : readLut(structure.bytes, tag.offset, tag.offset + tag.size);
        decodedLuts.set(key, lut);
      }
      const input = prefix === 'A2B' ? colorSpaceChannels(structure.header.colorSpace) : colorSpaceChannels(structure.header.pcs);
      const output = prefix === 'A2B' ? colorSpaceChannels(structure.header.pcs) : colorSpaceChannels(structure.header.colorSpace);
      if (structure.bytes[tag.offset + 8] !== input || structure.bytes[tag.offset + 9] !== output) {
        throw new InvalidProfileError('ICC LUT channel count disagrees with header', 'channel-mismatch', { offset: tag.offset, tag: tag.signature });
      }
      result[intent] = lut;
    }
    return result;
  };
  const trc = (): IccProfile<Buffer>['trc'] => {
    // ICC.1:2022, 8.3 to 8.5: a monochrome profile converts through its grayTRC tag and a three-component matrix-based one through its red, green and blue TRC tags, so the other kind's tags are only checked.
    const gray = structure.header.colorSpace === 'Gray';
    for (const name of gray ? ['rTRC', 'gTRC', 'bTRC'] : ['kTRC']) {
      informational(name, () => curve(name));
    }
    if (gray) {
      const grayTrc = curve('kTRC');
      return grayTrc === undefined ? undefined : { gray: grayTrc };
    }
    const redTrc = curve('rTRC');
    const greenTrc = curve('gTRC');
    const blueTrc = curve('bTRC');
    return redTrc === undefined || greenTrc === undefined || blueTrc === undefined ? undefined : { red: redTrc, green: greenTrc, blue: blueTrc };
  };
  return {
    header: structure.header,
    description: informational('desc', readIccText),
    copyright: informational('cprt', readIccText),
    mediaWhitePoint: xyz('wtpt'),
    mediaBlackPoint: informational('bkpt', readXyz),
    chromaticAdaptation: informational('chad', readSf32),
    colorants: red === undefined || green === undefined || blue === undefined ? undefined : { red, green, blue },
    trc: trc(),
    deviceToPcs: readDirection('A2B'),
    pcsToDevice: readDirection('B2A'),
    identity: structure.identity,
    bytes: structure.bytes,
    warnings,
  };
};

/** Refuses a profile parsed with a malformed tag that no colour transform reads, for a use that needs a conforming profile rather than only its colour transforms. */
export const refuseUnreadableTags = (profile: IccProfile): void => {
  const unreadable = profile.warnings.find(warning => warning.code === 'tag-unreadable');
  if (unreadable !== undefined) {
    const { offset, tag = '' } = unreadable;
    throw new InvalidProfileError(`invalid ICC ${tag} tag`, 'bad-tag-data', { offset, tag });
  }
};
