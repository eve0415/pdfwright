import type { Bounded } from '../function/boundedFunction.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdf, textPdfBytes } from '../testing/textPdf.ts';

import { agrees, countedObject, TintTransforms } from './tintTransform.ts';

// 4,999 operator pairs that leave the tint as it is.
const LONG_PROGRAM = `{ ${'dup pop '.repeat(4999)}}`;

// Spaces 100 to 108; the functions follow them.
const OBJECTS: ReadonlyArray<TestObject> = [
  { number: 100, body: '[/Separation/Spot/DeviceCMYK 110 0 R]' },
  { number: 101, body: '[/DeviceN[/A/B]/DeviceRGB 111 0 R]' },
  // C1 has three outputs for a four-component alternate.
  { number: 102, body: '[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>]' },
  { number: 103, body: '[/Separation/Spot/DeviceCMYK<</FunctionType 9/Domain[0 1]>>]' },
  // An output of 2 in a one-component space ranging 0 to 1.
  { number: 104, body: '[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0]/C1[2]/N 1>>]' },
  { number: 105, body: '[/Indexed/DeviceGray 1<00FF>]' },
  { number: 106, body: '[/Separation/Spot/DeviceGray 112 0 R]' },
  { number: 107, body: '[/Separation/None/DeviceCMYK 110 0 R]' },
  { number: 110, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.8 0.4 0.1]/N 1>>' },
  // 1 − b in red and green, 0 in blue: a b → b → 1−b → 1−b 1−b → 1−b 1−b 0.
  { number: 111, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ exch pop 1 exch sub dup 0 }') },
  // 101 values on a calculator stack that holds 100.
  { number: 112, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{ ${'dup '.repeat(100)}}`) },
  { number: 108, body: '[/Separation/Spot/DeviceGray 113 0 R]' },
  { number: 109, body: '[/Separation/Spot/DeviceGray 114 0 R]' },
  { number: 114, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 0.5 sub round abs }') },
  { number: 113, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', LONG_PROGRAM) },
];

const evaluate = (number: number, tints: ReadonlyArray<number>): string =>
  inOperation(() => {
    const document = textPdf({ pages: [{ content: '' }], objects: OBJECTS });
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
    const result = new TintTransforms(document, read).alternate(read(pdfReference(number, 0)), tints);
    if (result === undefined) {
      return 'undefined';
    }
    const space = result.space?.kind === 'name' ? latin1Text(result.space.bytes) : String(result.space?.kind);
    return `${space} ${result.components.map(value => String(Math.round(value * 1e6) / 1e6)).join(' ')}`;
  });

// The alternate colour of a Separation with a DeviceGray alternate whose tint transform is the function given; objects 120 and 121 are the constants 0.2 and 0.8.
const evaluateFunction = (body: string, tints: ReadonlyArray<number>, further: ReadonlyArray<TestObject> = []): string =>
  inOperation(() => {
    const objects: ReadonlyArray<TestObject> = [
      ...further,
      { number: 100, body: '[/Separation/Spot/DeviceGray 119 0 R]' },
      { number: 119, body },
      { number: 120, body: '<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.2]/N 1>>' },
      { number: 121, body: '<</FunctionType 2/Domain[0 1]/C0[0.8]/C1[0.8]/N 1>>' },
    ];
    const document = textPdf({ pages: [{ content: '' }], objects });
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
    const result = new TintTransforms(document, read).alternate(read(pdfReference(100, 0)), tints);
    return result === undefined ? 'undefined' : `DeviceGray ${result.components.map(value => String(Math.round(value * 1e6) / 1e6)).join(' ')}`;
  });

const bounds = (low: number, high: number): Bounded => ({ low, high, integer: false });

const calculated = (program: string): string => evaluateFunction(streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program), [0]);

// A sampled transform of two 8-bit samples, 0x40 and 0xFF, at tint 0.
const sampledAtZero = (entries: string): string => evaluateFunction(streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]${entries}`, '\u0040\u00ff'), [0]);

// A type 2 function that gives 0.2, written in the number of characters given.
const constant = (characters: number): string => `<</FunctionType 2/Domain[0 1]/C0[0.2${'0'.repeat(characters - 3)}]/C1[0.2]/N 1>>`;

// The bytes each call charges, after the transform of space `number` is built at the tints given first.
const charges = (objects: ReadonlyArray<TestObject>, number: number, calls: ReadonlyArray<ReadonlyArray<number>>): ReadonlyArray<number> =>
  inOperation(() => {
    const document = textPdf({ pages: [{ content: '' }], objects });
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
    const transforms = new TintTransforms(document, read);
    const space = read(pdfReference(number, 0));
    return calls.map(tints => {
      const before = currentMeter().used;
      transforms.alternate(space, tints);
      return currentMeter().used - before;
    });
  });

// The bytes the first evaluation of space 100 charges, building its transform, under a budget of `budget`.
const firstCharge = (objects: ReadonlyArray<TestObject>, budget: number): number =>
  withOperation([], { maxProcessedBytes: budget, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    const document = textPdf({ pages: [{ content: '' }], objects });
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
    const space = read(pdfReference(100, 0));
    const before = currentMeter().used;
    new TintTransforms(document, read).alternate(space, [0.3]);
    return currentMeter().used - before;
  });

// 20 DeviceN tints: the first given and 0.5 for the others.
const twentyTints = (first: number): ReadonlyArray<number> => [first, ...Array.from({ length: 19 }, () => 0.5)];

// Spaces 100, 101 and 102: Separations whose sampled transforms of 64, 128 and 192 one-byte samples run from 0x10, 0x20 and 0x30 to 0xC0, 0xB0 and 0xA0. Space 103 is direct, with a direct stitching transform over the function of space 100, which gives no colour but builds and holds that function's 64 samples. Space 104 is direct too, with a direct type 2 transform from 0.2 to 0.6.
const SAMPLED_SIZES = [64, 128, 192];
const SAMPLED: ReadonlyArray<TestObject> = [
  ...SAMPLED_SIZES.flatMap((size, index) => [
    { number: 100 + index, body: `[/Separation/S${String(index)}/DeviceGray ${String(110 + index)} 0 R]` },
    {
      number: 110 + index,
      body: streamBody(
        `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(size)}]/BitsPerSample 8`,
        String.fromCharCode(16 * (index + 1)) + '\u0080'.repeat(size - 2) + String.fromCharCode(0xc0 - 16 * index),
      ),
    },
  ]),
  {
    number: 120,
    body: '<</D[/Separation/D/DeviceGray<</FunctionType 3/Domain[0 1]/Functions[110 0 R]/Bounds[]/Encode[0 1]>>]/E[/Separation/E/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.6]/N 1>>]>>',
  },
];

// What a built transform is counted as holding besides its streams' data: 4,096 bytes, 3,072 for each function object, and for each value of the objects it reads 352 bytes for a dictionary, 256 for a string and 160 for any other, and 64 for each key.
const BUILT = 4096;
const FUNCTION = 3072;
const DICTIONARY = 352;
const STRING = 256;
const VALUE = 160;
const KEY = 64;
// The dictionary of a sampled transform of SAMPLED: the stream, the 11 values of FunctionType, Domain, Range, Size, BitsPerSample and Length, and their six keys of 46 bytes.
const SAMPLED_DICTIONARY = DICTIONARY + 11 * VALUE + 6 * KEY + 46;

// Spaces 100 to 104, in the alternate space given, each with its own stitching function over object 130, a type 2 function from 0 to 0.5 with 1,000 values it does not use.
const sharedJunk = (alternate: string): ReadonlyArray<TestObject> => [
  ...Array.from({ length: 5 }, (_, index) => [
    { number: 100 + index, body: `[/Separation/S${String(index)}/${alternate} ${String(110 + index)} 0 R]` },
    { number: 110 + index, body: '<</FunctionType 3/Domain[0 1]/Functions[130 0 R]/Bounds[]/Encode[0 1]>>' },
  ]).flat(),
  { number: 130, body: `<</FunctionType 2/Domain[0 1]/C0[0]/C1[0.5]/N 1/Junk[${'0 '.repeat(1000)}]>>` },
];

// Spaces 100 to 104 of sharedJunk twice in turn: the bytes each draw charges and the values the instance walks to count what it holds.
const rounds = (maxKeptBytes: number | undefined, alternate: string): ReadonlyArray<readonly [number, number]> =>
  inOperation(() => {
    const document = textPdf({ pages: [{ content: '' }], objects: sharedJunk(alternate) });
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
    const transforms = new TintTransforms(document, read, maxKeptBytes);
    return Array.from({ length: 10 }, (_, index) => {
      const [used, walked] = [currentMeter().used, transforms.walkedValues];
      transforms.alternate(read(pdfReference(100 + (index % 5), 0)), [0.5]);
      return [currentMeter().used - used, transforms.walkedValues - walked] as const;
    });
  });

// Indirect Separation spaces 1000 onwards, each drawn with its reference in turn for 20 rounds, naming object 130, a Flate sampled function of `size` 8-bit samples from 0x33 to 0xCC: the bytes each draw charges and those kept after it.
const sharedTableTurns = (spaces: number, size: number): ReadonlyArray<readonly [number, number]> => {
  const samples = new Uint8Array(size).fill(0x80);
  samples.set([0x33], 0);
  samples.set([0xcc], size - 1);
  const objects: ReadonlyArray<TestObject> = [
    ...Array.from({ length: spaces }, (_, index) => ({ number: 1000 + index, body: `[/Separation/S${String(index)}/DeviceGray 130 0 R]` })),
    {
      number: 130,
      body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(size)}]/BitsPerSample 8/Filter/FlateDecode`, latin1Text(deflateZlib(samples))),
    },
  ];
  return inOperation(() => {
    const document = textPdf({ pages: [{ content: '' }], objects });
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
    const transforms = new TintTransforms(document, read);
    return Array.from({ length: 20 * spaces }, (_, index) => {
      const reference = pdfReference(1000 + (index % spaces), 0);
      const space = read(reference);
      const before = currentMeter().used;
      const colour = transforms.alternate(space, [1], reference);
      expect(colour?.components).toStrictEqual([0xcc / 0xff]);
      return [currentMeter().used - before, transforms.keptBytes] as const;
    });
  });
};

// For each draw of a space at a tint, under a bound of `maxKeptBytes` on the bytes kept: the bytes it charges, the bytes the transforms kept are counted as holding after it, and its alternate colour. Spaces 103 and 104 are read from object 120 without a reference, as direct spaces.
// `colorants` tints, each the tint given, are drawn in each space, of a document loaded with the `maxDecodedBytes` given or the default.
const keptDraws = (
  maxKeptBytes: number | undefined,
  draws: ReadonlyArray<readonly [number, number]>,
  objects: ReadonlyArray<TestObject> = SAMPLED,
  { colorants = 1, maxDecodedBytes }: { readonly colorants?: number; readonly maxDecodedBytes?: number } = {},
): ReadonlyArray<readonly [number, number, ReadonlyArray<number> | undefined]> =>
  inOperation(() => {
    const document = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }), maxDecodedBytes === undefined ? {} : { maxDecodedBytes }));
    if (document === undefined) {
      throw new Error('the document has no internals');
    }
    const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
    const transforms = new TintTransforms(document, read, maxKeptBytes);
    const direct = read(pdfReference(120, 0));
    const space = (number: number): PdfObject | undefined =>
      number >= 103
        ? direct?.kind === 'dictionary'
          ? direct.entries.get(pdfName(number === 103 ? 'D' : 'E').bytes)
          : undefined
        : read(pdfReference(number, 0));
    return draws.map(([number, tint]) => {
      const before = currentMeter().used;
      const colour = transforms.alternate(
        space(number),
        Array.from({ length: colorants }, () => tint),
      );
      return [currentMeter().used - before, transforms.keptBytes, colour?.components] as const;
    });
  });

describe('tint transforms', () => {
  it('evaluates the tint transform of a Separation or DeviceN space in its alternate space', () => {
    // ISO 32000-1:2008, 8.6.6.4: the tint transform "shall be called with a tint value and shall return the corresponding colour component values" of the alternate space; 8.6.6.5 calls it with one value per colorant.
    expect([evaluate(100, [0.25]), evaluate(100, [0]), evaluate(101, [0.3, 0.6]), evaluate(107, [1])]).toStrictEqual([
      'DeviceCMYK 0 0.2 0.1 0.025',
      'DeviceCMYK 0 0 0 0',
      'DeviceRGB 0.4 0.4 0',
      'DeviceCMYK 0 0.8 0.4 0.1',
    ]);
  });

  it('gives no colour where an output is outside the range of the alternate space, which renderers clamp differently', () => {
    expect(evaluate(104, [1])).toBe('undefined');
  });

  it('gives no colour for a space without a tint transform, tints the space does not take, or a function that cannot be read or gives the wrong number of outputs', () => {
    expect([evaluate(105, [0]), evaluate(100, [0.5, 0.5]), evaluate(101, [0.5]), evaluate(103, [0.5]), evaluate(102, [0.5])]).toStrictEqual([
      'undefined',
      'undefined',
      'undefined',
      'undefined',
      'undefined',
    ]);
    expect(inOperation(() => new TintTransforms(textPdf({ pages: [{ content: '' }] }), () => undefined).alternate(pdfName('DeviceGray'), [0]))).toBeUndefined();
  });

  it('builds a function that cannot be read once, however often its space is evaluated', () => {
    // The function reader counts 65,536 function objects at most; a function built again on every call would pass that limit.
    const results = inOperation(() => {
      const document = textPdf({ pages: [{ content: '' }], objects: OBJECTS });
      const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
      const transforms = new TintTransforms(document, read);
      const space = read(pdfReference(103, 0));
      return new Set(Array.from({ length: 65_537 }, () => transforms.alternate(space, [0.5])));
    });
    expect(results).toStrictEqual(new Set([undefined]));
  });

  it("charges each evaluation of a calculator function three bytes for each byte of its program to the operation's processed bytes", () => {
    // A Type 4 function has no loops (7.10.5), so one evaluation executes at most its program's operators.
    const charges = inOperation(() => {
      const document = textPdf({ pages: [{ content: '' }], objects: OBJECTS });
      const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
      const transforms = new TintTransforms(document, read);
      const space = read(pdfReference(108, 0));
      transforms.alternate(space, [0.5]);
      const used = [currentMeter().used];
      for (const tint of [0.25, 0.75]) {
        transforms.alternate(space, [tint]);
        used.push(currentMeter().used);
      }
      return used.slice(1).map((value, index) => value - (used[index] ?? 0));
    });
    // 192 for the evaluation, three for each of the program's 39,995 bytes, 16 for each of its input and output, one for the function evaluated on bounds, and five for looking the tint up.
    expect(charges).toStrictEqual([120_215, 120_215]);
    // Under a budget of 100 programs, which reading the document also spends, 100 evaluations at tints of their own are refused rather than run.
    expect(() => {
      withOperation([], { maxProcessedBytes: LONG_PROGRAM.length * 100, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
        const document = textPdf({ pages: [{ content: '' }], objects: OBJECTS });
        const transforms = new TintTransforms(document, value => (value?.kind === 'stream' ? value : document.objects.deref(value)));
        const space = document.objects.deref(pdfReference(108, 0));
        for (let index = 0; index < 100; index++) {
          transforms.alternate(space, [index / 100]);
        }
      });
    }).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  });

  it('gives no colour for a calculator transform that leaves more values than its outputs', () => {
    expect([calculated('{ 0.5 }'), calculated('{ pop 0.5 }')]).toStrictEqual(['undefined', 'DeviceGray 0.5']);
  });

  it('gives no colour for a calculator transform that rounds -0.5, which PostScript rounds to 0 and Poppler 25.03 to -1', () => {
    expect(evaluate(109, [0])).toBe('undefined');
  });

  // The regular class of type 4 programs: plain decimals and add, sub, mul, div, neg, abs, cvr, pop, dup, exch, and copy, index and roll after counts written as integers. Ghostscript 10.05.1 computes reals in single precision, Poppler 25.03 in double precision, and they read branches, number syntax and transcendental functions differently.
  it.each([
    ['a straight-line program at tint 0', '{ dup 0.84 mul exch 0.39 mul add 1 exch sub }', [0], 'DeviceGray 1'],
    ['a straight-line program at tint 1, inside the range', '{ 0.84 mul }', [1], 'DeviceGray 0.84'],
    ['a stack count written as an integer', '{ 0 1 2 3 -1 roll pop pop exch pop }', [0], 'DeviceGray 1'],
    ['a comment that names an operator outside the class', '{ 0.5 mul % round\n}', [0.5], 'DeviceGray 0.25'],
    ['a branch', '{ pop true { 1 } { 0 } ifelse }', [0], 'undefined'],
    ['a comparison of an integer with a real', '{ pop 16777217 16777216.0 gt pop 1 }', [0], 'undefined'],
    ['an exponent', '{ pop 1e0 }', [0], 'undefined'],
    ['a plus sign', '{ pop +1 }', [0], 'undefined'],
    ['an integer single precision cannot hold', '{ pop 16777217 16777216 sub }', [0], 'undefined'],
    ['an integer of -2^31', '{ pop -2147483648 2147483649.0 add }', [0], 'undefined'],
    ['sin', '{ pop 0 sin 1 add }', [0], 'undefined'],
    ['round', '{ pop 2.5 round 0.25 mul }', [0], 'undefined'],
    ['a stack count that is computed', '{ 0 1 2 1 1 add -1 roll pop pop exch pop }', [0], 'undefined'],
    ['NUL between words', '{ pop -1.5\u0000abs 0.5 mul }', [0], 'undefined'],
    ['a value single precision rounds to 1', '{ pop 0.99999999 }', [0], 'undefined'],
  ])('evaluates a calculator transform with %s only inside the regular class', (_name, program, tints, expected) => {
    expect(evaluateFunction(streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program), tints)).toBe(expected);
  });

  // 7.10.1 clips inputs to the Domain and outputs to the Range; Ghostscript and Poppler skip that clipping in places, so a colour is given only where clipping changes nothing.
  it.each([
    ['an input inside the Domain', '/Domain[0 1]/Range[0 1]', [0], 'DeviceGray 1'],
    ['an input below the Domain, which clipping would make 0.5', '/Domain[0.5 1]/Range[0 1]', [0], 'undefined'],
    ['an input at a Domain bound single precision cannot hold', '/Domain[0.7 1]/Range[0 1]', [0.7], 'undefined'],
    ['an output inside the Range', '/Domain[0 1]/Range[0 2]', [0], 'DeviceGray 1'],
    ['an output above the Range, which clipping would make 0.5', '/Domain[0 1]/Range[0 0.5]', [0], 'undefined'],
  ])('gives a colour for %s only where clipping changes nothing', (_name, limits, tints, expected) => {
    expect(evaluateFunction(streamBody(`/FunctionType 4${limits}`, '{ 1 exch sub }'), tints)).toBe(expected);
  });

  it.each([
    ['inside a subdomain', [0.25], 'DeviceGray 0.2'],
    ['on a bound, which Ghostscript gives the subdomain to its left', [0.5], 'undefined'],
  ])('evaluates a stitching transform %s only inside the regular class', (_name, tints, expected) => {
    expect(evaluateFunction('<</FunctionType 3/Domain[0 1]/Functions[120 0 R 121 0 R]/Bounds[0.5]/Encode[0 0.5 0.5 1]>>', tints)).toBe(expected);
  });

  it('gives no colour for a stitching transform whose Encode maps a subdomain elsewhere, whose Bounds 7.10.4 forbids, or whose last bound is the end of its Domain', () => {
    expect([
      evaluateFunction('<</FunctionType 3/Domain[0 1]/Functions[120 0 R 121 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>', [0.25]),
      evaluateFunction('<</FunctionType 3/Domain[0 1]/Functions[120 0 R 121 0 R]/Bounds[0]/Encode[0 0 0 1]>>', [0.5]),
      evaluateFunction('<</FunctionType 3/Domain[0 1]/Functions[120 0 R 121 0 R]/Bounds[1]/Encode[0 1 1 1]>>', [0.5]),
    ]).toStrictEqual(['undefined', 'undefined', 'undefined']);
  });

  it('evaluates a sampled transform at its first and last samples only', () => {
    const sampled = streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[3]/BitsPerSample 8', '\u0000\u0080\u00ff');
    expect([0, 0.5, 0.75, 1].map(tint => evaluateFunction(sampled, [tint]))).toStrictEqual(['DeviceGray 0', 'undefined', 'undefined', 'DeviceGray 1']);
    // Encode [1 2] puts tint 0 on the second sample, which Poppler places otherwise.
    expect(evaluateFunction(streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[3]/Encode[1 2]/BitsPerSample 8', '\u0000\u00ff\u00ff'), [0])).toBe(
      'undefined',
    );
  });

  it('gives no colour for a transform with a number of 2^31 or more in magnitude, which Ghostscript reads otherwise', () => {
    expect([
      evaluateFunction('<</FunctionType 2/Domain[0 1]/C0[3000000000.0]/C1[0]/N 1>>', [0]),
      evaluateFunction('<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1/Range[-3000000000.0 3000000000.0]>>', [0]),
      evaluateFunction('<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1/Range[-2147483647 2147483647]>>', [0]),
    ]).toStrictEqual(['undefined', 'undefined', 'DeviceGray 1']);
  });

  it('gives no colour for a transform that repeats a key, of which Ghostscript reads the first, or whose FunctionType is a real, which Poppler refuses', () => {
    expect([
      evaluateFunction('<</FunctionType 2/Domain[0 1]/C0[0]/C0[1]/C1[0]/N 1>>', [0]),
      evaluateFunction('<</FunctionType 2.0/Domain[0 1]/C0[1]/C1[0]/N 1>>', [0]),
      evaluateFunction('<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>', [0]),
    ]).toStrictEqual(['undefined', 'undefined', 'DeviceGray 1']);
  });

  // Ghostscript 10.05.1 reads the first 16 characters of a number in a calculator program, fails on an integer of more, and does not read a form feed as white space; it paints the spot black.
  it('reads the numbers of a calculator transform that Ghostscript reads as their values, and refuses the others and a form feed', () => {
    expect([
      calculated('{ pop 0.25000000000000 }'),
      calculated('{ pop 0.2500000000000000000 }'),
      calculated('{ pop 00.25 }'),
      calculated('{ pop 0000000000000001 pop 0.25 }'),
      calculated('{ pop 00000000000000001 pop 0.25 }'),
      calculated('{ pop 0.00000000000001 pop 0.25 }'),
      calculated('{ pop 0.000000000000001 pop 0.25 }'),
      calculated('{ pop 0.30000000000000004 0.3 sub 0.25 add }'),
      calculated('{ pop\t-.25\r\nneg }'),
      calculated('{ pop\f0.25 }'),
    ]).toStrictEqual([
      'DeviceGray 0.25',
      'DeviceGray 0.25',
      'DeviceGray 0.25',
      'DeviceGray 0.25',
      'undefined',
      'DeviceGray 0.25',
      'undefined',
      'DeviceGray 0.25',
      'DeviceGray 0.25',
      'undefined',
    ]);
  });

  // Table 39: Order 3 asks for cubic splines, which Ghostscript 10.05.1 fits between two samples and Poppler 25.03 does not.
  it('gives no colour for a sampled transform of Order 3', () => {
    expect(sampledAtZero('/Size[2]/BitsPerSample 8/Order 3')).toBe('undefined');
  });

  // Table 39 makes these integers; Ghostscript 10.05.1 and Poppler 25.03 refuse a real Size, and Poppler a real BitsPerSample.
  it('gives no colour for a sampled transform whose Size, BitsPerSample or Order is written as a real', () => {
    expect([
      sampledAtZero('/Size[2]/BitsPerSample 8/Order 1'),
      sampledAtZero('/Size[2.0]/BitsPerSample 8'),
      sampledAtZero('/Size[2]/BitsPerSample 8.0'),
      sampledAtZero('/Size[2]/BitsPerSample 8/Order 1.0'),
    ]).toStrictEqual(['DeviceGray 0.25098', 'undefined', 'undefined', 'undefined']);
  });

  // 7.10.4: the subfunctions are "1-input functions" with "the same output dimensionality", and "the domain of each function" holds its Encode pair; Ghostscript 10.05.1 refuses the whole function otherwise, and Poppler 25.03 for the counts, whichever subfunction the tint selects.
  it('gives no colour through a stitching transform with a subfunction the tint does not reach that is outside the class', () => {
    const further: ReadonlyArray<TestObject> = [
      { number: 130, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ pop pop 0.8 }') },
      { number: 131, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 0.5 lt { 0.8 } { 0.8 } ifelse }') },
      { number: 132, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop 0.000000000000001 pop 0.8 }') },
    ];
    const stitched = (second: string): string =>
      evaluateFunction(`<</FunctionType 3/Domain[0 1]/Functions[120 0 R ${second}]/Bounds[0.5]/Encode[0 0.5 0.5 1]>>`, [0.25], further);
    expect([
      stitched('121 0 R'),
      stitched('<</FunctionType 2/Domain[0.5 1]/C0[0.8]/C1[0.8]/N 1>>'),
      stitched('<</FunctionType 2/Domain[0.5625 1]/C0[0.8]/C1[0.8]/N 1>>'),
      stitched('<</FunctionType 2/Domain[0 0.9375]/C0[0.8]/C1[0.8]/N 1>>'),
      stitched('<</FunctionType 2/Domain[0 1]/C0[0.8 0.8]/C1[0.8 0.8]/N 1>>'),
      stitched('<</FunctionType 2/Domain[0 1]/C0[0.8]/C1[0.8]/N 1/Range[0 1 0 1]>>'),
      stitched('130 0 R'),
      stitched('131 0 R'),
      stitched('132 0 R'),
    ]).toStrictEqual(['DeviceGray 0.2', 'DeviceGray 0.2', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
  });

  // Ghostscript 10.05.1 fails to read an object with a number of 256 characters or more, and paints the spot black.
  it('reads a function object with a number of 32 characters and refuses one of 33, in the function or in a subfunction the tint does not reach', () => {
    const stitched = (digits: number): string =>
      evaluateFunction(
        '<</FunctionType 3/Domain[0 1]/Functions[120 0 R 130 0 R]/Bounds[0.5]/Encode[0 0.5 0.5 1]>>',
        [0.25],
        [{ number: 130, body: constant(digits) }],
      );
    expect([evaluateFunction(constant(32), [0]), evaluateFunction(constant(33), [0]), stitched(32), stitched(33)]).toStrictEqual([
      'DeviceGray 0.2',
      'undefined',
      'DeviceGray 0.2',
      'undefined',
    ]);
  });

  it('evaluates one path through nested stitching functions on bounds, one function each, counting each against the processed bytes besides the charge of the evaluation', () => {
    // 15 stitching functions, each whose two subfunctions are the next, end in a type 2 function; Encode maps the bound 0.5 and 0.25 to themselves. Inside a subdomain the walk evaluates the 16 functions once; on the bound, which renderers place differently, it stops at the first. Each is measured after the transform is built at the other tint.
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: '[/Separation/Spot/DeviceGray 120 0 R]' },
      ...Array.from({ length: 15 }, (_, level) => ({
        number: 120 + level,
        body: `<</FunctionType 3/Domain[0 1]/Functions[${String(121 + level)} 0 R ${String(121 + level)} 0 R]/Bounds[0.5]/Encode[0 0.5 0.5 1]>>`,
      })),
      { number: 135, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
    ];
    const counted = (tint: number): readonly [string, number] =>
      inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read);
        const space = read(pdfReference(100, 0));
        transforms.alternate(space, [tint === 0.25 ? 0.5 : 0.25]);
        const before = currentMeter().used;
        const result = transforms.alternate(space, [tint]);
        return [result === undefined ? 'undefined' : String(result.components[0]), currentMeter().used - before] as const;
      });
    // Each evaluation charges 678 bytes before it runs: 192 for the evaluation, 16 for each stitching function and five for each of its two subfunctions, and 96 for the output of the type 2 function.
    expect([counted(0.25), counted(0.5)]).toStrictEqual([
      ['0.75', 678 + 16 + 5],
      ['undefined', 678 + 1 + 5],
    ]);
  });

  it('accepts a component whose renderers differ by 2^-12 of its range inside it and refuses one more, and one they may put at an end of the range only where all do', () => {
    const near = 2 ** -12;
    expect([
      agrees(0.5, bounds(0.5, 0.5 + near), 0, 1),
      agrees(0.5, bounds(0.5, 0.5 + near + 2 ** -40), 0, 1),
      agrees(1, bounds(1, 1), 0, 1),
      agrees(1, bounds(1 - 2 ** -30, 1), 0, 1),
      agrees(1, bounds(1, 1 + 2 ** -30), 0, 1),
      agrees(40, bounds(40, 40 + 200 * near), -100, 100),
      agrees(40, bounds(40, 40 + 200 * near + 2 ** -30), -100, 100),
    ]).toStrictEqual([true, false, true, false, false, true, false]);
  });

  it('lets a function past its limits throw', () => {
    expect(() => evaluate(106, [0.5])).toThrow(ResourceLimitError);
  });

  describe('evaluations kept', () => {
    it('evaluates a sampled DeviceN transform once for each of three tints painted 100,000 times', () => {
      // Two colorants, four outputs, 2 × 2 samples of 8 bits for each output.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/DeviceN[/A/B]/DeviceCMYK 110 0 R]' },
        {
          number: 110,
          body: streamBody('/FunctionType 0/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]/Size[2 2]/BitsPerSample 8', '\u0000'.repeat(4) + '\u00ff'.repeat(12)),
        },
      ];
      const tints = [
        [0.25, 0.5],
        [0.5, 0.25],
        [1, 1],
      ];
      const [miss = 0, ...repeated] = charges(objects, 100, [
        [0.75, 0.75],
        [0.75, 0.25],
        ...Array.from({ length: 100_000 }, (_, index) => tints[index % 3] ?? []),
      ]).slice(1);
      expect(miss).toBeGreaterThan(0);
      // Each lookup charges one byte for each tint compared with the last ones and four for each tint spelled in a key, which the tints cycling through three spell every time.
      expect(repeated.reduce((sum, value) => sum + value, 0)).toBe(3 * miss + (100_000 - 3) * 2 * (1 + 4));
      expect(repeated.slice(0, 3)).toStrictEqual([miss, miss, miss]);
    });

    it('charges a lookup of the tints asked for last only for comparing them', () => {
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/DeviceN[/A/B]/DeviceCMYK 110 0 R]' },
        { number: 110, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{ pop pop 0 0 0 0 }') },
      ];
      const [, miss = 0, ...lookups] = charges(objects, 100, [
        [0.25, 0.5],
        [0.5, 0.25],
        [0.5, 0.25],
        [0.5, 0.25],
        [0.25, 0.5],
        [0.25, 0.5],
      ]);
      expect(miss).toBeGreaterThan(0);
      // One byte for each of the two tints compared, and four more for each spelled in a key when they differ from the last.
      expect(lookups).toStrictEqual([2, 2, 10, 2]);
    });

    it('gives each space and each set of tints its own evaluation, -0 apart from 0', () => {
      const objects: ReadonlyArray<TestObject> = [
        ...OBJECTS,
        // Each tint as it is, -0 too, which 1 mul keeps.
        { number: 116, body: '[/Separation/Spot/DeviceGray 117 0 R]' },
        { number: 117, body: streamBody('/FunctionType 4/Domain[-1 1]/Range[-1 1]', '{ 1 mul }') },
      ];
      const results = inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read);
        return [
          [100, 0.25],
          [104, 0.25],
          [100, 0.5],
          [116, -0],
          [116, 0],
          [116, -0],
        ].map(([number = 0, tint = 0]) => transforms.alternate(read(pdfReference(number, 0)), [tint])?.components);
      });
      expect(results).toStrictEqual([[0, 0.2, 0.1, 0.025], [0.5], [0, 0.4, 0.2, 0.05], [-0], [0], [-0]]);
      expect(results.slice(3).map(components => Object.is(components?.[0], -0))).toStrictEqual([true, false, true]);
    });

    it('keeps an evaluation that gives no colour', () => {
      // Two pops of one tint underflow the calculator stack.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 110 0 R]' },
        { number: 110, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop pop }') },
      ];
      const [miss = 0, again, other, later] = charges(objects, 100, [[0.25], [0.5], [0.5], [0.25], [0.5]]).slice(1);
      expect(miss).toBeGreaterThan(0);
      // Only comparing the tint with the last one asked for, and after another tint, comparing and spelling it.
      expect([again, other, later]).toStrictEqual([1, 5, 5]);
    });

    it('gives a failed evaluation again, not the evaluation before it, in a space that succeeds at other tints', () => {
      // 0.25 divided by the tint: 0.5 at 0.5, and an undefined result at 0.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 110 0 R]' },
        { number: 110, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 0.25 exch div }') },
      ];
      const results = inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read);
        const space = read(pdfReference(100, 0));
        return [[0.5], [0], [0], [0.5], [0]].map(tints => transforms.alternate(space, tints)?.components);
      });
      expect(results).toStrictEqual([[0.5], undefined, undefined, [0.5], undefined]);
    });

    it('keeps the evaluations of spaces of different colorant counts that share a transform apart', () => {
      // The one-input function evaluated at the first of two DeviceN tints would give a colour; the two tints give none.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 110 0 R]' },
        { number: 101, body: '[/DeviceN[/A/B]/DeviceGray 110 0 R]' },
        { number: 110, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
      ];
      const results = inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read);
        return [transforms.alternate(read(pdfReference(100, 0)), [0.5])?.components, transforms.alternate(read(pdfReference(101, 0)), [0.5, 0.25])?.components];
      });
      expect(results).toStrictEqual([[0.5], undefined]);
    });

    it('keeps new evaluations again after an edit drops the 4,096 kept', () => {
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 110 0 R]' },
        { number: 110, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
        { number: 111, body: 'null' },
      ];
      const used = inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read);
        const space = read(pdfReference(100, 0));
        for (let index = 0; index < 4096; index++) {
          transforms.alternate(space, [index / 8192]);
        }
        document.objects.set(pdfReference(111, 0), { kind: 'integer', value: 1 });
        return [[0.75], [0.875], [0.75]].map(tints => {
          const before = currentMeter().used;
          transforms.alternate(space, tints);
          return currentMeter().used - before;
        });
      });
      // The first builds again; the second is a new evaluation; the third finds the kept first, comparing and spelling its tint.
      expect(used.slice(1)).toStrictEqual([192 + 96 + 1 + 5, 5]);
    });

    it('keeps 4,096 evaluations and evaluates the next each time', () => {
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 110 0 R]' },
        { number: 110, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
      ];
      const kept = Array.from({ length: 4096 }, (_, index) => [index / 8192]);
      const used = charges(objects, 100, [...kept, ...kept, [0.75], [0.75]]);
      // The first call also builds the transform.
      const miss = used[1] ?? 0;
      expect(miss).toBeGreaterThan(0);
      // Each lookup of a kept evaluation charges one byte for comparing its tint and four for spelling it.
      expect(used.slice(4096, 8192).every(value => value === 5)).toBe(true);
      expect(used.slice(8192)).toStrictEqual([miss, miss]);
    });

    it('keeps evaluations holding 65,536 numbers and evaluates the next each time', () => {
      // 20 tints, four outputs and their bounds: 32 numbers each, so 2,048 evaluations hold 65,536; a failed evaluation in a Separation space holds its one tint.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: `[/DeviceN[${Array.from({ length: 20 }, (_, index) => `/C${String(index)}`).join('')}]/DeviceCMYK 110 0 R]` },
        { number: 110, body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(20)}]/Range[0 1 0 1 0 1 0 1]`, `{ ${'pop '.repeat(16)}}`) },
        { number: 101, body: '[/Separation/Spot/DeviceGray 111 0 R]' },
        { number: 111, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop pop }') },
      ];
      const kept = Array.from({ length: 2048 }, (_, index) => twentyTints(index / 4096));
      const used = inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read);
        const calls: ReadonlyArray<readonly [number, ReadonlyArray<number>]> = [
          ...[...kept, ...kept, twentyTints(0.75), twentyTints(0.75)].map(tints => [100, tints] as const),
          [101, [0.25]],
          [101, [0.25]],
          [101, [0.25]],
        ];
        return calls.map(([number, tints]) => {
          const before = currentMeter().used;
          transforms.alternate(read(pdfReference(number, 0)), tints);
          return currentMeter().used - before;
        });
      });
      // The first call to each space also builds its transform.
      const miss = used[1] ?? 0;
      expect(miss).toBeGreaterThan(0);
      // Each lookup of a kept evaluation charges five bytes for each of its 20 tints.
      expect(used.slice(2048, 4096).every(value => value === 100)).toBe(true);
      expect(used.slice(4096, 4098)).toStrictEqual([miss, miss]);
      // At 65,536 numbers, the one more of the failed evaluation is not kept either.
      // 192, three for each of the program's 11 bytes, 32 for its input and output, 512 for the failure and 5 for the lookup.
      expect(used.slice(4099)).toStrictEqual([774, 774]);
    });
  });

  describe('charges', () => {
    // 192 bytes for each evaluation besides its functions', one for each function evaluated on bounds, and five for each tint looked up.
    it.each([
      // For each of 3 outputs, 64 and 3 × 2^3 samples × (16 bits + 3 inputs), and one function on bounds.
      [
        'a sampled function by its outputs, samples, bits and inputs',
        '[/DeviceN[/A/B/C]/DeviceRGB 110 0 R]',
        [[streamBody('/FunctionType 0/Domain[0 1 0 1 0 1]/Range[0 1 0 1 0 1]/Size[2 2 2]/BitsPerSample 16', '\u0000'.repeat(48))]],
        [0.25, 0.5, 0.75],
        192 + 3 * (64 + 3 * 8 * 19) + 1,
      ],
      // 96 for each of three outputs.
      [
        'an exponential function by its outputs',
        '[/Separation/Spot/DeviceRGB 110 0 R]',
        [['<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>']],
        [0.25],
        192 + 288 + 1,
      ],
      // C0 defaults to [0], one output (7.10.3).
      [
        'an exponential function without C0 as one output',
        '[/Separation/Spot/DeviceGray 110 0 R]',
        [['<</FunctionType 2/Domain[0 1]/C1[1]/N 1>>']],
        [0.25],
        192 + 96 + 1,
      ],
      // 7.3.7: a reference to null is an absent entry.
      [
        'an exponential function whose C0 refers to null as one output',
        '[/Separation/Spot/DeviceGray 110 0 R]',
        [['<</FunctionType 2/Domain[0 1]/C0 111 0 R/C1[1]/N 1>>'], ['null']],
        [0.25],
        192 + 96 + 1,
      ],
      // 16 for the stitching function, five for each of its three subfunctions, and 96 for the costliest of them, the type 2 function in the middle, rather than the 41 of the program the tint selects or all three; two functions on bounds.
      [
        'a stitching function by its subfunctions and the costliest of them',
        '[/Separation/Spot/DeviceGray 110 0 R]',
        [
          ['<</FunctionType 3/Domain[0 1]/Functions[111 0 R 112 0 R 113 0 R]/Bounds[0.5 0.75]/Encode[0 0.5 0.5 0.75 0.75 1]>>'],
          [streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ }')],
          ['<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>'],
          [streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ }')],
        ],
        [0.25],
        192 + 16 + 15 + 96 + 2,
      ],
      // 16 for the stitching function, five for its subfunction, 16 for the one output of its Range, which it clips and checks on bounds, and 96 for the type 2 function; two functions on bounds.
      [
        'a stitching function by each output of its Range',
        '[/Separation/Spot/DeviceGray 110 0 R]',
        [['<</FunctionType 3/Domain[0 1]/Range[0 1]/Functions[111 0 R]/Bounds[]/Encode[0 1]>>'], ['<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>']],
        [0.25],
        192 + 16 + 5 + 16 + 96 + 2,
      ],
      // 16 for each of the three outputs of the Range, and 96 for each output of the type 2 function.
      [
        'a stitching function by each of the three outputs of its Range',
        '[/Separation/Spot/DeviceRGB 110 0 R]',
        [
          ['<</FunctionType 3/Domain[0 1]/Range[0 1 0 1 0 1]/Functions[111 0 R]/Bounds[]/Encode[0 1]>>'],
          ['<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>'],
        ],
        [0.25],
        192 + 16 + 5 + 48 + 288 + 2,
      ],
      // Each of two nested stitching functions charges its own Range of three outputs, which each clips; three functions on bounds.
      [
        'nested stitching functions by the outputs of the Range of each',
        '[/Separation/Spot/DeviceRGB 110 0 R]',
        [
          ['<</FunctionType 3/Domain[0 1]/Range[0 1 0 1 0 1]/Functions[111 0 R]/Bounds[]/Encode[0 1]>>'],
          ['<</FunctionType 3/Domain[0 1]/Range[0 1 0 1 0 1]/Functions[112 0 R]/Bounds[]/Encode[0 1]>>'],
          ['<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>'],
        ],
        [0.25],
        192 + 2 * (16 + 5 + 48) + 288 + 3,
      ],
      // Three for each of 30 bytes, 256 for each of the two rolls and none for the one in the comment, and 16 for each of two inputs and three outputs.
      [
        'a calculator function by its bytes, rolls, inputs and outputs',
        '[/DeviceN[/A/B]/DeviceRGB 110 0 R]',
        [[streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 1 1 roll 1 1 roll 0 % roll\n}')]],
        [0.25, 0.5],
        192 + 3 * 30 + 2 * 256 + 80 + 1,
      ],
      // Three for each of 32 bytes, 24 for each of or, xor and and, which loop over 32 bits, 8 for the arithmetic of cvi, and 16 for the input and the output; no function on bounds, since cvi is outside the class evaluated on bounds.
      [
        'a calculator function by its logical operators',
        '[/Separation/Spot/DeviceGray 110 0 R]',
        [[streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ cvi 1 or 1 xor 1 and pop 0.5 }')]],
        [0.25],
        192 + 3 * 32 + 3 * 24 + 8 + 32,
      ],
      // Three for each of 41 bytes, 8 for exp and 24 for xor inside the procedure that if may run, and 16 for the input and the output; outside the class evaluated on bounds.
      [
        'the operators of a calculator procedure',
        '[/Separation/Spot/DeviceGray 110 0 R]',
        [[streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop true { 2 2 exp 1 xor pop } if 0.5 }')]],
        [0.25],
        192 + 3 * 41 + 8 + 24 + 32,
      ],
    ])('charges %s', (_name, space, functions, tints, expected) => {
      const objects: ReadonlyArray<TestObject> = [{ number: 100, body: space }, ...functions.map(([body = ''], index) => ({ number: 110 + index, body }))];
      // The second evaluation, at other tints, after the first has built the transform.
      expect(charges(objects, 100, [tints.map(tint => tint / 2), tints])[1]).toBe(expected + 5 * tints.length);
    });

    it('charges an evaluation that fails 512 bytes more', () => {
      // Two pops of one tint underflow the calculator stack: 192, three for each of 11 bytes, and 16 for the input and the output.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 110 0 R]' },
        { number: 110, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop pop }') },
      ];
      expect(charges(objects, 100, [[0.25], [0.5]])[1]).toBe(192 + 33 + 32 + 512 + 5);
    });

    it('costs each function of a graph once, however many stitching functions refer to it, counting each object and array entry it walks', () => {
      // 15 stitching functions, each of eight subfunctions that are all the next, end in a type 2 function: 8^15 paths, and 16 objects. Walking each path would pass the budget.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 120 0 R]' },
        ...Array.from({ length: 15 }, (_, level) => ({
          number: 120 + level,
          body: `<</FunctionType 3/Domain[0 1]/Functions[${Array.from({ length: 8 }, () => `${String(121 + level)} 0 R`).join(' ')}]/Bounds[${Array.from({ length: 7 }, (_, index) => String((index + 1) / 8)).join(' ')}]/Encode[${Array.from({ length: 8 }, (_, index) => `${String(index / 8)} ${String((index + 1) / 8)}`).join(' ')}]>>`,
        })),
        { number: 135, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
      ];
      // 180,638 for reading the objects, 16 for the objects walked and 120 for the entries of their Functions arrays, and the evaluation: 192, 16 and 40 for each level, 96 for the type 2 function, and 16 functions on bounds, and five for the lookup.
      expect(firstCharge(objects, 200_000)).toBe(180_638 + 16 + 120 + 192 + 15 * (16 + 40) + 96 + 16 + 5);
    });

    it('walks a Functions array that stitching functions share once', () => {
      // 64 stitching functions under a stitching function share one indirect Functions array of 64 references to one type 2 function.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/Spot/DeviceGray 120 0 R]' },
        {
          number: 120,
          body: `<</FunctionType 3/Domain[0 1]/Functions[${Array.from({ length: 64 }, (_, index) => `${String(200 + index)} 0 R`).join(' ')}]/Bounds 151 0 R/Encode 152 0 R>>`,
        },
        ...Array.from({ length: 64 }, (_, index) => ({
          number: 200 + index,
          body: '<</FunctionType 3/Domain[0 1]/Functions 150 0 R/Bounds 151 0 R/Encode 152 0 R>>',
        })),
        { number: 150, body: `[${Array.from({ length: 64 }, () => '160 0 R').join(' ')}]` },
        { number: 151, body: `[${Array.from({ length: 63 }, (_, index) => String((index + 1) / 64)).join(' ')}]` },
        { number: 152, body: `[${Array.from({ length: 64 }, (_, index) => `${String(index / 64)} ${String((index + 1) / 64)}`).join(' ')}]` },
        { number: 160, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
      ];
      // 320,410 for reading the objects, 66 for the functions walked and 128 for the entries of the two Functions arrays, read once each, and the evaluation: 192, 16 and 320 for each of the two levels, 96 for the type 2 function, and three functions on bounds, and five for the lookup.
      // Besides, the function reader and the one on bounds each read again the 64 references 63 times, the 63 bounds 64 times and the 128 numbers of Encode 64 times, at 128 bytes an item.
      const again = 2 * 128 * (64 * 63 + 63 * 64 + 128 * 64);
      expect(firstCharge(objects, 5_000_000)).toBe(320_410 + 66 + 128 + 192 + 2 * (16 + 320) + 96 + 3 + 5 + again);
    });
  });
  describe('built transforms kept', () => {
    // Spaces 100, 101 and 102 drawn at tint 1 in the order A, B, A, C, A, B.
    const ORDER: ReadonlyArray<readonly [number, number]> = [
      [100, 1],
      [101, 1],
      [100, 1],
      [102, 1],
      [100, 1],
      [101, 1],
    ];
    // The last samples of A, B and C, in the order drawn.
    const COLOURS = [[0xc0 / 255], [0xb0 / 255], [0xc0 / 255], [0xa0 / 255], [0xc0 / 255], [0xb0 / 255]];
    // A build of A or B again, its objects parsed already: its 64 or 128 samples decoded, its one function walked and the 12 values of its dictionary read again, then 192 and 64 + 3 × 2 × (8 + 1) for the evaluation, one byte for the function on bounds and five for the lookup.
    const REBUILT_A = 64 + 1 + 12 + 192 + 118 + 1 + 5;
    const REBUILT_B = 128 + 1 + 12 + 192 + 118 + 1 + 5;
    // What the transforms of A, B and C are counted as holding: one function object each and its samples.
    // The bytes kept after each draw of ORDER under the default bound, in a document of the maxDecodedBytes given.
    const order = (maxDecodedBytes: number): ReadonlyArray<number> => keptDraws(undefined, ORDER, SAMPLED, { maxDecodedBytes }).map(([, bytes]) => bytes);
    const [A = 0, B = 0, C = 0] = SAMPLED_SIZES.map(size => BUILT + FUNCTION + SAMPLED_DICTIONARY + size);

    it('keeps built transforms while the bytes they are counted as holding are within the bound, and drops the least recently used past it', () => {
      const unbounded = keptDraws(undefined, ORDER);
      const [a = 0, b = 0, , c = 0] = unbounded.map(([charge]) => charge);
      expect(unbounded).toStrictEqual([
        [a, A, COLOURS[0]],
        [b, A + B, COLOURS[1]],
        [1, A + B, COLOURS[2]],
        [c, A + B + C, COLOURS[3]],
        [1, A + B + C, COLOURS[4]],
        [1, A + B + C, COLOURS[5]],
      ]);
      // A and C at the bound: C drops B, used before A, and B drops C.
      expect(keptDraws(A + C, ORDER)).toStrictEqual([
        [a, A, COLOURS[0]],
        [b, A + B, COLOURS[1]],
        [1, A + B, COLOURS[2]],
        [c, A + C, COLOURS[3]],
        [1, A + C, COLOURS[4]],
        [REBUILT_B, A + B, COLOURS[5]],
      ]);
      // One byte less: C drops B and then A, and A, built again, drops C.
      expect(keptDraws(A + C - 1, ORDER)).toStrictEqual([
        [a, A, COLOURS[0]],
        [b, A + B, COLOURS[1]],
        [1, A + B, COLOURS[2]],
        [c, C, COLOURS[3]],
        [REBUILT_A, A, COLOURS[4]],
        [REBUILT_B, A + B, COLOURS[5]],
      ]);
    });

    it("keeps transforms counted as holding up to four times the document's maxDecodedBytes by default", () => {
      // A + C is 19,676 bytes, four times 4,919: the default bound holds A and C at that limit, and at one byte less only C.
      expect(A + C).toBe(4 * 4919);
      expect([order(4919), order(4918)]).toStrictEqual([
        [A, A + B, A + B, A + C, A + C, A + B],
        [A, A + B, A + B, C, A, A + B],
      ]);
    });

    it('keeps a second transform of the smallest count only from a maxDecodedBytes of 4,266, the transform used last counting inside the bound', () => {
      // Two type 2 functions of FunctionType, Domain and N only, each counted 8,531 bytes: both fit four times 4,266 and not four times 4,265.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/A/DeviceGray 110 0 R]' },
        { number: 101, body: '[/Separation/B/DeviceGray 111 0 R]' },
        { number: 110, body: '<</FunctionType 2/Domain[0 1]/N 1>>' },
        { number: 111, body: '<</FunctionType 2/Domain[0 1]/N 2>>' },
      ];
      const draws = Array.from({ length: 6 }, (_, index) => [100 + (index % 2), 1] as const);
      const kept = (maxDecodedBytes: number): ReadonlyArray<number> => keptDraws(undefined, draws, objects, { maxDecodedBytes }).map(([, bytes]) => bytes);
      const T = BUILT + FUNCTION + DICTIONARY + 5 * VALUE + 3 * KEY + 19;
      expect(T).toBe(8531);
      expect([kept(4266), kept(4265)]).toStrictEqual([
        [T, 2 * T, 2 * T, 2 * T, 2 * T, 2 * T],
        [T, T, T, T, T, T],
      ]);
    });

    it('keeps two DeviceN transforms of 9,487,368 bytes of samples each drawn in turn at the default limits, building each once', () => {
      // Four colorants into DeviceCMYK, a grid of 33 points on each axis and 16-bit samples of four outputs: 9,487,368 bytes, nearly all 0x80, the first output of the first sample 0x1000 or 0x2000 and the fourth of the last 0xF000 or 0xE000.
      const samples = 33 ** 4 * 4 * 2;
      const table = (index: number): string => {
        const data = new Uint8Array(samples).fill(0x80);
        data.set([0x10 * (index + 1), 0, 0, 0, 0, 0, 0, 0], 0);
        data.set([0, 0, 0, 0, 0, 0, 0xf0 - 0x10 * index, 0], samples - 8);
        return latin1Text(deflateZlib(data));
      };
      const objects: ReadonlyArray<TestObject> = [0, 1].flatMap(index => [
        { number: 100 + index, body: `[/DeviceN[/A/B/C/D]/DeviceCMYK ${String(110 + index)} 0 R]` },
        {
          number: 110 + index,
          body: streamBody(
            '/FunctionType 0/Domain[0 1 0 1 0 1 0 1]/Range[0 1 0 1 0 1 0 1]/Size[33 33 33 33]/BitsPerSample 16/Filter/FlateDecode',
            table(index),
          ),
        },
      ]);
      const draws = Array.from({ length: 20 }, (_, index) => [100 + (index % 2), 1] as const);
      const result = keptDraws(undefined, draws, objects, { colorants: 4 });
      const [first = 0, second = 0] = result.map(([charge]) => charge);
      // After each is built, a draw compares its four tints with the last ones asked for, one byte each.
      expect(result.map(([charge]) => charge)).toStrictEqual([first, second, ...Array.from({ length: 18 }, () => 4)]);
      expect(result.at(-1)?.[2]).toStrictEqual([0, 0, 0, 0xe0_00 / 0xff_ff]);
    });

    it('counts each transform as 4,096 bytes, 3,072 for each function object, the data of its streams and 23 more for each byte of a calculator program', () => {
      // An indirect type 2 transform, a calculator transform of a program of 20 bytes, and a direct stitching transform over the type 2 one and a direct type 2 function.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/E/DeviceGray 110 0 R]' },
        { number: 101, body: '[/Separation/P/DeviceGray 111 0 R]' },
        {
          number: 102,
          body: '[/Separation/S/DeviceGray<</FunctionType 3/Domain[0 1]/Functions[110 0 R <</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]/Bounds[0.5]/Encode[0 1 0 1]>>]',
        },
        { number: 110, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
        { number: 111, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 exch sub 0 add }') },
      ];
      const draws: ReadonlyArray<readonly [number, number]> = [
        [100, 0.25],
        [101, 0.25],
        [102, 0.25],
      ];
      // Object 110: the dictionary, the nine values of FunctionType, Domain, C0, C1 and N, and their five keys of 23 bytes.
      const TYPE_2 = DICTIONARY + 9 * VALUE + 5 * KEY + 23;
      const E = BUILT + FUNCTION + TYPE_2;
      // Object 111: the program, the stream, the eight values of FunctionType, Domain, Range and Length, and their four keys of 29 bytes.
      const P = BUILT + FUNCTION + 20 + 23 * 20 + DICTIONARY + 8 * VALUE + 4 * KEY + 29;
      // The direct stitching function: its dictionary, the 13 values of FunctionType, Domain, Functions, Bounds and Encode besides its direct type 2 function, which counts as object 110 does, and five keys of 39 bytes; and object 110.
      const S = BUILT + 3 * FUNCTION + DICTIONARY + 13 * VALUE + 5 * KEY + 39 + 2 * TYPE_2;
      const kept = (maxKeptBytes: number | undefined): ReadonlyArray<number> => keptDraws(maxKeptBytes, draws, objects).map(([, bytes]) => bytes);
      expect([kept(undefined), kept(E + P + S), kept(E + P + S - 1), kept(P + S - 1)]).toStrictEqual([
        [E, E + P, E + P + S],
        [E, E + P, E + P + S],
        [E, E + P, P + S],
        [E, E + P, S],
      ]);
    });

    it('counts 352 bytes for each dictionary in the objects a transform reads, 256 for each string, 160 for each other value and 64 for each key, and one for each byte of their strings, names and keys, read by its functions or not', () => {
      // A type 2 function whose C0 is an indirect array, with an array, a string, a name and a dictionary of an empty dictionary and an empty string its functions do not read.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: '[/Separation/J/DeviceGray 110 0 R]' },
        { number: 110, body: '<</FunctionType 2/Domain[0 1]/C0 120 0 R/C1[1]/N 1/Junk[0 0 0 0 0 0 0 0 0 0]/Note(abcdefgh)/Kind/Spot/Sub<</a<<>>/b()>>>>' },
        { number: 120, body: '[0.25]' },
      ];
      // Object 110: the dictionary, the string, the 20 values of FunctionType, Domain, C0, C1, N, Junk and Kind, nine keys of 38 bytes and 12 bytes of the string and the name; Sub: two dictionaries, a string, and two keys of 2 bytes; object 120: the array and its entry.
      const J = BUILT + FUNCTION + DICTIONARY + STRING + 20 * VALUE + 9 * KEY + 38 + 12 + 2 * DICTIONARY + STRING + 2 * KEY + 2 + 2 * VALUE;
      expect(keptDraws(undefined, [[100, 0.5]], objects)).toStrictEqual([[expect.any(Number), J, [0.625]]]);
    });

    it('drops transforms that share large indirect arrays, counting the arrays for each', () => {
      // Spaces 80 to 91, whose type 2 functions name the same two indirect arrays of 1,000 entries, under a bound that holds three of them.
      const objects: ReadonlyArray<TestObject> = [
        ...Array.from({ length: 12 }, (_, index) => [
          { number: 80 + index, body: `[/Separation/S${String(index)}/DeviceGray ${String(300 + index)} 0 R]` },
          { number: 300 + index, body: `<</FunctionType 2/Domain[0 1]/C0 400 0 R/C1 401 0 R/N ${String(index + 1)}>>` },
        ]).flat(),
        { number: 400, body: `[${'0 '.repeat(1000)}]` },
        { number: 401, body: `[${'1 '.repeat(1000)}]` },
      ];
      // The dictionary, the seven values of FunctionType, Domain, C0, C1 and N, their five keys of 23 bytes, and each array with its entries.
      const T = BUILT + FUNCTION + DICTIONARY + 7 * VALUE + 5 * KEY + 23 + 2 * 1001 * VALUE;
      const draws = Array.from({ length: 12 }, (_, index) => [80 + index, 1] as const);
      expect(keptDraws(3 * T, draws, objects).map(([, bytes]) => bytes)).toStrictEqual([T, 2 * T, ...Array.from({ length: 10 }, () => 3 * T)]);
    });

    it('drops the transform used least recently, however often the others were used in turn', () => {
      // A, B, A, B, then C under a bound that holds B and C but not A, B and C: C drops A, used before B.
      const kept = keptDraws(B + C, [
        [100, 1],
        [101, 1],
        [100, 1],
        [101, 1],
        [102, 1],
      ]).map(([, bytes]) => bytes);
      expect(kept).toStrictEqual([A, A + B, A + B, A + B, B + C]);
    });

    it('frees the numbers the evaluations of a transform it drops hold for the others to keep', () => {
      // 2,048 evaluations of 20 tints and four outputs with their bounds hold the 65,536 numbers kept at most; under a bound of 0, the next transform built drops them, and keeps its own evaluations.
      const objects: ReadonlyArray<TestObject> = [
        { number: 100, body: `[/DeviceN[${Array.from({ length: 20 }, (_, index) => `/C${String(index)}`).join('')}]/DeviceCMYK 110 0 R]` },
        { number: 110, body: streamBody(`/FunctionType 4/Domain[${'0 1 '.repeat(20)}]/Range[0 1 0 1 0 1 0 1]`, `{ ${'pop '.repeat(16)}}`) },
        { number: 101, body: '[/Separation/Spot/DeviceGray 111 0 R]' },
        { number: 111, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
      ];
      const charged = (maxKeptBytes: number | undefined): ReadonlyArray<number> =>
        inOperation(() => {
          const document = textPdf({ pages: [{ content: '' }], objects });
          const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
          const transforms = new TintTransforms(document, read, maxKeptBytes);
          for (let index = 0; index < 2048; index++) {
            transforms.alternate(read(pdfReference(100, 0)), twentyTints(index / 4096));
          }
          return [[0.25], [0.5], [0.25]].map(tints => {
            const before = currentMeter().used;
            transforms.alternate(read(pdfReference(101, 0)), tints);
            return currentMeter().used - before;
          });
        });
      const [miss = 0] = charged(undefined).slice(1);
      expect(miss).toBeGreaterThan(5);
      // Unbounded, the 65,536 numbers stay and the repeat is evaluated again; under a bound of 0, it compares and spells its tint.
      expect([charged(undefined).slice(1), charged(0).slice(1)]).toStrictEqual([
        [miss, miss],
        [miss, 5],
      ]);
    });

    it('counts only the transforms built after an edit drops those kept', () => {
      // Under a bound of 0, B drops A; an edit of object 130 drops B; C is then all that is kept, and the bound drops nothing more.
      const objects: ReadonlyArray<TestObject> = [...SAMPLED, { number: 130, body: 'null' }];
      const kept = inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read, 0);
        const draw = (number: number): number => {
          transforms.alternate(read(pdfReference(number, 0)), [1]);
          return transforms.keptBytes;
        };
        const before = [draw(100), draw(101)];
        document.objects.set(pdfReference(130, 0), { kind: 'integer', value: 1 });
        return [...before, draw(102), draw(100)];
      });
      expect(kept).toStrictEqual([A, B, C, A]);
    });

    describe('built again', () => {
      // A stitching function: its dictionary, 10 values and five keys of 39 bytes; object 130: its dictionary, 1,010 values and six keys of 27 bytes; and the two function objects.
      const T = BUILT + 2 * FUNCTION + 2 * DICTIONARY + (10 + 1010) * VALUE + 11 * KEY + 39 + 27;
      // The first walks the stitching function and object 130, the others their own stitching function only, and no draw walks an object counted before.
      const WALKED = [1022, 11, 11, 11, 11, 0, 0, 0, 0, 0];

      it('walks each object once, and charges a transform built again one byte for each value its objects hold', () => {
        const unbounded = rounds(undefined, 'DeviceGray');
        const first = unbounded.slice(0, 5).map(([charge]) => charge);
        // Its objects read from the document's cache: the two functions and the Functions entry walked, the 1,022 values read again, and the evaluation: 192, 16 and 5 for the stitching function and 96 for the type 2 one, two functions on bounds and five for the lookup.
        const rebuilt = 3 + 1022 + 192 + 16 + 5 + 96 + 2 + 5;
        expect([unbounded, rounds(4 * T, 'DeviceGray')]).toStrictEqual([
          WALKED.map((walked, index) => [first[index] ?? 1, walked]),
          WALKED.map((walked, index) => [first[index] ?? rebuilt, walked]),
        ]);
      });

      it('does not walk again a stream it decodes again, knowing it by its dictionary', () => {
        // Under a bound of 0, B drops A and A drops B; each decode of A's sampled function makes a new stream over the same dictionary of 12 values.
        const walked = inOperation(() => {
          const document = textPdf({ pages: [{ content: '' }], objects: SAMPLED });
          const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
          const transforms = new TintTransforms(document, read, 0);
          return [100, 101, 100, 101].map(number => {
            const before = transforms.walkedValues;
            transforms.alternate(read(pdfReference(number, 0)), [1]);
            return transforms.walkedValues - before;
          });
        });
        expect(walked).toStrictEqual([12, 12, 0, 0]);
      });

      it('charges a transform built again for the values it reads when no evaluation follows', () => {
        // An alternate space that cannot be read gives no colour, after the transform is built.
        const bounded = rounds(4 * T, 'Bogus');
        const first = rounds(undefined, 'Bogus')
          .slice(0, 5)
          .map(([charge]) => charge);
        expect(bounded).toStrictEqual(WALKED.map((walked, index) => [first[index] ?? 3 + 1022, walked]));
      });
    });

    it('builds the transform of a direct space again after an edit of an object it reads', () => {
      // A direct space whose direct stitching function names object 130, a type 2 function from 0 to 0.2, which the edit replaces with object 131, from 0 to 0.8.
      const objects: ReadonlyArray<TestObject> = [
        { number: 120, body: '<</D[/Separation/X/DeviceGray<</FunctionType 3/Domain[0 1]/Functions[130 0 R]/Bounds[]/Encode[0 1]>>]>>' },
        { number: 130, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[0.2]/N 1>>' },
        { number: 131, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[0.8]/N 1>>' },
      ];
      const colours = inOperation(() => {
        const document = textPdf({ pages: [{ content: '' }], objects });
        const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
        const transforms = new TintTransforms(document, read);
        const resources = read(pdfReference(120, 0));
        const space = resources?.kind === 'dictionary' ? resources.entries.get(pdfName('D').bytes) : undefined;
        const first = transforms.alternate(space, [0.5])?.components;
        const replacement = read(pdfReference(131, 0));
        if (replacement !== undefined) {
          document.objects.set(pdfReference(130, 0), replacement);
        }
        return [first, transforms.alternate(space, [0.5])?.components, transforms.alternate(space, [0.5])?.components];
      });
      expect(colours).toStrictEqual([[0.1], [0.4], [0.4]]);
    });

    describe('spaces that name one indirect function', () => {
      it.each([
        [70, 1_048_576],
        [200, 330_000],
      ])('builds and keeps one transform for %i spaces over %i samples drawn in turn', (spaces, size) => {
        const draws = sharedTableTurns(spaces, size);
        const [first, kept] = draws[0] ?? [0, 0];
        // The first draw decodes the table; every later draw, of any space, compares its tint with the last one asked for.
        expect(first).toBeGreaterThan(size);
        expect(draws).toStrictEqual([[first, kept], ...Array.from({ length: 20 * spaces - 1 }, () => [1, kept])]);
        // The function object: its stream dictionary, the 12 values of FunctionType, Domain, Range, Size, BitsPerSample, Filter and Length, their seven keys of 52 bytes and the 11 of FlateDecode, and its samples.
        expect(kept).toBe(BUILT + FUNCTION + DICTIONARY + 12 * VALUE + 7 * KEY + 52 + 11 + size);
      });

      it('gives each space the colour of its own alternate space', () => {
        // Object 130 gives 0.5, 0.25 and 0.75 at tint 1, which DeviceRGB and a Lab space ranging over 100 in a and b take, a Lab space ranging over 0.5 does not, and DeviceGray, of one component, does not either.
        const objects: ReadonlyArray<TestObject> = [
          { number: 100, body: '[/Separation/A/DeviceRGB 130 0 R]' },
          { number: 101, body: '[/Separation/B[/Lab<</WhitePoint[0.9505 1 1.089]/Range[-100 100 -100 100]>>]130 0 R]' },
          { number: 102, body: '[/Separation/C[/Lab<</WhitePoint[0.9505 1 1.089]/Range[-0.5 0.5 -0.5 0.5]>>]130 0 R]' },
          { number: 103, body: '[/Separation/D/DeviceGray 130 0 R]' },
          { number: 130, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[0.5 0.25 0.75]/N 1>>' },
        ];
        const results = inOperation(() => {
          const document = textPdf({ pages: [{ content: '' }], objects });
          const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
          const transforms = new TintTransforms(document, read);
          return [100, 101, 102, 103, 100].map(number => {
            const reference = pdfReference(number, 0);
            const space = read(reference);
            const before = currentMeter().used;
            const colour = transforms.alternate(space, [1], reference);
            const alternate = colour?.space?.kind === 'name' ? latin1Text(colour.space.bytes) : colour?.space?.kind;
            return [alternate, colour?.components, currentMeter().used - before] as const;
          });
        });
        const first = results[0]?.[2] ?? 0;
        expect(results).toStrictEqual([
          ['DeviceRGB', [0.5, 0.25, 0.75], first],
          ['array', [0.5, 0.25, 0.75], 1],
          [undefined, undefined, 1],
          [undefined, undefined, 1],
          ['DeviceRGB', [0.5, 0.25, 0.75], 1],
        ]);
      });
    });

    it('keeps the transform used last whatever its size, building a dropped one again on its next use', () => {
      const draws: ReadonlyArray<readonly [number, number]> = [
        [100, 1],
        [100, 1],
        [101, 1],
        [100, 1],
        [100, 1],
      ];
      const [a = 0, , b = 0] = keptDraws(undefined, draws).map(([charge]) => charge);
      const expected = [
        [a, A, COLOURS[0]],
        [1, A, COLOURS[0]],
        [b, B, COLOURS[1]],
        [REBUILT_A, A, COLOURS[0]],
        [1, A, COLOURS[0]],
      ];
      expect([keptDraws(0, draws), keptDraws(A - 1, draws)]).toStrictEqual([expected, expected]);
    });

    it('bounds the transforms of direct spaces too', () => {
      // The direct space at a tint inside its one subdomain, which gives no colour, then B, and the direct space twice.
      const draws: ReadonlyArray<readonly [number, number]> = [
        [103, 0.5],
        [101, 1],
        [103, 0.5],
        [103, 0.5],
      ];
      const [d = 0, b = 0] = keptDraws(undefined, draws).map(([charge]) => charge);
      // The build again: the 64 samples decoded, the stitching function, its Functions entry and the sampled function walked, and the 11 values of the direct stitching function and 12 of the sampled one read again; the evaluation: 192, 16 and 5 for the stitching function and 118 for the sampled one, two functions on bounds and five for the lookup.
      const rebuilt = 64 + 3 + 11 + 12 + 192 + 16 + 5 + 118 + 2 + 5;
      // Two function objects: the direct stitching function, its dictionary, 10 values and five keys of 39 bytes, and the sampled function of space 100 with its 64 samples.
      const D = BUILT + 2 * FUNCTION + DICTIONARY + 10 * VALUE + 5 * KEY + 39 + SAMPLED_DICTIONARY + 64;
      expect([keptDraws(undefined, draws), keptDraws(0, draws)]).toStrictEqual([
        [
          [d, D, undefined],
          [b, D + B, COLOURS[1]],
          [1, D + B, undefined],
          [1, D + B, undefined],
        ],
        [
          [d, D, undefined],
          [b, B, COLOURS[1]],
          [rebuilt, D, undefined],
          [1, D, undefined],
        ],
      ]);
    });

    it('frees the evaluations of a transform it drops for the others to keep', () => {
      // 4,096 evaluations of A, then B at 0.25, 0.5 and 0.25: under a bound that holds A or B but not both, B drops A and its evaluations, and keeps its own.
      const draws: ReadonlyArray<readonly [number, number]> = [
        ...Array.from({ length: 4096 }, (_, index) => [100, index / 8192] as const),
        [101, 0.25],
        [101, 0.5],
        [101, 0.25],
      ];
      const charged = (maxKeptBytes: number | undefined): ReadonlyArray<number> =>
        keptDraws(maxKeptBytes, draws)
          .slice(4097)
          .map(([charge]) => charge);
      const [miss = 0] = charged(undefined);
      expect(miss).toBeGreaterThan(5);
      expect([charged(undefined), charged(A + B - 1)]).toStrictEqual([
        [miss, miss],
        [miss, 5],
      ]);
    });

    describe('properties', () => {
      it('gives the colours of an unbounded instance under any bound', async () => {
        const draws = fc.array(fc.tuple(fc.constantFrom(100, 101, 102, 103, 104), fc.constantFrom(0, 0.5, 1)), { maxLength: 24 });
        await fc.assert(
          fc.property(draws, fc.constantFrom(0, 7300, 14_600, 22_000), (sequence, maxKeptBytes) => {
            const colours = (bound: number | undefined): ReadonlyArray<ReadonlyArray<number> | undefined> =>
              keptDraws(bound, sequence).map(([, , colour]) => colour);
            expect(colours(maxKeptBytes)).toStrictEqual(colours(undefined));
          }),
        );
      });
    });
  });
});

const key = (name: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(name);

// /Longer (abc) /B [1 2], counted as 352 bytes for the dictionary, 64 + 6 + 256 + 3 for the first entry and 64 + 1 + 3 × 160 for the second, which differs from /A 1 in the number of entries, the length of a name and the kind of a value.
const yielded = (): Array<[Uint8Array<ArrayBuffer>, PdfDirectObject]> => [
  [key('Longer'), pdfLiteralString('abc')],
  [key('B'), pdfArray([pdfInteger(1), pdfInteger(2)])],
];

// Stores /A 1 but yields other entries.
class YieldsOthers extends PdfDictionaryEntries {
  override *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
    yield* yielded();
  }
}

// Yields each entry it stores twice, read from the instance it is called on.
class YieldsTwice extends PdfDictionaryEntries {
  override *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
    for (const entry of super.entries()) {
      yield entry;
      yield entry;
    }
  }
}

describe('objects counted', () => {
  it('counts the entries a subclass yields from the instance it is called on', () => {
    expect(countedObject(pdfDictionary(new YieldsTwice().set(key('A'), pdfInteger(1)).set(key('Longer'), pdfLiteralString('abc'))))).toStrictEqual({
      bytes: 1460,
      values: 5,
    });
  });

  it('counts the entries through entries when the entries of the class is replaced after it is loaded', () => {
    using entries = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
    expect([countedObject(pdfDictionary(new PdfDictionaryEntries().set(key('A'), pdfInteger(1)))), entries.mock.calls.length]).toStrictEqual([
      { bytes: 577, values: 2 },
      1,
    ]);
  });

  it('counts the entries a subclass yields from entries, not those it stores', () => {
    const entries = new YieldsOthers().set(key('A'), pdfInteger(1));
    expect([countedObject(pdfDictionary(entries)), countedObject({ kind: 'stream', dictionary: entries, data: new Uint8Array() })]).toStrictEqual([
      { bytes: 1226, values: 5 },
      { bytes: 1226, values: 5 },
    ]);
  });

  it('reads entries once for each dictionary it counts, from an accessor an instance defines', () => {
    const entries = new PdfDictionaryEntries().set(key('A'), pdfInteger(1));
    let reads = 0;
    Object.defineProperty(entries, 'entries', {
      get: () => {
        reads++;
        return yielded;
      },
    });
    expect([countedObject(pdfArray([pdfDictionary(entries), pdfDictionary(entries)])), reads]).toStrictEqual([{ bytes: 2612, values: 11 }, 2]);
  });

  it('counts the entries an object of entries yields from entries, from a caller without type checking', () => {
    const entries = { entries: yielded };
    // @ts-expect-error -- a caller without type checking can pass any object with an entries method as the entries.
    expect(countedObject(pdfDictionary(entries))).toStrictEqual({ bytes: 1226, values: 5 });
  });
});

describe('held bytes', () => {
  it('takes what the transforms it keeps count, with 640 bytes for each evaluation and 16 for each number they hold, gives back what its bound drops, and the rest at releaseHeld', () => {
    const account = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkPaints' }).account('The tint transforms');
    const figures = inOperation(() => {
      const document = textPdf({ pages: [{ content: '' }], objects: sharedJunk('DeviceGray') });
      const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
      // A bound of one transform, so that building the next drops the one before it with its evaluations.
      const transforms = new TintTransforms(document, read, 200_000, account);
      const kept = [
        [100, 0.25],
        [100, 0.5],
        [100, 0.5],
        [101, 0.25],
      ].map(([number = 0, tint = 0]) => {
        transforms.alternate(read(pdfReference(number, 0)), [tint]);
        return [transforms.keptBytes, account.rawBytes] as const;
      });
      transforms.releaseHeld();
      return [kept, account.peakBytes, account.rawBytes];
    });
    // 704 bytes an evaluation of one tint, one output and its two bounds; a tint met again keeps nothing more. The peak is taken before the transform the second space builds is kept, beside the first and its two evaluations, which the bound then drops.
    expect(figures).toStrictEqual([
      [
        [174_914, 175_618],
        [174_914, 176_322],
        [174_914, 176_322],
        [174_914, 175_618],
      ],
      2 * 174_914 + 2 * 704,
      0,
    ]);
  });
});
