import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { InterpretOptions, InterpretResult } from './interpretOptions.ts';

import { describe, expect, it } from 'vitest';

import { currentMeter } from '../operation/operation.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';

// A handler of events the test does not read.
const ignored = (): undefined => undefined;
const PAINT: InterpretOptions = { paint: ignored };
const COVER: InterpretOptions = { cover: ignored };
const DRAW: InterpretOptions = { draw: ignored };

const interpret = inOperationOf((page: TestPage, options: InterpretOptions, objects: ReadonlyArray<TestObject> = []): InterpretResult & { charged: number } => {
  const document = textPdf({ pages: [page], objects });
  const before = currentMeter().used;
  const result = interpretPage(document, 0, options);
  return { ...result, charged: currentMeter().used - before };
});

const repeated = (text: string, count: number): string => Array.from({ length: count }, () => text).join(' ');

// What the third run of `operators` charges beyond what the same operators charge where the array of `resources` holds 1 item instead of 1,000.
const perRun = (operators: string, resources: (items: number) => string, options: InterpretOptions): number => {
  const third = (items: number): number => {
    const [two, three] = [2, 3].map(count => interpret({ content: repeated(operators, count), resources: resources(items) }, options).charged);
    return (three ?? 0) - (two ?? 0);
  };
  return third(1000) - third(1);
};

const deviceN = (names: string): string => `/ColorSpace<</S[/DeviceN[${names}]/DeviceGray 110 0 R]>>`;

describe('work on an array of the file at each operator', () => {
  it.each([
    [
      'gs, the names of a BM array none of which is a blend mode',
      '/G gs',
      (items: number) => `/ExtGState<</G<</BM[${repeated('/Nope', items)}]>>>>`,
      PAINT,
      128,
    ],
    [
      'gs, the lengths of a dash array that holds a reference',
      '/G gs',
      (items: number) => `/ExtGState<</G<</D[[${repeated('1', items - 1)} 110 0 R]0]>>>>`,
      DRAW,
      128,
    ],
    ['gs, the items of a D entry past the two it takes', '/G gs', (items: number) => `/ExtGState<</G<</D[[1]${repeated('0', items + 1)}]>>>>`, DRAW, 128],
    ['cs, a tint for each colorant of a DeviceN space', '/S cs', (items: number) => deviceN(repeated('/Spot', items)), PAINT, 8],
    [
      'a fill in a DeviceN space, nothing past the first, which reads its names',
      '1 0 0 1 re f',
      (items: number) => deviceN(repeated('/None', items)),
      COVER,
      0,
    ],
  ] as const)('charges at each %s', (_, operators, resources, options, bytes) => {
    expect(perRun(operators, resources, options)).toBe(999 * bytes);
  });

  it.each([
    ['up to the first other than None', PAINT, 38 * 128],
    // The fill of 40 names that are all None is no cover, whose plates are not read; the other reads 2 of its names to tell that it paints, and then all 40.
    ['and once more, all of them, for the plates of the covers it makes', COVER, -2 * 128],
  ] as const)('charges the names of a DeviceN space once for the fills in it, %s', (_, options, more) => {
    // The two arrays are of one length, so that reading the page charges both alike.
    const [none, spot] = [repeated('/None', 40), `/None /Spot ${repeated('/None', 38)}`].map(
      names => interpret({ content: `/S cs ${repeated('0 0 1 1 re f', 5)}`, resources: deviceN(names) }, options).charged,
    );
    expect((none ?? 0) - (spot ?? 0)).toBe(more);
  });

  it('stops at the first name of a BM array that is a blend mode', () => {
    // The two arrays are of one length, so that reading the page charges both alike.
    const [last, first] = ['/Nope /Nope /Screen', '/Screen /Nope /Nope'].map(
      names => interpret({ content: '/G gs', resources: `/ExtGState<</G<</BM[${names}]>>>>` }, PAINT).charged,
    );
    expect((last ?? 0) - (first ?? 0)).toBe(2 * 128);
  });

  it.each([
    ['Matrix', '/X Do', '/Matrix[1 0 0 1 0 0 120 1 R]/BBox[0 0 9 9]'],
    ['BBox', '/X Do', '/BBox[0 0 9 9 120 1 R]'],
  ])('leaves the items of a form %s of another length unread', (_, content, entries) => {
    // Object 120 has generation 0, so reading the reference would be reported.
    const objects = [
      { number: 110, body: streamBody(`/Subtype/Form${entries}`, '0 0 1 1 re f') },
      { number: 120, body: '1' },
    ];
    expect(interpret({ content, resources: '/XObject<</X 110 0 R>>' }, PAINT, objects).warnings).toStrictEqual([]);
  });

  it.each([
    ['Lab', '[/Lab<</WhitePoint[1 1 1]/Range[0 1 0 1 120 1 R]>>]'],
    ['ICCBased', '[/ICCBased 110 0 R]'],
  ])('leaves the items of the Range of a %s space of another length unread', (_, space) => {
    const objects = [
      { number: 110, body: streamBody('/N 3/Range[0 1 0 1 0 1 120 1 R]', '') },
      { number: 120, body: '1' },
    ];
    expect(interpret({ content: '/S cs', resources: `/ColorSpace<</S ${space}>>` }, PAINT, objects).warnings).toStrictEqual([]);
  });
});
