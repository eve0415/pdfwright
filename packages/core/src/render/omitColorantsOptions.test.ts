import type { RenderedPage } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { hostileSpan, spanKinds } from '../testing/hostileSpans.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { MAX_COLORANT_NAME_BYTES } from './colour/omittedColorants.ts';
import { renderPage } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// Column 0 is filled in the Separation space Spot, red at tint 1, and column 1 in DeviceRGB blue.
const document = loadDocument(
  textPdfBytes({
    pages: [
      {
        content: '/S cs 1 scn 0 0 1 1 re f 0 0 1 rg 1 0 1 1 re f',
        resources: '/ColorSpace<</S[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]>>',
        entries: '/CropBox[0 0 2 1]',
      },
    ],
  }),
);

// A caller without type checking can pass any value, so the tests do.
const draw = (omitColorants: unknown): RenderedPage => {
  // @ts-expect-error -- a caller without type checking can pass any value.
  return renderPage(document, 0, { size: PPI_72, omitColorants });
};

// Three valid names before `item`, so that a refusal names the item at index 3.
const fourth = (item: unknown): Array<unknown> => ['Other', new Uint8Array(0), 'Third', item];

// The message of the refusal `value` meets.
const message = (value: unknown): string => {
  try {
    draw(value);
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      return error.message;
    }
    throw error;
  }
  throw new Error('the value was accepted');
};

// A call that draws the page with `value` as the option.
const drawing = (value: unknown) => (): void => {
  draw(value);
};

describe('the omitColorants option', () => {
  it.each([
    ['null', null],
    ['a string', 'Spot'],
    ['a Uint8Array', Uint8Array.of(0x53)],
    ['a Set of names', new Set(['Spot'])],
    ['an object with a length', { length: 1, 0: 'Spot' }],
    ['a number', 1],
  ])('refuses %s, naming the option', (_name, value) => {
    expect(drawing(value)).toThrow(InvalidArgumentError);
    expect(drawing(value)).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants' }));
  });

  it('refuses 257 names before reading any of them, naming the option, and accepts 256', () => {
    // The first item is not a name, so a check that read the items first would name it instead.
    const tooMany = drawing([1, ...Array.from({ length: 256 }, () => 'Spot')]);
    expect(tooMany).toThrow(InvalidArgumentError);
    expect(tooMany).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants' }));
    expect([...draw(Array.from({ length: 256 }, () => 'Spot')).rgba]).toStrictEqual([255, 255, 255, 255, 0, 0, 255, 255]);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a number', 1],
    ['a boolean', true],
    ['an object', {}],
    ['an array of a name', ['Spot']],
    ['a Uint16Array', Uint16Array.of(0x53)],
    ['an ArrayBuffer', new ArrayBuffer(1)],
    ['a String object', Object('Spot')],
  ])('refuses an item that is %s, naming the item', (_name, item) => {
    expect(drawing(fourth(item))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(item))).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants[3]' }));
  });

  it.each([
    ['a string of 128 code units', 'A'.repeat(128)],
    ['a string of 64 code units and 128 UTF-8 bytes', 'é'.repeat(64)],
    ['a Uint8Array of 128 bytes', new Uint8Array(128).fill(0x41)],
    ['a string with a lone high surrogate', 'Sp\uD800t'],
    ['a string with a lone low surrogate', '\uDC00'],
  ])('refuses %s, naming the item', (_name, item) => {
    expect(drawing(fourth(item))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(item))).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants[3]' }));
  });

  it('refuses a Uint8Array of 128 bytes without copying it, whatever length its own getter reports', () => {
    // A subclass is a Uint8Array to the option; this one reports 4 as its length and counts the copies made through its own slice.
    class Misreported extends Uint8Array {
      copies = 0;
      override get length(): number {
        return 4;
      }
      override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
        this.copies++;
        return super.slice(start, end);
      }
    }
    const tooLong = new Misreported(128);
    expect(drawing(fourth(tooLong))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(tooLong))).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants[3]' }));
    expect(tooLong.copies).toBe(0);
  });

  it('reads a subclass with a species constructor by its own bytes, never constructing the species, and refuses one of 128 bytes', () => {
    let constructed = 0;
    // Its species gives 200 bytes of another name wherever a method copies it.
    class Species extends Uint8Array {
      static get [Symbol.species](): Uint8ArrayConstructor {
        constructed++;
        return Uint8Array;
      }
      override slice(): Uint8Array<ArrayBuffer> {
        constructed++;
        return new Uint8Array(200).fill(0x41);
      }
    }
    const spot = new Species(4);
    spot.set([0x53, 0x70, 0x6f, 0x74]);
    expect([...draw(['Other', spot]).rgba]).toStrictEqual([255, 255, 255, 255, 0, 0, 255, 255]);
    const tooLong = new Species(128);
    expect(drawing(fourth(tooLong))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(tooLong))).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants[3]' }));
    expect(constructed).toBe(0);
  });

  it.each(spanKinds)('reads a Uint8Array whose %s is hostile by its own bytes, and refuses one of 128 bytes', kind => {
    // hostileSpan gives a subclass whose own length, subarray or species misreports its bytes.
    expect([...draw(['Other', hostileSpan(new TextEncoder().encode('Spot'), kind)]).rgba]).toStrictEqual([255, 255, 255, 255, 0, 0, 255, 255]);
    const tooLong = hostileSpan(new Uint8Array(128).fill(0x41), kind);
    expect(drawing(fourth(tooLong))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(tooLong))).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants[3]' }));
  });

  it('refuses a hostile Uint8Array whose buffer is detached, naming the item', () => {
    const name = hostileSpan(new TextEncoder().encode('Spot'), 'detached');
    structuredClone(name.buffer, { transfer: [name.buffer] });
    expect(drawing(fourth(name))).toThrow(expect.objectContaining({ reason: 'detached-input', argument: 'options.omitColorants[3]' }));
  });

  it('refuses a Uint8Array whose buffer is detached, naming the item, rather than reading it as the empty name', () => {
    const name = Uint8Array.of(0x53, 0x70, 0x6f, 0x74);
    structuredClone(name.buffer, { transfer: [name.buffer] });
    expect(drawing(fourth(name))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(name))).toThrow(expect.objectContaining({ reason: 'detached-input', argument: 'options.omitColorants[3]' }));
  });

  it('refuses a view out of bounds of a resizable buffer shrunk below it, naming the item', () => {
    const buffer = new ArrayBuffer(4, { maxByteLength: 8 });
    const name = new Uint8Array(buffer, 0, 4);
    name.set([0x53, 0x70, 0x6f, 0x74]);
    buffer.resize(2);
    expect(drawing(fourth(name))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(name))).toThrow(expect.objectContaining({ reason: 'detached-input', argument: 'options.omitColorants[3]' }));
  });

  it.each([
    ['a string of 127 code units', 'A'.repeat(127)],
    ['a string of 64 code units and 127 UTF-8 bytes', `${'é'.repeat(63)}A`],
    ['a Uint8Array of 127 bytes', new Uint8Array(127).fill(0x41)],
    ['a string with a surrogate pair', 'Sp😀t'],
  ])('accepts %s', (_name, item) => {
    expect([...draw(fourth(item)).rgba]).toStrictEqual([255, 0, 0, 255, 0, 0, 255, 255]);
  });

  describe('the message of a refused string', () => {
    it.each([
      ['the option', 'x'.repeat(100_000)],
      ['an item', ['x'.repeat(100_000)]],
    ])('names a string of 100,000 code units given as %s by its length, not its text', (_name, value) => {
      const text = message(value);
      expect(text).toContain('100000');
      expect(text).not.toContain('x'.repeat(MAX_COLORANT_NAME_BYTES + 1));
      expect(text.length).toBeLessThan(200);
    });

    it('quotes a string option of 127 code units and names one of 128 by its length', () => {
      expect(message('A'.repeat(127))).toContain(`"${'A'.repeat(127)}"`);
      const longer = message('A'.repeat(128));
      expect(longer).toContain('128');
      expect(longer).not.toContain('A'.repeat(128));
    });
  });

  it('draws the page for an empty list as without the option', () => {
    const unset = renderPage(document, 0, { size: PPI_72 });
    const empty = draw([]);
    expect([[...empty.rgba], empty.warnings]).toStrictEqual([[...unset.rgba], unset.warnings]);
    expect([...unset.rgba]).toStrictEqual([255, 0, 0, 255, 0, 0, 255, 255]);
  });
});
