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
    expect(charges).toStrictEqual([LONG_PROGRAM.length, LONG_PROGRAM.length]);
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

  it('gives no colour for a calculator transform that uses round or bitshift, which renderers evaluate differently on negative operands', () => {
    // round of -0.5 is 0 in Ghostscript and MuPDF and -1 in Poppler 25.03.
    expect(evaluate(109, [0])).toBe('undefined');
  });

  it('lets a function past its limits throw', () => {
    expect(() => evaluate(106, [0.5])).toThrow(ResourceLimitError);
  });
});
