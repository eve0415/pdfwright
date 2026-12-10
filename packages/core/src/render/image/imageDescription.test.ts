import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { StreamBytes } from '../../object/streamBytes.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { ImageDescription, NumbersEntry } from './imageDescription.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ParseError } from '../../error/parseError.ts';
import { PdfDictionaryEntries, pdfArray, pdfInteger, pdfName, pdfReal, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { describeImage, readImageEntries } from './imageDescription.ts';
import { ImageReads } from './imageReads.ts';

const internalsWith = (objects: ReadonlyArray<TestObject>): DocumentInternals => {
  const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  return internals;
};

// The description of an image read from its dictionary or inline parameters, as drawing reads it; an image behind a filter that is not decoded has none.
const readDescription = (
  internals: DocumentInternals,
  source: { readonly dictionary: PdfDictionaryEntries; readonly data: StreamBytes; readonly key: WeakKey },
  stencil: boolean,
  inline: boolean,
): ImageDescription => {
  const read = readImageEntries(internals, source.dictionary, source.data, stencil, inline);
  if (read.kind === 'undecodable') {
    throw new Error(`the image is behind ${read.filter}, which is not decoded`);
  }
  return describeImage(internals, read, source);
};

// The description of the image XObject `number` of a document of `objects`.
const describeXObject = (objects: ReadonlyArray<TestObject>, number: number, stencil = false): ImageDescription =>
  inOperation(() => {
    const internals = internalsWith(objects);
    const object = internals.objects.deref(pdfReference(number, 0));
    if (object?.kind !== 'stream') {
      throw new Error(`object ${String(number)} is not a stream`);
    }
    return readDescription(internals, { dictionary: object.dictionary, data: object.data, key: object }, stencil, false);
  });

const image = (dictionary: string, number = 100): TestObject => ({ number, body: streamBody(dictionary, 'abcdef') });

// A name of 300 bytes as written in a PDF, bytes 0x80 and 0x9F first, then 254 `A` and 44 of `last`, so that two such names differ only past byte 256.
const longName = (last: string): string => `/#80#9F${'A'.repeat(254)}${last.repeat(44)}`;

const entries = (values: Record<string, PdfDirectObject>): PdfDictionaryEntries =>
  new PdfDictionaryEntries(Object.entries(values).map(([key, value]) => [pdfName(key).bytes, value]));

const names = (...values: ReadonlyArray<string>): PdfDirectObject => pdfArray(values.map(value => pdfName(value)));

// The description of an inline image whose parameters arrive with their keys expanded, in a document of `objects`.
const describeInline = (
  parameters: PdfDictionaryEntries,
  objects: ReadonlyArray<TestObject> = [],
  data = Uint8Array.of(1, 2, 3),
  stencil = false,
): ImageDescription => inOperation(() => readDescription(internalsWith(objects), { dictionary: parameters, data, key: data }, stencil, true));

// What a Decode, colour key or Matte entry holds, its items read inside an operation: its numbers, `not-numbers` when an item is not a finite number, or the entry itself when it is not an array or absent.
const readNumbers = (entry: NumbersEntry): ReadonlyArray<number> | 'not-numbers' | 'malformed' | undefined =>
  entry === undefined || entry === 'malformed' ? entry : inOperation(() => entry.read() ?? 'not-numbers');

/** The numbers of a mask's arrays, each read as readNumbers reads it. */
interface MaskNumbers {
  readonly decode?: ReturnType<typeof readNumbers>;
  readonly matte?: ReturnType<typeof readNumbers>;
  readonly ranges?: ReturnType<typeof readNumbers>;
}

// The numbers of an image's mask's Decode and Matte, or of its colour key; undefined for an image with no mask.
const maskNumbers = (description: ImageDescription): MaskNumbers | undefined => {
  const { mask } = description;
  if (mask?.kind === 'soft-mask') {
    return { decode: readNumbers(mask.decode), matte: readNumbers(mask.matte) };
  }
  if (mask?.kind === 'stencil-mask') {
    return { decode: readNumbers(mask.decode) };
  }
  return mask?.kind === 'colour-key' ? { ranges: readNumbers(mask.ranges) } : undefined;
};

const filterNames = (description: ImageDescription): ReadonlyArray<string> => description.stream.filters.map(filter => filter.name);

const readRealWidth = (): ImageDescription => describeInline(entries({ Width: pdfReal(2), Height: pdfInteger(1), BitsPerComponent: pdfInteger(8) }));

const readNumberFilter = (): ImageDescription => describeXObject([image('/Width 1/Height 1/BitsPerComponent 8/Filter 5')], 100);

// The description of an image whose soft mask has the entry `matte`.
const masked = (matte: string): ImageDescription =>
  describeXObject([image('/Width 4/Height 3/BitsPerComponent 8/SMask 101 0 R', 100), image(`/Width 2/Height 5/BitsPerComponent 8${matte}`, 101)], 100);

describe('readImageEntries and describeImage', () => {
  it("reads an image XObject's grid, Decode and filters, keyed to its stream object", () => {
    const description = inOperation(() => {
      const internals = internalsWith([
        image('/Width 3/Height 2/BitsPerComponent 4/Decode[1 0]/Filter[/ASCIIHexDecode/FlateDecode]/DecodeParms[null<</Predictor 2/Columns 3>>]'),
      ]);
      const object = internals.objects.deref(pdfReference(100, 0));
      if (object?.kind !== 'stream') {
        throw new Error('object 100 is not a stream');
      }
      const read = readDescription(internals, { dictionary: object.dictionary, data: object.data, key: object }, false, false);
      return { read, object };
    });
    const { read, object } = description;
    expect({
      width: read.width,
      height: read.height,
      bits: read.bitsPerComponent,
      stencil: read.stencil,
      decode: readNumbers(read.decode),
      mask: read.mask,
    }).toStrictEqual({
      width: 3,
      height: 2,
      bits: 4,
      stencil: false,
      decode: [1, 0],
      mask: undefined,
    });
    expect(filterNames(read)).toStrictEqual(['ASCIIHexDecode', 'FlateDecode']);
    expect(read.stream.filters.map(filter => filter.parameters?.get(pdfName('Predictor').bytes))).toStrictEqual([undefined, pdfInteger(2)]);
    expect([read.stream.key, read.stream.data, read.stream.dictionary]).toStrictEqual([object, object.data, object.dictionary]);
    expect(read.stream.key).toBe(object);
  });

  it("expands the abbreviated filter names an inline image's parameters give (ISO 32000-1:2008, 8.9.7, Table 94), keyed to its data", () => {
    const data = Uint8Array.of(9, 8, 7);
    const read = describeInline(
      entries({ Width: pdfInteger(1), Height: pdfInteger(3), BitsPerComponent: pdfInteger(8), Filter: names('AHx', 'A85', 'LZW', 'Fl', 'RL', 'DCT') }),
      [],
      data,
    );
    expect(filterNames(read)).toStrictEqual(['ASCIIHexDecode', 'ASCII85Decode', 'LZWDecode', 'FlateDecode', 'RunLengthDecode', 'DCTDecode']);
    expect([read.width, read.height, read.bitsPerComponent]).toStrictEqual([1, 3, 8]);
    expect(read.stream.key).toBe(data);
  });

  it('gives the first filter that is not decoded, abbreviated as CCF, before reading a grid the image leaves out (ISO 32000-1:2008, 8.9.5, Table 89)', () => {
    const parameters = entries({ Width: pdfInteger(1), Filter: names('Fl', 'CCF', 'JPXDecode') });
    expect(inOperation(() => readImageEntries(internalsWith([]), parameters, Uint8Array.of(1), false, true))).toStrictEqual({
      kind: 'undecodable',
      filter: 'CCITTFaxDecode',
    });
  });

  it('gives an image mask a BitsPerComponent of 1 when it has none, keeps one it gives for the caller to judge, and reads no mask for it (ISO 32000-1:2008, Table 89)', () => {
    const objects = [
      image('/Width 2/Height 2/ImageMask true/Mask[0 0]', 100),
      image('/Width 2/Height 2/ImageMask true/BitsPerComponent 2', 101),
      image('/Width 2/Height 2/Mask[0 0]', 102),
    ];
    const defaulted = describeXObject(objects, 100, true);
    const given = describeXObject(objects, 101, true);
    expect([defaulted.stencil, defaulted.bitsPerComponent, defaulted.mask]).toStrictEqual([true, 1, undefined]);
    expect([given.stencil, given.bitsPerComponent]).toStrictEqual([true, 2]);
    // An image that is not a stencil mask has no default depth.
    expect(() => describeXObject(objects, 102)).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
  });

  it('reads an SMask, with its own grid, Decode and Matte, over a Mask', () => {
    const read = describeXObject(
      [
        image('/Width 4/Height 3/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 101 0 R/Mask[0 0 0 0 0 0]', 100),
        image('/Width 2/Height 5/ColorSpace/DeviceGray/BitsPerComponent 16/Decode[1 0.2]/Matte[0.3 0.6 0.1]', 101),
      ],
      100,
    );
    expect(read.mask).toStrictEqual(expect.objectContaining({ kind: 'soft-mask', width: 2, height: 5, bitsPerComponent: 16 }));
    expect(maskNumbers(read)).toStrictEqual({ decode: [1, 0.2], matte: [0.3, 0.6, 0.1] });
  });

  it("gives a soft mask's Matte that is an array holding a name with its count, its items reading as no numbers, and one that is not an array as malformed, for the plan to judge", () => {
    const named = masked('/Matte[0.3/Red 0.1]');
    expect([named.mask?.kind === 'soft-mask' ? named.mask.matte : undefined, maskNumbers(named), maskNumbers(masked('/Matte 0.3'))]).toStrictEqual([
      expect.objectContaining({ count: 3 }),
      { decode: undefined, matte: 'not-numbers' },
      { decode: undefined, matte: 'malformed' },
    ]);
  });

  it('reads a Mask stream as a stencil mask of its own size, one bit a sample unless it says otherwise (ISO 32000-1:2008, 8.9.6.3)', () => {
    const read = describeXObject(
      [image('/Width 4/Height 3/BitsPerComponent 8/Mask 101 0 R', 100), image('/Width 5/Height 7/ImageMask true/Decode[1 0]', 101)],
      100,
    );
    expect(read.mask).toStrictEqual(expect.objectContaining({ kind: 'stencil-mask', width: 5, height: 7, bitsPerComponent: 1 }));
    expect(maskNumbers(read)).toStrictEqual({ decode: [1, 0] });
  });

  it('reads a Mask array as a colour key, following references to its numbers (ISO 32000-1:2008, 8.9.6.4)', () => {
    const read = describeXObject([image('/Width 4/Height 3/BitsPerComponent 8/Mask[10 20 30 101 0 R 50 60]', 100), { number: 101, body: '40' }], 100);
    expect([read.mask?.kind, maskNumbers(read), read.ignoredMasks]).toStrictEqual(['colour-key', { ranges: [10, 20, 30, 40, 50, 60] }, []]);
  });

  it('reads a Mask array that holds something other than numbers as a colour key whose items read as no numbers, for the plan to judge', () => {
    const read = describeXObject([image('/Width 4/Height 3/BitsPerComponent 8/Mask[10 20/Thirty 40]', 100)], 100);
    expect([read.mask?.kind, maskNumbers(read), read.ignoredMasks]).toStrictEqual(['colour-key', { ranges: 'not-numbers' }, []]);
  });

  it.each([
    // ISO 32000-1:2008, 7.3.9: a null entry, and a reference to an object that does not exist, are absent.
    ['null entries', '/SMask null/Mask null', []],
    ['references to no object', '/SMask 900 0 R/Mask 901 0 R', []],
    ['an SMask that is a number and a Mask that is a name', '/SMask 5/Mask/None', ['SMask', 'Mask']],
    ['an SMask that is a dictionary and a Mask that is a number', '/SMask<</Width 1/Height 1/BitsPerComponent 8>>/Mask 5', ['SMask', 'Mask']],
  ] as const)('lists as ignored the SMask and Mask entries of a type Table 89 does not allow: %s', (_name, masks, ignored) => {
    const read = describeXObject([image(`/Width 4/Height 3/BitsPerComponent 8${masks}`, 100)], 100);
    expect([read.mask, read.ignoredMasks]).toStrictEqual([undefined, ignored]);
  });

  it('reads a mask stream behind a filter that is not decoded as undecodable before its grid, which a JPXDecode SMask may leave out (ISO 32000-1:2008, Table 89)', () => {
    const soft = describeXObject([image('/Width 4/Height 3/BitsPerComponent 8/SMask 101 0 R', 100), image('/Filter/JPXDecode', 101)], 100);
    const stencil = describeXObject(
      [image('/Width 4/Height 3/BitsPerComponent 8/Mask 101 0 R', 100), image('/ImageMask true/Filter[/FlateDecode/JBIG2Decode]', 101)],
      100,
    );
    expect([soft.mask, stencil.mask]).toStrictEqual([
      { kind: 'undecodable-mask', of: 'soft-mask', filter: 'JPXDecode' },
      { kind: 'undecodable-mask', of: 'stencil-mask', filter: 'JBIG2Decode' },
    ]);
  });

  it("spells an image's or its mask's filter name that names no filter by its first 256 bytes, one character a byte", () => {
    const spelled = `\u0080\u009F${'A'.repeat(254)}`;
    const own = inOperation(() => {
      const internals = internalsWith([image(`/Width 1/Height 1/BitsPerComponent 8/Filter${longName('B')}`, 100)]);
      const object = internals.objects.deref(pdfReference(100, 0));
      if (object?.kind !== 'stream') {
        throw new Error('object 100 is not a stream');
      }
      return readImageEntries(internals, object.dictionary, object.data, false, false);
    });
    const soft = describeXObject([image('/Width 4/Height 3/BitsPerComponent 8/SMask 101 0 R', 100), image(`/Filter${longName('C')}`, 101)], 100);
    expect([own, soft.mask]).toStrictEqual([
      { kind: 'undecodable', filter: spelled },
      { kind: 'undecodable-mask', of: 'soft-mask', filter: spelled },
    ]);
  });

  it('keeps one spelling of the filter names that name no filter in an image and in its mask, the first, which its warning quotes', () => {
    // Two names of 301 bytes that differ in their first byte, X then Y, in the image's own Filter and after FlateDecode in its soft mask's: the reading kept for the rest of the call holds the first cut to its first 256 bytes, and nothing of the second.
    const names = `/X${'B'.repeat(300)}/Y${'C'.repeat(300)}`;
    const spelled = `X${'B'.repeat(255)}`;
    const kept = inOperation(() => {
      const internals = internalsWith([
        image(`/Width 1/Height 1/BitsPerComponent 8/Filter[${names}]`, 100),
        image('/Width 4/Height 3/BitsPerComponent 8/SMask 102 0 R', 101),
        image(`/Filter[/FlateDecode${names}]`, 102),
      ]);
      const reads = new ImageReads(internals);
      return [100, 101].map(number => {
        const object = internals.objects.deref(pdfReference(number, 0));
        if (object?.kind !== 'stream') {
          throw new Error(`object ${String(number)} is not a stream`);
        }
        return reads.read(pdfReference(number, 0), object.dictionary, object.data, false, false);
      });
    });
    expect(kept).toStrictEqual([
      { kind: 'undecodable', filter: spelled },
      {
        kind: 'entries',
        filters: [],
        stencil: false,
        width: 4,
        height: 3,
        bitsPerComponent: 8,
        interpolate: false,
        mask: { kind: 'undecodable-mask', of: 'soft-mask', filter: spelled },
        ignoredMasks: [],
      },
    ]);
  });

  it('reads the Mask stream of an image whose SMask is not a stream, listing the SMask as ignored', () => {
    const read = describeXObject(
      [image('/Width 4/Height 3/BitsPerComponent 8/SMask/Alpha/Mask 101 0 R', 100), image('/Width 5/Height 7/ImageMask true', 101)],
      100,
    );
    expect([read.mask?.kind, read.ignoredMasks]).toStrictEqual(['stencil-mask', ['SMask']]);
  });

  it('reads no SMask or Mask stream for an inline image, which cannot refer to an object, but reads its colour key', () => {
    const objects = [image('/Width 2/Height 5/BitsPerComponent 8', 101), image('/Width 2/Height 5/ImageMask true', 102)];
    const base = { Width: pdfInteger(1), Height: pdfInteger(1), BitsPerComponent: pdfInteger(8) };
    const streams = describeInline(entries({ ...base, SMask: pdfReference(101, 0), Mask: pdfReference(102, 0) }), objects);
    const key = describeInline(entries({ ...base, SMask: pdfReference(101, 0), Mask: pdfArray([pdfInteger(3), pdfInteger(9)]) }), objects);
    expect([streams.mask, maskNumbers(key)]).toStrictEqual([undefined, { ranges: [3, 9] }]);
  });

  it.each([
    ['absent', '', undefined],
    // A direct null entry already reads as absent (ISO 32000-1:2008, 7.3.7); a reference to the null object reaches the reader.
    ['a reference to null', '/Decode 101 0 R', undefined],
    ['an array of numbers', '/Decode[0.25 1]', [0.25, 1]],
    ['an array holding a name', '/Decode[0/One]', 'not-numbers'],
    ['not an array', '/Decode 1', 'malformed'],
  ])('reads a Decode that is %s as %s', (_, entry, decode) => {
    expect(readNumbers(describeXObject([image(`/Width 1/Height 1/BitsPerComponent 8${entry}`), { number: 101, body: 'null' }], 100).decode)).toStrictEqual(
      decode,
    );
  });

  it('reads a Decode holding an exact rational as its number, and as no numbers when the number is past the largest double', () => {
    const base = { Width: pdfInteger(1), Height: pdfInteger(1), BitsPerComponent: pdfInteger(8) };
    const decodeOf = (numerator: bigint): ReturnType<typeof readNumbers> =>
      readNumbers(describeInline(entries({ ...base, Decode: pdfArray([pdfReal({ numerator, denominator: 1n }), pdfInteger(0)]) })).decode);
    // The largest double, 2^1024 − 2^971, converts exactly; 2^1024 converts to Infinity, which no Decode range can use.
    expect(decodeOf(BigInt(Number.MAX_VALUE))).toStrictEqual([Number.MAX_VALUE, 0]);
    expect(decodeOf(2n ** 1024n)).toBe('not-numbers');
  });

  it('reads Interpolate as true only where it is the boolean true, following a reference (ISO 32000-1:2008, 8.9.5.3, Table 89)', () => {
    // Object 101 holds the boolean true, which object 100 names by reference.
    const objects = [
      image('/Width 1/Height 1/BitsPerComponent 8/Interpolate 101 0 R', 100),
      { number: 101, body: 'true' },
      image('/Width 1/Height 1/BitsPerComponent 8/Interpolate true', 102),
      image('/Width 1/Height 1/BitsPerComponent 8/Interpolate false', 103),
      image('/Width 1/Height 1/BitsPerComponent 8/Interpolate 1', 104),
      image('/Width 1/Height 1/BitsPerComponent 8/Interpolate/true', 105),
      image('/Width 1/Height 1/BitsPerComponent 8', 106),
    ];
    expect([100, 102, 103, 104, 105, 106].map(number => describeXObject(objects, number).interpolate)).toStrictEqual([true, true, false, false, false, false]);
  });

  it('accepts a Width, Height and BitsPerComponent of 1', () => {
    const read = describeXObject([image('/Width 1/Height 1/BitsPerComponent 1')], 100);
    expect([read.width, read.height, read.bitsPerComponent]).toStrictEqual([1, 1, 1]);
  });

  it.each([
    ['a Width of 0', '/Width 0/Height 1/BitsPerComponent 8'],
    ['a Width of 2.5', '/Width 2.5/Height 1/BitsPerComponent 8'],
    ['no Width', '/Height 1/BitsPerComponent 8'],
    ['a Height of -1', '/Width 1/Height -1/BitsPerComponent 8'],
    ['a BitsPerComponent of 0', '/Width 1/Height 1/BitsPerComponent 0'],
    ['an SMask Width of 0', '/Width 1/Height 1/BitsPerComponent 8/SMask 101 0 R'],
    ['a Mask stream Height of 0', '/Width 1/Height 1/BitsPerComponent 8/Mask 102 0 R'],
  ])('throws ParseError image-invalid for %s', (_, dictionary) => {
    const objects = [image(dictionary, 100), image('/Width 0/Height 1/BitsPerComponent 8', 101), image('/Width 1/Height 0/ImageMask true', 102)];
    expect(() => describeXObject(objects, 100)).toThrow(ParseError);
    expect(() => describeXObject(objects, 100)).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
  });

  it.each([
    ['DeviceRGB', '/ColorSpace/DeviceRGB', pdfName('DeviceRGB')],
    ['the inline abbreviation G', '/ColorSpace/G', pdfName('G')],
    ['an array of DeviceGray and another name', '/ColorSpace[/DeviceGray/DeviceGray]', names('DeviceGray', 'DeviceGray')],
    ['a reference to the name DeviceCMYK', '/ColorSpace 103 0 R', pdfName('DeviceCMYK')],
  ])('gives an SMask in %s its ColorSpace, not DeviceGray, for the caller to resolve (ISO 32000-1:2008, 11.6.5.3, Table 145)', (_, space, given) => {
    const objects = [
      image('/Width 1/Height 1/BitsPerComponent 8/SMask 101 0 R', 100),
      image(`/Width 3/Height 2/BitsPerComponent 8${space}`, 101),
      { number: 103, body: '/DeviceCMYK' },
    ];
    expect(describeXObject(objects, 100).mask).toStrictEqual(expect.objectContaining({ kind: 'soft-mask', width: 3, height: 2, space: given }));
  });

  it.each([
    ['no ColorSpace', ''],
    ['DeviceGray', '/ColorSpace/DeviceGray'],
    ['DeviceGray written as an array of its name', '/ColorSpace[/DeviceGray]'],
    ['a null ColorSpace', '/ColorSpace null'],
    ['a reference to the name DeviceGray', '/ColorSpace 102 0 R'],
  ])('reads an SMask with %s as grey, giving no ColorSpace to resolve', (_, space) => {
    const objects = [
      image('/Width 1/Height 1/BitsPerComponent 8/SMask 101 0 R', 100),
      image(`/Width 3/Height 2/BitsPerComponent 8${space}`, 101),
      { number: 102, body: '/DeviceGray' },
    ];
    expect(describeXObject(objects, 100).mask).toStrictEqual(expect.objectContaining({ kind: 'soft-mask', width: 3, height: 2, space: undefined }));
  });

  it('throws ParseError image-invalid for an inline image Width that is a real', () => {
    expect(readRealWidth).toThrow(ParseError);
    expect(readRealWidth).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
  });

  it('throws ParseError stream-filter for a Filter that is not a name', () => {
    expect(readNumberFilter).toThrow(ParseError);
    expect(readNumberFilter).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
  });
});

// Whether reading image 100 again, after `count` images, 100 first, have been read through one ImageReads made with `keptStateScaleBytes`, 4,194,304 by default, gives the reading kept for its first read: at 2^25 / 8 it keeps 128 readings (1,024 / 8).
const firstKept = (count: number, keptStateScaleBytes = 4_194_304): boolean =>
  inOperation(() => {
    const internals = internalsWith(
      Array.from({ length: count }, (_, index) => image('/Width 2/Height 3/ColorSpace/DeviceRGB/BitsPerComponent 8', 100 + index)),
    );
    const reads = new ImageReads(internals, keptStateScaleBytes);
    const read = (number: number) => {
      const object = internals.objects.deref(pdfReference(number, 0));
      if (object?.kind !== 'stream') {
        throw new Error(`object ${String(number)} is not a stream`);
      }
      return reads.read(pdfReference(number, 0), object.dictionary, object.data, false, false);
    };
    const first = read(100);
    for (let index = 1; index < count; index++) {
      read(100 + index);
    }
    return read(100) === first;
  });

describe('the image readings ImageReads keeps under a scaled keptStateScaleBytes', () => {
  it('keeps the readings of the scaled count of images, reading the first again once one more has been read after it', () => {
    expect([firstKept(128), firstKept(129)]).toStrictEqual([true, false]);
  });

  it('keeps the reading of one image at 32,767, where 1,024 readings scale to 0, reading it again once another has been read after it', () => {
    // 1,024 × 32,767 / 2^25 = 0.99, kept at 1.
    expect([firstKept(1, 32_767), firstKept(2, 32_767)]).toStrictEqual([true, false]);
  });
});
