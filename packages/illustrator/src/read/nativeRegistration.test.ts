import type { IllustratorDocument, Paint } from '../model/illustratorDocument.ts';

import { ParseError, UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { savedNative, savedPath } from '../testing/nativeBuilder.ts';
import { atOffset, edited, lineStart, offsetOf, thrown } from '../testing/nativeEdits.ts';
import { date, geometry, nativeBytes } from '../testing/nativeFixtures.ts';
import { blackFill, defaultStyle, fillAndStroke, filled, first, painted, read, second, third } from '../testing/savedArtwork.ts';

import { readNative } from './readNative.ts';

// Registration paint lines, whose operand counts down from full ink.
const registrationFill = (operand: string, name = '[Registration]'): string => `1 1 1 1 (${name}) ${operand} Xs`;
const registrationStroke = (operand: string, name = '[Registration]'): string => `1 1 1 1 (${name}) ${operand} XS`;
const registration = (tint: number): Paint => ({ kind: 'registration', tint });

describe('registration', () => {
  const passer = '0 0 0.2 0 ([Passer]) 0 x';

  // The native operand counts down from full ink: 1 is tint 0 and 0.7 is tint 0.3, which a reader taking the operand as the tint would read as 0.7.
  it.each([
    { operand: '1', label: '0', tint: 0 },
    { operand: '0.7', label: '0.3', tint: 1 - 0.7 },
    { operand: '0', label: '1', tint: 1 },
  ])('reads a registration fill and stroke at native tint $operand as tint $label', ({ operand, tint }) => {
    expect(read(fillAndStroke(registrationFill(operand), registrationStroke(operand)))).toStrictEqual([[painted(registration(tint), registration(tint))]]);
  });

  it('reads a registration name outside ASCII into the document, and none for the default name', () => {
    const named = readNative(
      savedNative([fillAndStroke(registrationFill('0', '[レジストレーション]'), registrationStroke('1', '[レジストレーション]'))], date),
      date,
    );
    expect(named.document.registrationName).toBe('[レジストレーション]');
    const standard = readNative(savedNative([fillAndStroke(registrationFill('0'), registrationStroke('1'))], date), date);
    expect('registrationName' in standard.document).toBe(false);
  });

  it('gives no registration name when only a hidden object paints registration', () => {
    const bytes = savedNative(
      [[...blackFill, '1 Xw', registrationFill('0', '[Passer]'), ...savedPath(first, ['f']), '0 Xw', '0 0 0 1 k', ...savedPath(second, ['f'])]],
      date,
    );
    const result = readNative(bytes, date);
    expect('registrationName' in result.document).toBe(false);
    expect(result.skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, '1 10 m') }]);
  });

  it('refuses registration components other than 1 1 1 1 as unsupported at their line', () => {
    const line = '1 1 1 0.5 ([Registration]) 0 Xs';
    const bytes = savedNative([[...blackFill, line, ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(lineStart(bytes, line))));
  });

  it.each([
    { case: 'an empty name', line: '1 1 1 1 () 0 Xs' },
    { case: 'a name that is not UTF-8', line: String.raw`1 1 1 1 (\377) 0 Xs` },
    { case: 'a name with a bell (U+0007)', line: String.raw`1 1 1 1 (Reg\007) 0 Xs` },
  ])('refuses a registration paint of $case, which the model cannot hold, as unsupported at its line', ({ line }) => {
    const bytes = savedNative([[...blackFill, line, ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(lineStart(bytes, line))));
  });

  it.each(['1.0000000001', '-0.0000000001'])('refuses the native tint operand %s at its line', operand => {
    const bytes = savedNative([[...blackFill, registrationFill(operand), ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-range', offset: lineStart(bytes, registrationFill(operand)) });
  });

  it('reads the native tint operand 1.0 as tint 0', () => {
    expect(read([...blackFill, registrationFill('1.0'), ...savedPath(first, ['f'])])).toStrictEqual([[filled([first], registration(0))]]);
  });

  it('refuses a second registration name at its line, even on a hidden object', () => {
    const second = registrationStroke('0', '[Passer]');
    const bytes = savedNative(
      [
        [...blackFill, registrationFill('0'), ...savedPath(first, ['f'])],
        ['1 Xw', '0 R', defaultStyle, second, ...savedPath(third, ['s']), '0 Xw'],
      ],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, second) });
  });

  it.each([
    { order: 'before', body: [...blackFill, passer, ...savedPath(first, ['f']), registrationFill('0', '[Passer]'), ...savedPath(second, ['f'])] },
    { order: 'after', body: [...blackFill, registrationFill('0', '[Passer]'), ...savedPath(second, ['f']), passer, ...savedPath(first, ['f'])] },
  ])('refuses a kept spot with the registration name painted $order it, at the spot', ({ body }) => {
    const bytes = savedNative([body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, passer) });
  });

  it('refuses the first of two kept spots with the registration name, at its line', () => {
    const bytes = savedNative(
      [[...blackFill, passer, ...savedPath(first, ['f']), registrationFill('0', '[Passer]'), ...savedPath(second, ['f']), passer, ...savedPath(third, ['f'])]],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, passer) });
  });

  // The spot's bell (U+0007) decodes to U+FFFD, so its name is the registration name though its bytes differ.
  it('refuses a kept spot whose bytes decode to the registration name, at the spot', () => {
    const bell = String.raw`0 0 0.2 0 (Reg\007) 0 x`;
    const bytes = savedNative(
      [[...blackFill, bell, ...savedPath(first, ['f']), registrationFill('0', String.raw`Reg\357\277\275`), ...savedPath(second, ['f'])]],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, bell) });
  });

  it('reads a spot with the registration name when only a hidden object paints registration', () => {
    const bytes = savedNative(
      [[...blackFill, passer, ...savedPath(first, ['f']), '1 Xw', registrationFill('0', '[Passer]'), ...savedPath(second, ['f']), '0 Xw']],
      date,
    );
    expect(readNative(bytes, date).document.layers[0]?.items).toStrictEqual([
      filled([first], { kind: 'spot', spot: { name: '[Passer]', alternate: { space: 'cmyk', components: [0, 0, 0.2, 0] } }, tint: 1 }),
    ]);
  });

  it('refuses a kept raster swatch with the registration name, at its raster declaration', () => {
    const model: IllustratorDocument = {
      artboards: [{ width: 100, height: 70 }],
      registrationName: 'Passy',
      layers: [
        {
          name: 'Marks',
          items: [
            { kind: 'path', geometry, fill: { paint: { kind: 'registration' } } },
            {
              kind: 'raster',
              width: 1,
              height: 1,
              bounds: { x: 5, y: 6, width: 7, height: 8 },
              color: { space: 'process', swatch: { name: 'Passer', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(9) },
              alpha: Uint8Array.of(255),
            },
          ],
        },
      ],
      lastModified: date,
    };
    let bytes = writeNative(model).bytes;
    expect(readNative(bytes, date).document.registrationName).toBe('Passy');
    while (offsetOf(bytes, '(Passy)') !== -1) {
      bytes = edited(bytes, '(Passy)', '(Passer)');
    }
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, '(Passer) /Process] XC') });
  });

  it('refuses a spot raster after a registration fill as unsupported', () => {
    const bytes = edited(nativeBytes, '0 O\r0.2 0 0 0 (White) 0 x\r', `0 O\r${registrationFill('0')}\r`);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(/unsupported native spot raster/u));
  });
});
