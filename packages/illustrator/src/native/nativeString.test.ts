import { ValidationError } from '@pdfwright/core';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { parseNativeLiteral } from '../read/nativeTokenizer.ts';

import { escapeNativeBytes, escapeNativeString, escapeXmlIdentifier, layerXmlIdentifiers } from './nativeString.ts';

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const hasControl = (value: string): boolean => {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
};

describe('native strings', () => {
  it('escapes control and binary bytes while preserving printable ASCII', () => {
    // PostScript Language Reference, 3.2.2: octal escapes encode one byte, and literal delimiters need a backslash.
    const bytes = Uint8Array.of(31, 32, 126, 127, 128, 40, 41, 92, 255);
    expect(escapeNativeBytes(bytes)).toStrictEqual(new TextEncoder().encode(String.raw`(\037 ~\177\200\(\)\\\377)`));
  });

  it('preserves valid UTF-8 bytes while escaping literal delimiters', () => {
    const encoder = new TextEncoder();
    expect(escapeNativeBytes(encoder.encode('é (Ω)\\'))).toStrictEqual(encoder.encode(String.raw`(é \(Ω\)\\)`));
  });

  it('escapes PostScript punctuation while keeping UTF-8 name bytes', () => {
    expect(decode(escapeNativeString(String.raw`Die (outer) \ ＣＵＴ`))).toBe(String.raw`(Die \(outer\) \\ ＣＵＴ)`);
    expect(decode(escapeNativeString(''))).toBe('()');
  });

  it('rejects control characters and non-ASCII values in ASCII-only fields', () => {
    expect(() => escapeNativeString('line\nfeed')).toThrow(ValidationError);
    expect(() => escapeNativeString('日本語', 'ascii')).toThrow(ValidationError);
    expect(decode(escapeNativeString('Title (one)', 'ascii'))).toBe(String.raw`(Title \(one\))`);
  });

  it.each([
    ['the last C0 control', '\u001F', 'utf8'],
    ['DEL', '\u007F', 'utf8'],
    ['a lone high surrogate', '\uD800', 'utf8'],
    ['a lone low surrogate between letters', 'a\uDFFFb', 'utf8'],
    ['the first non-ASCII character in an ASCII field', '\u0080', 'ascii'],
  ] as const)('rejects %s', (_name, value, encoding) => {
    expect(() => escapeNativeString(value, encoding)).toThrow(ValidationError);
    expect(() => escapeNativeString(value, encoding)).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
  });

  it.each([
    ['a space, the first printable character', ' ', 'ascii', [40, 32, 41]],
    ['a tilde, the last printable ASCII character', '~', 'ascii', [40, 126, 41]],
    ['the first non-ASCII character as UTF-8', '\u0080', 'utf8', [40, 0xc2, 0x80, 41]],
    ['an astral character as four UTF-8 bytes', '😀', 'utf8', [40, 0xf0, 0x9f, 0x98, 0x80, 41]],
  ] as const)('writes %s', (_name, value, encoding, expected) => {
    expect(escapeNativeString(value, encoding)).toStrictEqual(new Uint8Array(expected));
  });

  it('escapes XML identifiers without losing Unicode names', () => {
    expect(escapeXmlIdentifier('Base 30%')).toBe('Base_30_x25_');
    expect(escapeXmlIdentifier('レイヤー 1')).toBe('レイヤー_1');
    expect(escapeXmlIdentifier('Die (outer)')).toBe('Die__x28_outer_x29_');
    expect(escapeXmlIdentifier('3 plates')).toBe('_x33__plates');
  });

  it.each([
    ['an underscore inside a name', 'A_B', 'A_x5f_B'],
    ['a leading underscore', '_a', '_x5f_a'],
    ['a full stop and a hyphen after a letter', 'a.b-c', 'a.b-c'],
    ['a leading full stop', '.a', '_x2e_a'],
    ['a leading hyphen', '-a', '_x2d_a'],
    ['a leading combining mark', '́a', '_x301_a'],
    ['a combining mark after a letter', 'é', 'é'],
    ['an astral character as one code point', '😀', '_x1f600_'],
    ['a digit after a leading space', ' 3', '_3'],
    ['an empty name', '', ''],
  ] as const)('escapes %s in an XML identifier', (_name, value, expected) => {
    expect(escapeXmlIdentifier(value)).toBe(expected);
  });

  it('numbers a later layer whose escaped name an earlier, non-adjacent layer uses', () => {
    expect(layerXmlIdentifiers(['A%', 'B', 'A x25 '])).toStrictEqual(['A_x25_', 'B', 'A_x25__1_']);
  });

  // Each of ten percent signs can be written as itself or as the text of its escape, so 1,024 names escape to the same XML name, and trying the numbers from 1 for each of them would make about a million lookups.
  it('numbers many layers whose escaped names agree in a number of lookups linear in the layer count', () => {
    const names = Array.from({ length: 1024 }, (_, index) => `A${Array.from({ length: 10 }, (_, bit) => ((index >> bit) & 1 ? ' x25 ' : '%')).join('')}`);
    const escaped = escapeXmlIdentifier(names[0] ?? '');
    using lookups = vi.spyOn(Set.prototype, 'has');
    const identifiers = layerXmlIdentifiers(names);
    const count = lookups.mock.calls.length;
    expect(identifiers).toStrictEqual([escaped, ...Array.from({ length: 1023 }, (_, index) => `${escaped}_${String(index + 1)}_`)]);
    expect(count).toBeLessThanOrEqual(3 * names.length);
  });

  it('keeps a space apart from an underscore and a percent sign apart from its escape text', () => {
    expect(escapeXmlIdentifier('A B')).not.toBe(escapeXmlIdentifier('A_B'));
    expect(escapeXmlIdentifier('A%')).not.toBe(escapeXmlIdentifier('A_x25_'));
  });
});

describe('properties', () => {
  const punctuated = fc.string({ unit: fc.constantFrom('(', ')', '\\', ' ', '_', '%', '.', '-', '3', 'a', 'é', '́', 'Ａ', '😀') });
  const printable = fc.oneof(
    punctuated,
    fc.string({ unit: 'binary' }).filter(value => value.isWellFormed() && !hasControl(value)),
  );

  it('reads back every printable string it escapes', () => {
    fc.assert(
      fc.property(printable, value => {
        expect(parseNativeLiteral(decode(escapeNativeString(value)), 0)).toBe(value);
      }),
    );
  });

  it('gives distinct names distinct XML names, keeping the first layer of each escaped name unchanged', () => {
    // Five characters spell an escape and its space-delimited lookalike, so collisions and suffix lookalikes are common.
    const names = fc.uniqueArray(fc.string({ unit: fc.constantFrom(' ', '_', '%', 'x', '2', '5', '1', 'A'), maxLength: 8 }), { maxLength: 8 });
    fc.assert(
      fc.property(names, values => {
        const identifiers = layerXmlIdentifiers(values);
        const escaped = values.map(value => escapeXmlIdentifier(value));
        expect(new Set(identifiers).size).toBe(values.length);
        // Each identifier is its escaped name, unchanged for the first layer with that escaped name and followed by _n_ for every later one.
        expect(identifiers.map((identifier, index) => identifier.slice(0, escaped[index]?.length))).toStrictEqual(escaped);
        const suffixes = identifiers.map((identifier, index) => identifier.slice(escaped[index]?.length));
        const expectedForm = escaped.map((value, index) => (escaped.indexOf(value) === index ? '' : 'numbered'));
        expect(suffixes.map(suffix => (/^_[1-9]\d*_$/u.test(suffix) ? 'numbered' : suffix))).toStrictEqual(expectedForm);
        for (const identifier of identifiers.filter(value => value !== '')) {
          expect(identifier).toMatch(/^[\p{L}_][\p{L}\p{M}\p{N}_.-]*$/u);
        }
      }),
    );
  });

  it('writes only XML name characters, starting with a letter or underscore', () => {
    fc.assert(
      fc.property(printable, value => {
        expect(escapeXmlIdentifier(value)).toMatch(/^(?:[\p{L}_][\p{L}\p{M}\p{N}_.-]*)?$/u);
      }),
    );
  });
});
