import type { GradientStop, IllustratorDocument, Item, SpotColor } from '../model/illustratorDocument.ts';

import { pdfDate } from '@pdfwright/core';
import { describe, expect, it, vi } from 'vitest';

import { withPageColorantBytes } from './pageColorantNames.ts';

const navyShiftJis = Uint8Array.of(0x82, 0x6d, 0x82, 0x81, 0x82, 0x96, 0x82, 0x99);
const rubyShiftJis = Uint8Array.of(0x82, 0x71, 0x82, 0x95, 0x82, 0x82, 0x82, 0x99);
const encode = (name: string): Uint8Array => new TextEncoder().encode(name);
const spot = (name: string, nameBytes?: Uint8Array): SpotColor => ({
  name,
  ...(nameBytes === undefined ? null : { nameBytes }),
  alternate: { space: 'cmyk', components: [0, 1, 0, 0] },
});
const geometry = { subpaths: [{ start: [0, 0], segments: [{ kind: 'line', to: [1, 1] }] }] } as const;
const stroked = (value: SpotColor): Item<Uint8Array> => ({ kind: 'path', geometry, stroke: { width: 1, paint: { kind: 'spot', spot: value } } });
const raster = (value: SpotColor): Item<Uint8Array> => ({
  kind: 'raster',
  width: 1,
  height: 1,
  bounds: { x: 0, y: 0, width: 1, height: 1 },
  color: { space: 'spot', spot: value, samples: Uint8Array.of(255) },
  alpha: Uint8Array.of(255),
});
const filled = (value: SpotColor): Item<Uint8Array> => ({ kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: value } } });
const lastModified = pdfDate({ year: 2026, month: 12, day: 18, hour: 9, minute: 30, second: 0, offset: 'Z' });
const document = (...spots: ReadonlyArray<SpotColor>): IllustratorDocument<Uint8Array> => ({
  artboards: [{ width: 10, height: 10 }],
  lastModified,
  layers: [{ name: 'Art', items: spots.map(filled) }],
});

const nested = (navy: SpotColor, ruby: SpotColor): IllustratorDocument<Uint8Array> => ({
  artboards: [{ width: 10, height: 10 }],
  lastModified,
  layers: [{ name: 'Art', items: [{ kind: 'group', items: [stroked(navy), raster(ruby)] }] }],
});

/** The page colorants, with the number of times the pairing read them. */
const page = (...names: ReadonlyArray<Uint8Array>) => {
  const reads = { count: 0 };
  return {
    reads,
    names: (): ReadonlyArray<Uint8Array> => {
      reads.count++;
      return names;
    },
  };
};

describe('withPageColorantBytes', () => {
  it('pairs native names with their Shift_JIS page colorants', () => {
    const colorants = page(rubyShiftJis, navyShiftJis);
    expect(withPageColorantBytes(document(spot('Ｎａｖｙ'), spot('Ｒｕｂｙ')), colorants.names)).toStrictEqual(
      document(spot('Ｎａｖｙ', navyShiftJis), spot('Ｒｕｂｙ', rubyShiftJis)),
    );
  });

  it('pairs a native name with the page colorant whose invalid UTF-8 and controls decode to it', () => {
    const bytes = Uint8Array.of(0x80, 0x09, 0x41);
    expect(withPageColorantBytes(document(spot('��A')), page(bytes).names)).toStrictEqual(document(spot('��A', bytes)));
  });

  it('pairs a spot in a stroke, a spot raster and a nested group', () => {
    expect(withPageColorantBytes(nested(spot('Ｎａｖｙ'), spot('Ｒｕｂｙ')), page(navyShiftJis, rubyShiftJis).names)).toStrictEqual(
      nested(spot('Ｎａｖｙ', navyShiftJis), spot('Ｒｕｂｙ', rubyShiftJis)),
    );
  });

  it('keeps no bytes when the page holds the name in UTF-8, even beside a colorant that spells it in Shift_JIS', () => {
    const input = document(spot('Ｎａｖｙ'));
    expect(withPageColorantBytes(input, page(navyShiftJis, encode('Ｎａｖｙ')).names)).toStrictEqual(input);
  });

  it('keeps no bytes when several page colorants spell the name, or none does', () => {
    const input = document(spot('�'));
    expect(withPageColorantBytes(input, page(Uint8Array.of(0x80), Uint8Array.of(0xff)).names)).toStrictEqual(input);
    expect(withPageColorantBytes(input, page(rubyShiftJis).names)).toStrictEqual(input);
    expect(withPageColorantBytes(input, page(Uint8Array.of(0xff)).names)).toStrictEqual(document(spot('�', Uint8Array.of(0xff))));
  });

  it('leaves out a page colorant another spot already names', () => {
    const input = document(spot('Ｎａｖｙ'), spot('Navy', navyShiftJis));
    expect(withPageColorantBytes(input, page(navyShiftJis).names)).toStrictEqual(input);
  });

  it('pairs neither of two names that claim one page colorant', () => {
    // 82 61 is Ｂ in Shift_JIS and decodes as UTF-8 to U+FFFD followed by a.
    const input = document(spot('Ｂ'), spot('�a'));
    expect(withPageColorantBytes(input, page(Uint8Array.of(0x82, 0x61)).names)).toStrictEqual(input);
    expect(withPageColorantBytes(document(spot('Ｂ')), page(Uint8Array.of(0x82, 0x61)).names)).toStrictEqual(document(spot('Ｂ', Uint8Array.of(0x82, 0x61))));
  });

  it('pairs a name with a valid Shift_JIS colorant after a colorant that is not Shift_JIS', () => {
    expect(withPageColorantBytes(document(spot('Ｎａｖｙ')), page(Uint8Array.of(0xff), navyShiftJis).names)).toStrictEqual(
      document(spot('Ｎａｖｙ', navyShiftJis)),
    );
  });

  it('keeps no bytes when the page lists the colorant that spells the name twice', () => {
    const input = document(spot('Ｎａｖｙ'));
    expect(withPageColorantBytes(input, page(navyShiftJis, navyShiftJis).names)).toStrictEqual(input);
  });

  it('constructs one Shift_JIS decoder for all the spots and colorants it pairs', () => {
    const NativeTextDecoder = TextDecoder;
    const shiftJis = { constructed: 0 };
    vi.stubGlobal(
      'TextDecoder',
      class extends NativeTextDecoder {
        constructor(label?: string, options?: TextDecoderOptions) {
          if (label === 'shift_jis') {
            shiftJis.constructed++;
          }
          super(label, options);
        }
      },
    );
    // 82 60 to 82 63 are Ａ to Ｄ in Shift_JIS.
    const names = ['Ａ', 'Ｂ', 'Ｃ', 'Ｄ'];
    const colorants = names.map((_, index) => Uint8Array.of(0x82, 0x60 + index));
    expect(withPageColorantBytes(document(...names.map(name => spot(name))), page(...colorants).names)).toStrictEqual(
      document(...names.map((name, index) => spot(name, colorants[index]))),
    );
    expect(shiftJis.constructed).toBe(1);
  });

  it('decodes each page colorant once as Shift_JIS however many spots look for one', () => {
    const NativeTextDecoder = TextDecoder;
    const shiftJis = { decoded: 0 };
    vi.stubGlobal(
      'TextDecoder',
      class extends NativeTextDecoder {
        override decode(...args: Parameters<TextDecoder['decode']>): string {
          if (this.encoding === 'shift_jis') {
            shiftJis.decoded++;
          }
          return super.decode(...args);
        }
      },
    );
    // Three spots and four colorants, 82 60 to 82 63 being Ａ to Ｄ in Shift_JIS: Ｄ pairs with no spot.
    const colorants = [0x60, 0x61, 0x62, 0x63].map(low => Uint8Array.of(0x82, low));
    const input = document(spot('Ａ'), spot('Ｂ'), spot('Ｃ'));
    expect(withPageColorantBytes(input, page(...colorants).names)).toStrictEqual(
      document(spot('Ａ', colorants[0]), spot('Ｂ', colorants[1]), spot('Ｃ', colorants[2])),
    );
    expect(shiftJis.decoded).toBe(4);
  });

  it('tries once for a Shift_JIS decoder in a runtime without one and still pairs lossy UTF-8 names', () => {
    const NativeTextDecoder = TextDecoder;
    const shiftJis = { attempts: 0 };
    // A Node built without full ICU throws RangeError when the decoder is constructed.
    vi.stubGlobal(
      'TextDecoder',
      class extends NativeTextDecoder {
        constructor(label?: string, options?: TextDecoderOptions) {
          if (label === 'shift_jis') {
            shiftJis.attempts++;
            throw new RangeError('The "shift_jis" encoding is not supported');
          }
          super(label, options);
        }
      },
    );
    const lossy = [Uint8Array.of(0x80, 0x41), Uint8Array.of(0x80, 0x42), Uint8Array.of(0x80, 0x43)];
    const input = document(spot('Ｎａｖｙ'), spot('�A'), spot('�B'), spot('�C'));
    expect(withPageColorantBytes(input, page(navyShiftJis, ...lossy).names)).toStrictEqual(
      document(spot('Ｎａｖｙ'), spot('�A', lossy[0]), spot('�B', lossy[1]), spot('�C', lossy[2])),
    );
    expect(shiftJis.attempts).toBe(1);
  });

  // The first stop is reached through a getter that counts the read, so stops walked again for each path would be read more than twice.
  it('walks the stops that paths of several layers share once to find their spots and once to name them', () => {
    const navyStop = { offset: 0, midpoint: 0.5, color: { kind: 'spot', spot: spot('Ｎａｖｙ') } } as const;
    const last = { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
    let reads = 0;
    const stops: Array<GradientStop> = [navyStop, last];
    Object.defineProperty(stops, 0, {
      enumerable: true,
      get: () => {
        reads++;
        return navyStop;
      },
    });
    const shaded: Item<Uint8Array> = {
      kind: 'path',
      geometry,
      fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'linear', start: [0, 0], end: [1, 0] }, stops } } },
    };
    const input = { ...document(), layers: [shaded, shaded].map(item => ({ name: 'Art', items: [item, { kind: 'group' as const, items: [item] }] })) };
    const named = withPageColorantBytes(input, page(navyShiftJis).names);
    expect(reads).toBe(2);
    const read = named.layers.flatMap(({ items }) =>
      items.flatMap(item => (item.kind === 'group' ? item.items : [item])).map(item => (item.kind === 'path' ? item.fill?.paint : undefined)),
    );
    expect(read.map(paint => (paint?.kind === 'gradient' ? paint.gradient.stops : undefined))).toStrictEqual(
      Array.from({ length: 4 }, () => [{ ...navyStop, color: { kind: 'spot', spot: spot('Ｎａｖｙ', navyShiftJis) } }, last]),
    );
  });

  it('reads the page only for a spot without bytes whose name is not printable ASCII', () => {
    const ascii = page(encode('Cut'));
    expect(withPageColorantBytes(document(spot('Cut'), spot('Ｎａｖｙ', navyShiftJis)), ascii.names)).toStrictEqual(
      document(spot('Cut'), spot('Ｎａｖｙ', navyShiftJis)),
    );
    expect(ascii.reads.count).toBe(0);
    const tilde = page(encode('~'));
    withPageColorantBytes(document(spot('~')), tilde.names);
    expect(tilde.reads.count).toBe(0);
    const outside = page(encode('\u0080'));
    withPageColorantBytes(document(spot('\u0080')), outside.names);
    expect(outside.reads.count).toBe(1);
  });
});
