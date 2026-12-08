import type { ColorantName } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// Drawn at 72 pixels per inch, each point is one pixel.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];

// A Separation space named `name`, as written in the file, painting red at tint 1 through DeviceRGB.
const separation = (name: string): string => `[/Separation/${name}/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]`;

// A page one pixel high whose column i, on a green ground, is filled in the Separation space whose name is written as `written[i]`.
const pageOf = (written: ReadonlyArray<string>): Uint8Array => {
  const spaces = written.map((name, index) => `/C${String(index)} ${separation(name)}`).join('');
  const fills = written.map((_, index) => `/C${String(index)} cs 1 scn ${String(index)} 0 1 1 re f`).join(' ');
  return textPdfBytes({
    pages: [
      {
        content: `0 1 0 rg 0 0 ${String(written.length)} 1 re f ${fills}`,
        resources: `/ColorSpace<<${spaces}>>`,
        entries: `/CropBox[0 0 ${String(written.length)} 1]`,
      },
    ],
  });
};

// The pixels of the page whose columns at `leftOut` are the green ground and whose others are red.
const columns = (count: number, leftOut: ReadonlyArray<number>): Array<number> =>
  Array.from({ length: count }, (_, index) => (leftOut.includes(index) ? GREEN : RED)).flat();

const pixels = (bytes: Uint8Array, omitColorants: ReadonlyArray<ColorantName>): Array<number> => [
  ...renderPage(loadDocument(bytes), 0, { size: PPI_72, omitColorants }).rgba,
];

const ascii = (text: string): Uint8Array => Uint8Array.from(text, character => character.charCodeAt(0));

describe('colorant names', () => {
  // Spot; spot, which differs in case; Spou, which differs in its last byte; Sp ot written with a #20 escape; Sp, 0xE9, t, which is not UTF-8; Spét written as its UTF-8 bytes; and Sp, 0xE8, t, which is not UTF-8 either and differs from Sp, 0xE9, t in one byte.
  const written = ['Spot', 'spot', 'Spou', 'Sp#20ot', 'Sp#e9t', 'Sp#c3#a9t', 'Sp#e8t'];
  const page = pageOf(written);

  it.each([
    ['Spot', ['Spot'], [0]],
    ['spot', ['spot'], [1]],
    ['Spou', ['Spou'], [2]],
    ['a string of the decoded name of #20', ['Sp ot'], [3]],
    ['the bytes of the decoded name of #20', [ascii('Sp ot')], [3]],
    ['the name as written, escape and all, beside Spot', ['Sp#20ot', 'Spot'], [0]],
    ['the bytes Sp, 0xE9, t', [Uint8Array.of(0x53, 0x70, 0xe9, 0x74)], [4]],
    ['the string Spét, which is its UTF-8 bytes', ['Spét'], [5]],
    ['a name of another case and another byte, beside spot', ['SPOT', 'Spox', 'spot'], [1]],
  ] as const)('compares %s with each colorant name byte for byte', (_name, names, leftOut) => {
    expect(pixels(page, names)).toStrictEqual(columns(written.length, leftOut));
  });

  it('leaves out a colorant named by the bytes listColorants gives for it', () => {
    const listed = listColorants(loadDocument(page))[0]?.colorants ?? [];
    const named = listed.map(colorant => colorant.name).filter(name => new TextDecoder('latin1').decode(name) === 'Sp ot' || name[2] === 0xe9);
    expect(named).toHaveLength(2);
    expect(pixels(page, named)).toStrictEqual(columns(written.length, [3, 4]));
  });

  it('matches a name of 127 bytes, given as a string or as bytes', () => {
    const long = 'A'.repeat(127);
    const bytes = pageOf([long, 'Spot']);
    expect(pixels(bytes, [long])).toStrictEqual(columns(2, [0]));
    expect(pixels(bytes, [ascii(long)])).toStrictEqual(columns(2, [0]));
  });

  it('matches a string of 64 code units whose UTF-8 bytes are 127', () => {
    // é is two bytes in UTF-8, so 63 of them and one A are 127 bytes in 64 code units.
    const name = `${'é'.repeat(63)}A`;
    const bytes = pageOf([`${'#c3#a9'.repeat(63)}A`, 'Spot']);
    expect(pixels(bytes, [name])).toStrictEqual(columns(2, [0]));
  });

  it('matches a name of 0 bytes', () => {
    // A name of 0 bytes is written as a solidus alone (ISO 32000-1:2008, 7.3.5).
    const bytes = pageOf(['', 'Spot']);
    expect(pixels(bytes, [''])).toStrictEqual(columns(2, [0]));
    expect(pixels(bytes, [new Uint8Array(0)])).toStrictEqual(columns(2, [0]));
  });

  it('holds 256 names, the last of which leaves out a colorant', () => {
    const names = [...Array.from({ length: 255 }, (_, index) => `Unused${String(index)}`), 'Spot'];
    expect(pixels(pageOf(['Spot', 'Other']), names)).toStrictEqual(columns(2, [0]));
  });

  it('leaves out nothing more for None', () => {
    // A Separation space whose colorant is None paints nothing already (ISO 32000-1:2008, 8.6.6.4), so its column is the ground whatever is named.
    const bytes = pageOf(['None', 'Spot', 'Other']);
    expect(pixels(bytes, ['None', 'Spot'])).toStrictEqual([...GREEN, ...GREEN, ...RED]);
  });
});
