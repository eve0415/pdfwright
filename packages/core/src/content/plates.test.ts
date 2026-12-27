import type { TestObject } from '../testing/pdfBuilder.ts';
import type { PaintedPlates } from './plates.ts';

import { describe, expect, it } from 'vitest';

import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';
import { ALL_PLATES, glyphPlates, PROCESS_PLATES } from './plates.ts';

const FONT = '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
const STATES = '/ExtGState<</Over<</OP true/op true/OPM 1>>>>';
const [K, C] = [0b1000, 0b0001];

// The plates of each string the content of a page shows with a cover handler.
const platesOf = (content: string, resources: string, objects: ReadonlyArray<TestObject> = []): Array<PaintedPlates | undefined> => {
  const internals = textPdf({ pages: [{ content, resources: `${FONT}${STATES}${resources}` }], objects });
  const plates: Array<PaintedPlates | undefined> = [];
  inOperation(() =>
    interpretPage(internals, 0, {
      cover: () => undefined,
      text: event => {
        plates.push(event.plates);
      },
    }),
  );
  return plates;
};

const icc = (number: number, components: number): TestObject => ({ number, body: streamBody(`/N ${String(components)}`, '') });

describe('the plates of text', () => {
  it('are those its render mode fills and strokes, each under its own overprint flag', () => {
    const shown = [0, 1, 2, 3].map(mode => `${String(mode)} Tr (A) Tj`).join(' ');
    expect(platesOf(`1 0 0 0 K 0 0 0 1 k BT /F 9 Tf ${shown} /Over gs ${shown} ET`, '')).toStrictEqual([
      { inks: K, replaces: ALL_PLATES },
      { inks: C, replaces: ALL_PLATES },
      { inks: C | K, replaces: ALL_PLATES },
      { inks: PROCESS_PLATES, replaces: 0 },
      { inks: K, replaces: K },
      { inks: C, replaces: C },
      { inks: C | K, replaces: C | K },
      { inks: PROCESS_PLATES, replaces: 0 },
    ]);
  });

  // ISO 32000-1:2008, 8.6.5.6: a Default space takes the place of a device space, and converts its colours to inks that are not known.
  it('are every process plate where a Default space replaces DeviceGray or DeviceCMYK, in the resources of the text or of what draws it', () => {
    const text = 'BT /F 9 Tf 0 g (A) Tj 0 0 0 1 k (A) Tj ET';
    const form = { number: 112, body: streamBody(`/Subtype/Form/BBox[0 0 9 9]/Resources<<${FONT}>>`, text) };
    const inks = (spaces: string): Array<number | undefined> =>
      platesOf(`${text} /Fm Do`, `/ColorSpace<<${spaces}>>/XObject<</Fm 112 0 R>>`, [icc(110, 1), icc(111, 4), form]).map(plates => plates?.inks);
    expect([inks(''), inks('/DefaultGray[/ICCBased 110 0 R]'), inks('/DefaultCMYK[/ICCBased 111 0 R]')]).toStrictEqual([
      [K, K, K, K],
      [PROCESS_PLATES, K, PROCESS_PLATES, K],
      [K, PROCESS_PLATES, K, PROCESS_PLATES],
    ]);
  });

  it('are told apart for 26 spot colorants, and taken as one plate that no overprinting paint replaces for any further one and for a name past 127 bytes', () => {
    const spaces = [...Array.from({ length: 27 }, (_, index) => `S${String(index)}`), 'L'.repeat(127), 'L'.repeat(128)];
    const names = spaces.map((name, index) => `/C${String(index)}[/Separation/${name}/DeviceGray<</FunctionType 2/Domain[0 1]/N 1>>]`).join('');
    const shown = (order: ReadonlyArray<number>): Array<PaintedPlates | undefined> =>
      platesOf(`/Over gs BT /F 9 Tf ${order.map(index => `/C${String(index)} cs (A) Tj`).join(' ')} ET`, `/ColorSpace<<${names}>>`);
    const other = { inks: 0b1_0000, replaces: 0 };
    const own = Array.from({ length: 26 }, (_, index) => ({ inks: 1 << (5 + index), replaces: 1 << (5 + index) }));
    expect(shown(Array.from({ length: 27 }, (_, index) => index))).toStrictEqual([...own, other]);
    expect(shown([27, 28, 27])).toStrictEqual([own[0], other, own[0]]);
  });

  it('are the process plates a paint of no ink replaces, where it leaves a gap', () => {
    expect([
      glyphPlates([{ inks: 0, replaces: ALL_PLATES }]),
      glyphPlates([{ inks: 0, replaces: 0b10_0000 }]),
      glyphPlates([{ inks: 0, replaces: 0 }]),
      glyphPlates([
        { inks: 0, replaces: ALL_PLATES },
        { inks: 0b10_0000, replaces: 0b10_0000 },
      ]),
    ]).toStrictEqual([
      { inks: PROCESS_PLATES, replaces: ALL_PLATES },
      { inks: 0b10_0000, replaces: 0b10_0000 },
      { inks: PROCESS_PLATES, replaces: 0 },
      { inks: 0b10_0000, replaces: ALL_PLATES },
    ]);
  });
});
