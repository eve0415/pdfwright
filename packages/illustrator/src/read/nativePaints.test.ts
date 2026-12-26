import type { Paint } from '../model/illustratorDocument.ts';

import { ParseError, UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { savedEffect, savedNative, savedPath } from '../testing/nativeBuilder.ts';
import { atOffset, edited, encoder, lineStart, offsetOf, startOf, thrown } from '../testing/nativeEdits.ts';
import { date } from '../testing/nativeFixtures.ts';
import {
  black,
  blackFill,
  defaultStyle,
  fillAndStroke,
  filled,
  first,
  fourth,
  painted,
  read,
  readBody,
  second,
  solidStyle,
  subpathOf,
  third,
} from '../testing/savedArtwork.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { readNative } from './readNative.ts';

describe('grammar of files saved by Illustrator', () => {
  describe('paints', () => {
    // A gray level of 0.25 is black 0.75, which reading the level itself as black would not give.
    it('reads gray g and G as process black of one minus the level', () => {
      expect(read(fillAndStroke('0.25 g', '0 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0.75] }, { kind: 'process', cmyk: [0, 0, 0, 1] })],
      ]);
      expect(read(fillAndStroke('1 g', '0.75 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0] }, { kind: 'process', cmyk: [0, 0, 0, 0.25] })],
      ]);
    });

    it('reads a spot name 16 MiB long', () => {
      const name = 'a'.repeat(16 * 1024 * 1024);
      const spot = { name, alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } } as const;
      expect(read(fillAndStroke(`0.1 0.2 0.3 0.4 (${name}) 0.25 x`, '0 G'))).toStrictEqual([
        [painted({ kind: 'spot', spot, tint: 0.75 }, { kind: 'process', cmyk: [0, 0, 0, 1] })],
      ]);
    });

    // 1 − 0.7 in binary floating point is 0.30000000000000004, which writes as 0.3 and would not read back equal.
    it('reads a gray level as the black a native number would carry', () => {
      expect(read(fillAndStroke('0.7 g', '0.9 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0.3] }, { kind: 'process', cmyk: [0, 0, 0, 0.1] })],
      ]);
    });

    it('reads a named process colour with tint and flag 0 as its CMYK components', () => {
      expect(read(fillAndStroke('0.1 0.2 0.3 0.4 (placeholder) 0 0 Xk', '0.4 0.3 0.2 0.1 (other) 0 0 XK'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0.1, 0.2, 0.3, 0.4] }, { kind: 'process', cmyk: [0.4, 0.3, 0.2, 0.1] })],
      ]);
    });

    // The two fills are one paint, so the compound path is read rather than refused as painted differently.
    it('reads compound path members filled with a gray and with the equal process black', () => {
      const body = [...blackFill, '0 Ae', '*u', '0.25 g', ...savedPath(first, ['f']), '0 0 0 0.75 k', ...savedPath(second, ['f']), '*U'];
      expect(read(body)).toStrictEqual([
        [
          {
            kind: 'path',
            locked: false,
            geometry: { subpaths: [subpathOf(first), subpathOf(second)], fillRule: 'nonzero' },
            fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 0.75] }, overprint: false },
          },
        ],
      ]);
    });

    const rgbSpot = '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 1 Xx';
    const copper: Paint = {
      kind: 'spot',
      spot: { name: 'Copper Wash', alternate: { space: 'rgb', nativeCmyk: [0.07, 0.19, 0.31, 0.43], components: [0.56, 0.68, 0.82] } },
      tint: 0.625,
    };

    it('reads RGB spot fills and strokes with distinct alternates and complementary tints', () => {
      const ink = '0.04 0.17 0.28 0.49 0.62 0.74 0.96 (Slate Ink) 0.8125 1 XX';
      const bytes = savedNative([fillAndStroke(rgbSpot, ink)], date);
      const result = readNative(bytes, date, 'refuse');
      expect(result.document.layers.map(layer => layer.items)).toStrictEqual([
        [
          painted(copper, {
            kind: 'spot',
            spot: { name: 'Slate Ink', alternate: { space: 'rgb', nativeCmyk: [0.04, 0.17, 0.28, 0.49], components: [0.62, 0.74, 0.96] } },
            tint: 0.1875,
          }),
        ],
      ]);
      expect(result.skipped).toStrictEqual([]);
    });

    it.each([
      { definition: 'CMYK components', fill: '0.07 0.19 0.31 0.43 (Copper Wash) 0.375 x', stroke: String.raw`0.07 0.19 0.31 0.44 (Copper\040Wash) 0.25 X` },
      { definition: 'RGB components', fill: rgbSpot, stroke: '0.07 0.19 0.31 0.43 0.57 0.68 0.82 (Copper Wash) 0.25 1 XX' },
      { definition: 'native CMYK components', fill: rgbSpot, stroke: '0.07 0.19 0.31 0.44 0.56 0.68 0.82 (Copper Wash) 0.25 1 XX' },
      { definition: 'alternate space', fill: rgbSpot, stroke: '0.07 0.19 0.31 0.43 (Copper Wash) 0.25 X' },
    ])('refuses one colorant with conflicting $definition across layers', ({ fill, stroke }) => {
      const bytes = savedNative(
        [
          [...blackFill, fill, ...savedPath(first, ['f'])],
          [...blackFill, '0 R', defaultStyle, stroke, ...savedPath(second, ['s'])],
        ],
        date,
      );
      const read = () => readNative(bytes, date);
      expect(read).toThrow(ParseError);
      expect(read).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, stroke) }));
    });

    const teal = '0.71 0.33 0.29 0.14 (Tidal Ink) 0.1875 x';
    const otherTeal = '0.72 0.33 0.29 0.14 (Tidal Ink) 0.3125 x';

    it.each([
      { kind: 'hidden-object', lines: ['1 Xw', otherTeal, ...savedPath(second, ['f']), '0 Xw'], start: '2 10 m' },
      { kind: 'guide', lines: [otherTeal, ...savedPath(second, ['(guide) *'])], start: '2 10 m' },
      {
        kind: 'appearance',
        lines: savedEffect([otherTeal, ...savedPath(second, ['f'])], savedPath(third, ['n'])),
        start: '0 Ae\ru\r',
      },
    ])('ignores a conflicting spot alternate used only by $kind', ({ kind, lines, start }) => {
      const kept = [...blackFill, teal, ...savedPath(first, ['f'])];
      const bytes = savedNative([[...kept, ...lines]], date);
      const result = readNative(bytes, date);
      const expected = readNative(savedNative([kept], date), date).document;
      expect(result.document).toStrictEqual(expected);
      expect(result.skipped).toStrictEqual([{ kind, count: 1, firstOffset: offsetOf(bytes, start) }]);
      expect(writeIllustratorPdf(result.document)).toStrictEqual(writeIllustratorPdf(expected));
    });

    it('reports the second retained spot definition after a conflicting hidden paint', () => {
      const laterTeal = '0.73 0.33 0.29 0.14 (Tidal Ink) 0.4375 x';
      const bytes = savedNative(
        [[...blackFill, teal, ...savedPath(first, ['f']), '1 Xw', otherTeal, ...savedPath(second, ['f']), '0 Xw', laterTeal, ...savedPath(third, ['f'])]],
        date,
      );
      const read = () => readNative(bytes, date);
      expect(read).toThrow(ParseError);
      expect(read).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, laterTeal) }));
    });

    const twoRgbSpots = (green: string): Uint8Array =>
      savedNative([[...blackFill, rgbSpot, ...savedPath(first, ['f']), rgbSpot.replace('0.68', green), ...savedPath(second, ['f'])]], date);

    it('reads and writes two spot definitions that round to the same components', () => {
      const result = readNative(twoRgbSpots('0.680000000049'), date);
      expect(result.skipped).toStrictEqual([]);
      const roundTrip = readNative(writeNative(result.document).bytes, date);
      expect(roundTrip.document).toStrictEqual(readNative(twoRgbSpots('0.68'), date).document);
      expect(roundTrip.skipped).toStrictEqual([]);
      const conflicting = twoRgbSpots('0.680000000051');
      const read = () => readNative(conflicting, date);
      expect(read).toThrow(ParseError);
      expect(read).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(conflicting, '0.680000000051') }));
    });

    it('reads a compound path whose RGB spot fill is written with two decimal spellings', () => {
      const body = [...blackFill, '0 Ae', '*u', rgbSpot, ...savedPath(first, ['f']), rgbSpot.replace('0.07', '0.070'), ...savedPath(second, ['f']), '*U'];
      expect(read(body)).toStrictEqual([[filled([first, second], copper)]]);
    });

    it('reads component and tint endpoints in both RGB spot paints', () => {
      const expected = {
        kind: 'spot',
        spot: { name: 'Glaze', alternate: { space: 'rgb', nativeCmyk: [0, 1, 0.23, 0.37], components: [1, 0, 0.76] } },
      } as const;
      const components = '0 1 0.23 0.37 1 0 0.76 (Glaze)';
      expect(read(fillAndStroke(`${components} 0 1 Xx`, `${components} 1 1 XX`))).toStrictEqual([
        [painted({ ...expected, tint: 1 }, { ...expected, tint: 0 })],
      ]);
    });

    it.each([
      { line: '0.07 0.19 0.31 0.43 (Copper Wash) 0.375 1 Xx', illustratorReason: 'native-spot-operands' },
      { line: 'XX', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 1 2 XX', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 nope 0.68 0.82 (Copper Wash) 0.375 1 XX', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 /Copper 0.375 1 Xx', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 true Xx', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) false 1 XX', illustratorReason: 'native-spot-operands' },
      { line: '-0.0000000001 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 1 Xx', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 1.0000000001 0.56 0.68 0.82 (Copper Wash) 0.375 1 XX', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 -1e-400 0.82 (Copper Wash) 0.375 1 Xx', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 1.00000000000000001 (Copper Wash) 0.375 1 XX', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) -0.0000000001 1 Xx', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 1.0000000001 1 XX', illustratorReason: 'native-spot-range' },
    ])('refuses malformed RGB spot operands in $line', ({ line, illustratorReason }) => {
      const bytes = savedNative([[...blackFill, line]], date);
      const run = () => readNative(bytes, date);
      expect(run).toThrow(ParseError);
      expect(run).toThrow(expect.objectContaining({ illustratorReason, offset: startOf(bytes, line) }));
    });

    it('refuses compound path members painted differently when one paint is a spot colour whose alternate is RGB', () => {
      const body = [...blackFill, '0 Ae', '*u', ...savedPath(first, ['f']), rgbSpot, ...savedPath(second, ['f']), '*U'];
      const bytes = savedNative([body], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(/drawn differently/u));
    });

    it('refuses an unset stroke width of a path stroked with a spot colour whose alternate is RGB', () => {
      const bytes = savedNative([[...blackFill, '0 R', rgbSpot.replace(' Xx', ' XX'), ...savedPath(first, ['s'])]], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(/strokeWidth state is not set/u));
    });

    it('reads a stroked path while the fill is a spot colour whose alternate is RGB', () => {
      const { items, skipped } = readBody(['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, rgbSpot, ...savedPath(first, ['s'])]);
      expect(items).toStrictEqual([
        {
          kind: 'path',
          locked: false,
          geometry: { subpaths: [subpathOf(first)], fillRule: 'nonzero' },
          stroke: { paint: black, width: 1, overprint: false, ...solidStyle },
        },
      ]);
      expect(skipped).toStrictEqual([]);
    });

    it.each([
      { case: 'a named process colour with a tint', line: '0.1 0.2 0.3 0.4 (placeholder) 0.5 0 Xk' },
      { case: 'a named process colour with a flag', line: '0.1 0.2 0.3 0.4 (placeholder) 0 1 XK' },
      { case: 'a spot colour with RGB components and flag 0', line: '0.1 0.2 0.3 0.4 1 0 0.5 (placeholder) 0 0 Xx' },
      { case: 'an RGB paint', line: '1 0 0.5 Xa' },
      { case: 'two named process colours on one line', line: '0 0 0 1 (placeholder) 0 0 Xk 0 1 0 0 (other) 0 0 Xk' },
      { case: 'two spot colours on one line', line: '0 0 0 1 (placeholder) 0 x 0 1 0 0 (other) 0 x' },
      { case: 'a named process colour with a tint below the smallest double', line: '0 0 0 1 (placeholder) 1e-400 0 Xk' },
      { case: 'a spot colour with RGB components and a flag just above 1', line: '0.1 0.2 0.3 0.4 1 0 0.5 (placeholder) 0 1.00000000000000001 Xx' },
    ])('refuses $case at its line, without a reason', ({ line }) => {
      const bytes = savedNative([[...blackFill, ...savedPath(fourth, ['f']), line, ...savedPath(first, ['f'])]], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, line))));
    });

    // 0 and 1 are read by the tests above; a level just outside either end is no gray level.
    // A level that binary floating point would round onto 0 or 1 is still outside.
    it.each(['1.0000000001 g', '-0.0000000001 G', '1e300 g', '1.00000000000000001 g', '-1e-400 G'])(
      'refuses the gray level outside 0 to 1 in %s as malformed',
      line => {
        const bytes = savedNative([[...blackFill, line]], date);
        const error = thrown(() => readNative(bytes, date));
        expect(error).toBeInstanceOf(ParseError);
        expect(error).toMatchObject({ offset: startOf(bytes, line) });
      },
    );

    // The exact complements are 5e-11 and 1.5e-10, ties that round to even at ten digits as the writer rounds, where the binary complements round up.
    it('rounds the black of a gray level from its decimal digits', () => {
      expect(read(fillAndStroke('0.99999999995 g', '0.99999999985 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0] }, { kind: 'process', cmyk: [0, 0, 0, 0.0000000002] })],
      ]);
    });

    it('reads a spot colour whose name holds parentheses, escaped and balanced', () => {
      const name = String.raw`(Spot \( (inner) x)`;
      expect(read(fillAndStroke(`0.1 0.2 0.3 0.4 ${name} 0 x`, '0 G'))).toStrictEqual([
        [
          painted(
            { kind: 'spot', spot: { name: 'Spot ( (inner) x', alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } }, tint: 1 },
            { kind: 'process', cmyk: [0, 0, 0, 1] },
          ),
        ],
      ]);
    });

    it('keeps raw and octal bytes that do not decode as UTF-8 in a literal spot name', () => {
      const paint = '0.1 0.2 0.3 0.4 (placeholder) 0 x';
      const fixture = savedNative([fillAndStroke(paint, '0 G')], date);
      const replacement = Uint8Array.of(0x28, 0xff, ...encoder.encode(String.raw`\200`), 0x41, 0x29);
      const bytes = edited(fixture, '(placeholder)', replacement);
      expect(readNative(bytes, date).document.layers[0]?.items).toStrictEqual([
        painted(
          {
            kind: 'spot',
            spot: { name: '��A', nameBytes: Uint8Array.of(0xff, 0x80, 0x41), alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } },
            tint: 1,
          },
          { kind: 'process', cmyk: [0, 0, 0, 1] },
        ),
      ]);
    });

    it('keeps a raw spot name even when its literal has no escapes', () => {
      const paint = '0.1 0.2 0.3 0.4 (placeholder) 0 x';
      const fixture = savedNative([fillAndStroke(paint, '0 G')], date);
      const bytes = edited(fixture, '(placeholder)', Uint8Array.of(0x28, 0x80, 0x29));
      expect(readNative(bytes, date).document.layers[0]?.items).toStrictEqual([
        painted(
          { kind: 'spot', spot: { name: '�', nameBytes: Uint8Array.of(0x80), alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } }, tint: 1 },
          { kind: 'process', cmyk: [0, 0, 0, 1] },
        ),
      ]);
    });

    it('refuses two spot names that decode alike from different native bytes, and reads one name from equal bytes', () => {
      const fill = String.raw`0.1 0.2 0.3 0.4 (\200) 0 x`;
      const spot = { name: '�', nameBytes: Uint8Array.of(0x80), alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } } as const;
      expect(read(fillAndStroke(fill, String.raw`0.1 0.2 0.3 0.4 (\200) 0.5 X`))).toStrictEqual([
        [painted({ kind: 'spot', spot, tint: 1 }, { kind: 'spot', spot, tint: 0.5 })],
      ]);
      const stroke = String.raw`0.1 0.2 0.3 0.4 (\377) 0.5 X`;
      const bytes = savedNative([fillAndStroke(fill, stroke)], date);
      const refused = () => readNative(bytes, date);
      expect(refused).toThrow(ParseError);
      expect(refused).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, stroke) }));
    });

    it.each(['0x1 g', '0.2.5 g', '0.1 0.2 0.3 0.4 (placeholder) 0 O Xk'])('refuses %s as malformed', line => {
      const bytes = savedNative([[...blackFill, line]], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ offset: startOf(bytes, line) });
    });
  });
});
