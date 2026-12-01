import type { PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { currentMeter, withOperation } from '../document/operation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { TintTransforms } from './tintTransform.ts';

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
const evaluateFunction = (body: string, tints: ReadonlyArray<number>): string =>
  inOperation(() => {
    const objects: ReadonlyArray<TestObject> = [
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

  it('clips the outputs to the range of the alternate space', () => {
    expect(evaluate(104, [1])).toBe('DeviceGray 1');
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

  it("charges each evaluation of a calculator function the length of its program to the operation's processed bytes", () => {
    // A Type 4 function has no loops (7.10.5), so one evaluation executes at most its program's operators.
    const charges = inOperation(() => {
      const document = textPdf({ pages: [{ content: '' }], objects: OBJECTS });
      const read = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'stream' ? value : document.objects.deref(value));
      const transforms = new TintTransforms(document, read);
      const space = read(pdfReference(108, 0));
      transforms.alternate(space, [0.5]);
      const used = [currentMeter().used];
      for (let index = 0; index < 2; index++) {
        transforms.alternate(space, [0.5]);
        used.push(currentMeter().used);
      }
      return used.slice(1).map((value, index) => value - (used[index] ?? 0));
    });
    // And one byte for the function evaluated on bounds.
    expect(charges).toStrictEqual([LONG_PROGRAM.length + 1, LONG_PROGRAM.length + 1]);
    // Under a budget of 100 programs, which reading the document also spends, 100 evaluations are refused rather than run.
    expect(() => {
      withOperation([], { maxProcessedBytes: LONG_PROGRAM.length * 100, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
        const document = textPdf({ pages: [{ content: '' }], objects: OBJECTS });
        const transforms = new TintTransforms(document, value => (value?.kind === 'stream' ? value : document.objects.deref(value)));
        const space = document.objects.deref(pdfReference(108, 0));
        for (let index = 0; index < 100; index++) {
          transforms.alternate(space, [0.5]);
        }
      });
    }).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  });

  it('gives no colour for a calculator transform that rounds -0.5, which PostScript rounds to 0 and Poppler 25.03 to -1', () => {
    expect(evaluate(109, [0])).toBe('undefined');
  });

  // Ghostscript 10.05.1 computes reals in single precision and promotes an integer sum past 32 bits to a real, Poppler 25.03 computes in double precision and wraps integers, and they round -1.5, branch at a stitching bound and read NUL differently.
  it.each([
    ['a comparison single precision decides otherwise', '{ pop 0.1 0.2 add 0.3 ne { 1 } { 0 } ifelse }', [0], 'undefined'],
    ['a real single precision cannot hold', '{ pop 1.00000001 1 gt { 1 } { 0 } ifelse }', [0], 'undefined'],
    ['exp compared at its seventh digit', '{ pop 2 0.5 exp 1.4142135 gt { 1 } { 0 } ifelse }', [0], 'undefined'],
    ['cvi of a real past 32 bits', '{ pop 3000000000 cvi 0 gt { 1 } { 0 } ifelse }', [0], 'undefined'],
    ['an integer sum past 32 bits', '{ pop 2147483647 1 add 0 gt { 1 } { 0 } ifelse }', [0], 'undefined'],
    ['round of -1.5', '{ pop -1.5 round 0.25 mul 1 add }', [0], 'undefined'],
    ['a bitshift by 32', '{ pop 1 32 bitshift 0 eq { 1 } { 0 } ifelse }', [0], 'undefined'],
    ['NUL between words', '{ pop -1.5\u0000round 0.25 mul 1 add }', [0], 'undefined'],
    ['round of 2.5, 3 in every reading', '{ pop 2.5 round 0.25 mul }', [0], 'DeviceGray 0.75'],
    ['a logical right shift of -8', '{ pop -8 -1 bitshift 2147483644 eq { 1 } { 0 } ifelse }', [0], 'DeviceGray 1'],
    ['an integer sum within 32 bits', '{ pop 16777217 16777216 sub }', [0], 'DeviceGray 1'],
    ['a comment that names round', '{ 0.5 mul % round\n}', [0.5], 'DeviceGray 0.25'],
    ['a product rounding changes only past the seventh digit', '{ 0.84 mul }', [1], 'DeviceGray 0.84'],
    ['a sum single precision rounds to 1', '{ pop 0.99999999 }', [0], 'undefined'],
  ])('evaluates a calculator transform with %s only where renderers agree', (_name, program, tints, expected) => {
    expect(evaluateFunction(streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program), tints)).toBe(expected);
  });

  it.each([
    ['inside a subdomain', [0.25], 'DeviceGray 0.2'],
    ['on a bound, which Ghostscript gives the subdomain to its left', [0.5], 'undefined'],
  ])('evaluates a stitching transform %s only where renderers agree', (_name, tints, expected) => {
    expect(evaluateFunction('<</FunctionType 3/Domain[0 1]/Functions[120 0 R 121 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>', tints)).toBe(expected);
  });

  it('gives no colour for a stitching transform at its last bound when that is the end of its Domain, which 7.10.4 gives the last subfunction and Ghostscript the one before', () => {
    const stitching = '<</FunctionType 3/Domain[0 1]/Functions[120 0 R 121 0 R]/Bounds[1]/Encode[0 1 0 1]>>';
    expect([evaluateFunction(stitching, [0.5]), evaluateFunction(stitching, [1])]).toStrictEqual(['DeviceGray 0.2', 'undefined']);
  });

  it('gives no colour for a stitching transform whose Bounds 7.10.4 forbids, which Ghostscript refuses', () => {
    expect(evaluateFunction('<</FunctionType 3/Domain[0 1]/Functions[120 0 R 121 0 R]/Bounds[0]/Encode[0 1 0 1]>>', [0.5])).toBe('undefined');
  });

  it('evaluates a sampled transform on and between its samples', () => {
    const sampled = streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[3]/BitsPerSample 8', '\u0000\u0080\u00ff');
    expect([0, 0.5, 0.75, 1].map(tint => evaluateFunction(sampled, [tint]))).toStrictEqual([
      'DeviceGray 0',
      'DeviceGray 0.501961',
      'DeviceGray 0.75098',
      'DeviceGray 1',
    ]);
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

  it('gives no colour where an input clipped to a Domain bound single precision cannot hold decides a branch', () => {
    // Tint 0 is clipped to 0.7, which Ghostscript and Poppler read as 0.699999988079071044921875.
    const program = streamBody('/FunctionType 4/Domain[0.7 1]/Range[0 1]', '{ 0.699999988079071044921875 gt { 1 } { 0 } ifelse }');
    expect([
      evaluateFunction(program, [0]),
      evaluateFunction(streamBody('/FunctionType 4/Domain[0.5 1]/Range[0 1]', '{ 0.5 gt { 0 } { 1 } ifelse }'), [0]),
    ]).toStrictEqual(['undefined', 'DeviceGray 1']);
  });

  it('evaluates one path through nested stitching functions on bounds, one function each, counting each against the processed bytes', () => {
    // 15 stitching functions, each whose two subfunctions are the next, end in a type 2 function; Encode maps the bound 0.5 and 0.25 to themselves. Inside a subdomain the walk evaluates the 16 functions once; on the bound, which renderers place differently, it stops at the first.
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
        transforms.alternate(space, [tint]);
        const before = currentMeter().used;
        const result = transforms.alternate(space, [tint]);
        return [result === undefined ? 'undefined' : String(result.components[0]), currentMeter().used - before] as const;
      });
    expect([counted(0.25), counted(0.5)]).toStrictEqual([
      ['0.75', 16],
      ['undefined', 1],
    ]);
  });

  it('lets a function past its limits throw', () => {
    expect(() => evaluate(106, [0.5])).toThrow(ResourceLimitError);
  });
});
