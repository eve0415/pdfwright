import type { RenderedPage } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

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

  it('refuses a Uint8Array of 128 bytes before copying it, and copies one of 127 bytes once', () => {
    // A subclass is a Uint8Array to the option, and counts the copies made of it.
    class Counted extends Uint8Array {
      copies = 0;
      override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
        this.copies++;
        return super.slice(start, end);
      }
    }
    const tooLong = new Counted(128);
    expect(drawing(fourth(tooLong))).toThrow(InvalidArgumentError);
    expect(drawing(fourth(tooLong))).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.omitColorants[3]' }));
    const longest = new Counted(127);
    draw(fourth(longest));
    expect([tooLong.copies, longest.copies]).toStrictEqual([0, 1]);
  });

  it.each([
    ['a string of 127 code units', 'A'.repeat(127)],
    ['a string of 64 code units and 127 UTF-8 bytes', `${'é'.repeat(63)}A`],
    ['a Uint8Array of 127 bytes', new Uint8Array(127).fill(0x41)],
    ['a string with a surrogate pair', 'Sp😀t'],
  ])('accepts %s', (_name, item) => {
    expect([...draw(fourth(item)).rgba]).toStrictEqual([255, 0, 0, 255, 0, 0, 255, 255]);
  });

  it('draws the page for an empty list as without the option', () => {
    const unset = renderPage(document, 0, { size: PPI_72 });
    const empty = draw([]);
    expect([[...empty.rgba], empty.warnings]).toStrictEqual([[...unset.rgba], unset.warnings]);
    expect([...unset.rgba]).toStrictEqual([255, 0, 0, 255, 0, 0, 255, 255]);
  });
});
