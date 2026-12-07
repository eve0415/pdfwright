import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { ColourConverter } from '../colour/renderColour.ts';
import type { ImageDescription, NumberArray, SoftMaskImage, StencilMaskImage } from './imageDescription.ts';
import type { ImagePlan, Refusal } from './imagePlan.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { PdfDictionaryEntries, pdfArray, pdfInteger, pdfName, pdfString } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderColours } from '../colour/renderColour.ts';

import { matteCodes, planOf } from './imagePlan.ts';

// The converters of DeviceGray, DeviceRGB and a two-entry Indexed space, as the resolver gives them.
const { gray, rgb, indexed } = inOperation(() => {
  const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }] })));
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  const colours = new RenderColours(internals);
  const converter = (space: PdfDirectObject): ColourConverter => {
    const resolved = colours.resolve(space, undefined);
    if (resolved.kind !== 'colour') {
      throw new Error(`the space resolved to ${resolved.kind}`);
    }
    return resolved;
  };
  return {
    gray: converter(pdfName('DeviceGray')),
    rgb: converter(pdfName('DeviceRGB')),
    indexed: converter(pdfArray([pdfName('Indexed'), pdfName('DeviceRGB'), pdfInteger(1), pdfString(Uint8Array.of(0xff, 0, 0, 0, 0xff, 0))])),
  };
});

const stream = { dictionary: new PdfDictionaryEntries(), data: new Uint8Array(0), filters: [], key: {} };

// An array of `values` as describeImage gives one, recording in `reads` each time its items are read.
const numbers = (values: ReadonlyArray<number>, reads: Array<number> = []): NumberArray => ({
  count: values.length,
  read: () => {
    reads.push(values.length);
    return values;
  },
});

const description = (fields: Partial<ImageDescription> = {}): ImageDescription => ({
  stream,
  stencil: false,
  width: 2,
  height: 2,
  bitsPerComponent: 8,
  decode: undefined,
  interpolate: false,
  mask: undefined,
  ignoredMasks: [],
  ...fields,
});

const softMask = (fields: Partial<SoftMaskImage> = {}): SoftMaskImage => ({
  kind: 'soft-mask',
  stream,
  space: undefined,
  width: 3,
  height: 1,
  bitsPerComponent: 8,
  decode: undefined,
  matte: undefined,
  ...fields,
});

const stencilMask = (fields: Partial<StencilMaskImage> = {}): StencilMaskImage => ({
  kind: 'stencil-mask',
  stream,
  width: 3,
  height: 1,
  bitsPerComponent: 1,
  decode: undefined,
  ...fields,
});

/** What planning an image gave, and what it warned. */
interface Outcome<Result> {
  readonly result: Result;
  readonly warnings: ReadonlyArray<string>;
}

const plan = (image: ImageDescription, space: ColourConverter | undefined): Outcome<ImagePlan | Refusal> => {
  const warnings: Array<string> = [];
  const result = planOf(image, space, why => {
    warnings.push(why);
  });
  return { result, warnings };
};

const planned = (image: ImageDescription, space: ColourConverter | undefined): Outcome<ImagePlan> => {
  const { result, warnings } = plan(image, space);
  if (!('description' in result)) {
    throw new Error(`the image was refused: ${result.why}`);
  }
  return { result, warnings };
};

describe('planOf', () => {
  it.each([1, 2, 4, 8, 16])('plans an image of %i bits a component (ISO 32000-1:2008, Table 89)', bits => {
    const image = description({ bitsPerComponent: bits });
    expect(plan(image, gray)).toStrictEqual({
      result: { description: image, space: gray, channels: 1, decode: undefined, stencilDecode: [0, 1], mask: undefined, colourKey: undefined },
      warnings: [],
    });
  });

  it.each([3, 5, 32])('refuses an image of %i bits a component as not drawn', bits => {
    const { result, warnings } = plan(description({ bitsPerComponent: bits }), rgb);
    expect(result).toStrictEqual(expect.objectContaining({ warning: 'image-not-drawn' }));
    expect(warnings).toStrictEqual([]);
  });

  it('plans a stencil mask of 1 bit, with its Decode as the stencil Decode, and refuses one of 2 bits', () => {
    const image = description({ stencil: true, bitsPerComponent: 1, decode: numbers([1, 0]) });
    expect(plan(image, undefined)).toStrictEqual({
      result: { description: image, space: undefined, channels: 1, decode: [1, 0], stencilDecode: [1, 0], mask: undefined, colourKey: undefined },
      warnings: [],
    });
    expect(plan(description({ stencil: true, bitsPerComponent: 2 }), undefined).result).toStrictEqual(expect.objectContaining({ warning: 'image-not-drawn' }));
  });

  it('ignores a malformed stencil Decode, warning once, and uses [0 1]', () => {
    const { result, warnings } = planned(description({ stencil: true, bitsPerComponent: 1, decode: 'malformed' }), undefined);
    expect([result.decode, result.stencilDecode, warnings.length]).toStrictEqual([undefined, [0, 1], 1]);
  });

  it('refuses 16-bit samples in a space that reads indices, and takes 8-bit ones (ISO 32000-1:2008, 8.6.6.3)', () => {
    expect(indexed.readsIndices).toBe(true);
    expect(plan(description({ bitsPerComponent: 16 }), indexed).result).toStrictEqual(expect.objectContaining({ warning: 'image-not-drawn' }));
    expect(planned(description({ bitsPerComponent: 8 }), indexed).result.channels).toBe(1);
  });

  it('takes a Decode of two numbers for each component', () => {
    const { result, warnings } = planned(description({ decode: numbers([1, 0, 0.2, 0.7, 0, 1]) }), rgb);
    expect([result.channels, result.decode, warnings]).toStrictEqual([3, [1, 0, 0.2, 0.7, 0, 1], []]);
  });

  it.each([
    ['malformed', 'malformed' as const],
    ['two numbers for three components', numbers([1, 0])],
    ['seven numbers for three components', numbers([1, 0, 1, 0, 1, 0, 1])],
    ['six items, one of them not a number', { count: 6, read: () => undefined }],
  ])('ignores a Decode that is %s, warning once, and uses the default', (_, decode) => {
    const { result, warnings } = planned(description({ decode }), rgb);
    expect([result.decode, warnings.length]).toStrictEqual([undefined, 1]);
  });

  it('takes a colour key of two numbers for each component and ignores one of another length, warning once', () => {
    const fits = planned(description({ mask: { kind: 'colour-key', ranges: numbers([0, 10, 20, 30, 40, 50]) } }), rgb);
    const short = planned(description({ mask: { kind: 'colour-key', ranges: numbers([0, 10, 20, 30]) } }), rgb);
    expect([fits.result.colourKey, fits.warnings, short.result.colourKey, short.warnings.length]).toStrictEqual([[0, 10, 20, 30, 40, 50], [], undefined, 1]);
  });

  it.each([
    ['seven numbers for three components', rgb, [0, 10, 20, 30, 40, 50, 60]],
    ['eight numbers for three components', rgb, [0, 10, 20, 30, 40, 50, 60, 70]],
    ['four numbers for one component', gray, [0, 0, 5, 5]],
  ])('ignores a colour key of %s, warning once, rather than using its first pairs (ISO 32000-1:2008, 8.9.6.4)', (_, space, ranges) => {
    // A colour key is an array of exactly 2 × n integers for the n components of the image's colour space.
    const { result, warnings } = planned(description({ mask: { kind: 'colour-key', ranges: numbers(ranges) } }), space);
    expect([result.colourKey, warnings]).toStrictEqual([undefined, ['its colour key Mask is not two numbers for each colour component, so it is ignored']]);
  });

  it('ignores a colour key of the right count holding something other than numbers as a Mask of a type Table 89 does not allow', () => {
    const { result, warnings } = planned(description({ mask: { kind: 'colour-key', ranges: { count: 6, read: () => undefined } } }), rgb);
    expect([result.colourKey, warnings]).toStrictEqual([undefined, ['its Mask is neither a stream nor an array of numbers, so it is ignored']]);
  });

  it('reads the items of a Decode, colour key, mask Decode and Matte only when each has the count the colour space takes', () => {
    // DeviceRGB takes six numbers in a Decode and a colour key, three in a Matte, and a mask's Decode takes two; each array one item past that is not read.
    const reads: Array<number> = [];
    const fits = description({
      decode: numbers([0, 1, 0, 1, 0, 1], reads),
      mask: softMask({ decode: numbers([0, 1], reads), matte: numbers([0, 0, 0], reads) }),
    });
    const past = description({
      decode: numbers([0, 1, 0, 1, 0, 1, 0], reads),
      mask: softMask({ decode: numbers([0, 1, 0], reads), matte: numbers([0, 0, 0, 0], reads) }),
    });
    planned(fits, rgb);
    planned(past, rgb);
    planned(description({ mask: { kind: 'colour-key', ranges: numbers([0, 0, 0, 0, 0, 0], reads) } }), rgb);
    planned(description({ mask: { kind: 'colour-key', ranges: numbers([0, 0, 0, 0, 0, 0, 0], reads) } }), rgb);
    expect(reads).toStrictEqual([6, 2, 3, 6]);
  });

  it("plans a soft mask through its Decode and a stencil mask as a stencil, each with the mask's own Decode or [0 1]", () => {
    const soft = softMask({ decode: numbers([1, 0.2]) });
    const stencil = stencilMask();
    expect([planned(description({ mask: soft }), gray).result.mask, planned(description({ mask: stencil }), gray).result.mask]).toStrictEqual([
      { image: soft, decode: [1, 0.2], stencil: false, matte: undefined },
      { image: stencil, decode: [0, 1], stencil: true, matte: undefined },
    ]);
  });

  it("keeps a soft mask's Matte of one number for each of the image's components and ignores any other, warning (ISO 32000-1:2008, 11.6.5.3, Table 146)", () => {
    // DeviceRGB has three components: a Matte of two or four numbers, or one that is not an array, is ignored.
    const outcomes = [numbers([0.2, 0.6, 1]), numbers([0.2, 0.6]), numbers([0.2, 0.6, 1, 0]), 'malformed' as const].map(matte =>
      planned(description({ mask: softMask({ matte }) }), rgb),
    );
    expect(outcomes.map(({ result, warnings }) => [result.mask?.matte, warnings])).toStrictEqual([
      [[0.2, 0.6, 1], []],
      ...Array.from({ length: 3 }, () => [undefined, ["its soft mask's Matte is not one number for each colour component, so it is ignored"]]),
    ]);
  });

  it('ignores an SMask and a Mask of a type Table 89 does not allow, warning for each', () => {
    const { result, warnings } = planned(description({ ignoredMasks: ['SMask', 'Mask'] }), rgb);
    expect([result.mask, warnings]).toStrictEqual([
      undefined,
      ['its SMask is not a stream, so it is ignored', 'its Mask is neither a stream nor an array of numbers, so it is ignored'],
    ]);
  });

  it("ignores a mask's Decode that is not two numbers, warning once", () => {
    const malformed = planned(description({ mask: softMask({ decode: 'malformed' }) }), gray);
    const long = planned(description({ mask: stencilMask({ decode: numbers([1, 0, 1]) }) }), gray);
    expect([malformed.result.mask?.decode, malformed.warnings.length, long.result.mask?.decode, long.warnings.length]).toStrictEqual([[0, 1], 1, [0, 1], 1]);
  });

  it("refuses an image whose mask's filter is not decoded, naming the mask", () => {
    expect(
      (
        [
          { kind: 'undecodable-mask', of: 'soft-mask', filter: 'JPXDecode' },
          { kind: 'undecodable-mask', of: 'stencil-mask', filter: 'JBIG2Decode' },
        ] as const
      ).map(mask => plan(description({ mask }), gray).result),
    ).toStrictEqual([
      { warning: 'image-not-drawn', why: "its soft mask's JPXDecode filter is not decoded" },
      { warning: 'image-not-drawn', why: "its mask's JBIG2Decode filter is not decoded" },
    ]);
  });

  it.each([
    ['a depth of 3', description({ bitsPerComponent: 3, decode: 'malformed' }), gray, 'its BitsPerComponent 3 is not 1, 2, 4, 8 or 16', []],
    [
      '16-bit indices',
      description({ bitsPerComponent: 16, decode: 'malformed' }),
      indexed,
      'its 16-bit samples are indices into a lookup, which takes at most 8 bits (8.6.6.3)',
      [],
    ],
    [
      'a mask whose filter is not decoded',
      description({ decode: 'malformed', mask: { kind: 'undecodable-mask', of: 'soft-mask', filter: 'JPXDecode' } }),
      gray,
      "its soft mask's JPXDecode filter is not decoded",
      [],
    ],
    [
      'a soft mask of a depth of 3',
      description({ decode: 'malformed', mask: softMask({ bitsPerComponent: 3, decode: 'malformed', matte: 'malformed' }) }),
      gray,
      "its soft mask's BitsPerComponent 3 is not 1, 2, 4, 8 or 16",
      [
        "its soft mask's Decode array is not two numbers, so the default Decode is used",
        "its soft mask's Matte is not one number for each colour component, so it is ignored",
      ],
    ],
  ] as const)('warns of each entry ignored as written before refusing %s', (_name, image, space, why, maskWarnings) => {
    expect(plan(image, space)).toStrictEqual({
      result: { warning: 'image-not-drawn', why },
      warnings: ['its Decode array is not two numbers for each colour component, so the default Decode is used', ...maskWarnings],
    });
  });

  it.each([
    [
      'an SMask as its soft mask',
      softMask({ bitsPerComponent: 3, decode: 'malformed' }),
      "its soft mask's Decode array is not two numbers, so the default Decode is used",
      "its soft mask's BitsPerComponent 3 is not 1, 2, 4, 8 or 16",
    ],
    [
      'a Mask stream as its mask',
      stencilMask({ bitsPerComponent: 2, decode: 'malformed' }),
      "its mask's Decode array is not two numbers, so the default Decode is used",
      "its mask's BitsPerComponent 2 is not 1, as a stencil mask needs",
    ],
  ] as const)('names %s in the warnings of its Decode and its BitsPerComponent', (_name, mask, decodeWarning, why) => {
    expect(plan(description({ mask }), gray)).toStrictEqual({ result: { warning: 'image-not-drawn', why }, warnings: [decodeWarning] });
  });

  it('refuses a soft mask of an unsupported depth and a stencil mask of more than 1 bit', () => {
    expect(plan(description({ mask: softMask({ bitsPerComponent: 3 }) }), gray).result).toStrictEqual(expect.objectContaining({ warning: 'image-not-drawn' }));
    expect(plan(description({ mask: stencilMask({ bitsPerComponent: 2 }) }), gray).result).toStrictEqual(
      expect.objectContaining({ warning: 'image-not-drawn' }),
    );
    expect(planned(description({ mask: softMask({ bitsPerComponent: 16 }) }), gray).result.mask?.image.bitsPerComponent).toBe(16);
  });
});

describe('matteCodes', () => {
  it("maps each Matte component onto the image's 8-bit codes through its Decode, 255 × (m − Dmin) / (Dmax − Dmin) (ISO 32000-1:2008, 8.9.5.2)", () => {
    // 255 × 0.25 / 0.5, 255 × (0.3 − 1) / (0 − 1) and 255 × 0.5 / 2.
    const codes = matteCodes([0.45, 0.3, 0.5], [0.2, 0.7, 1, 0, 0, 2], 3);
    expect(codes).toStrictEqual([expect.closeTo(127.5, 9), expect.closeTo(178.5, 9), expect.closeTo(63.75, 9)]);
  });

  it('maps a Matte through the unit Decode', () => {
    expect(matteCodes([0.3], [0, 1], 1)).toStrictEqual([expect.closeTo(76.5, 9)]);
  });

  it('gives nothing for a Decode range that is empty', () => {
    expect(matteCodes([0.3, 0.4], [0, 1, 0.5, 0.5], 2)).toBeUndefined();
  });

  it('gives nothing for a Matte that is not one number for each component, or no Matte', () => {
    expect([matteCodes([0.3, 0.4], [0, 1, 0, 1, 0, 1], 3), matteCodes(undefined, [0, 1], 1)]).toStrictEqual([undefined, undefined]);
  });
});
