import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { signatureProtection as signatureProtectionRaw } from './signatures.ts';

const signatureProtection = inOperationOf(signatureProtectionRaw);

const protection = (catalog: string, objects: ReadonlyArray<TestObject> = []): string | undefined => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [{ number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` }, { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' }, ...objects],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  const internals = internalsOf(document);
  return internals === undefined ? 'no internals' : signatureProtection(internals);
};

const hierarchyProtection = (parent: string, child: string): string | undefined =>
  protection('/AcroForm<</Fields[3 0 R]>>', [
    { number: 3, body: `<<${parent}/Kids[4 0 R]>>` },
    { number: 4, body: `<</Parent 3 0 R${child}>>` },
    { number: 5, body: '<</Type/Sig/ByteRange[0 10 20 10]/Contents<00>>>' },
  ]);

describe('signature protection', () => {
  it('finds the SignaturesExist and AppendOnly flags of the interactive form and a permissions dictionary', () => {
    expect([
      protection(''),
      protection('/AcroForm<</Fields[]/SigFlags 1>>'),
      protection('/AcroForm<</Fields[]/SigFlags 3>>'),
      protection('/AcroForm 3 0 R', [
        { number: 3, body: '<</Fields[]/SigFlags 4 0 R>>' },
        { number: 4, body: '2' },
      ]),
      protection('/Perms<</DocMDP 3 0 R>>', [{ number: 3, body: '<<>>' }]),
      protection('/AcroForm<</SigFlags 2.0>>'),
    ]).toStrictEqual([undefined, 'signatures-exist', 'append-only', 'append-only', 'permissions', 'append-only']);
  });

  it('treats flags it cannot read as an integer as protection', () => {
    expect([
      protection('/AcroForm<</SigFlags 2.5>>'),
      protection('/AcroForm<</SigFlags(2)>>'),
      protection('/AcroForm<</SigFlags 3 0 R>>', [{ number: 3, body: '<</Not(an integer)>>' }]),
      protection('/AcroForm<</SigFlags 0.0>>'),
      protection('/AcroForm<</SigFlags null>>'),
    ]).toStrictEqual(['unreadable-flags', 'unreadable-flags', 'unreadable-flags', undefined, undefined]);
  });

  // ISO 32000-1:2008, Table 219 numbers bits from 1 for the low-order bit; no other bit is defined.
  it.each([
    ['only an undefined bit', '/AcroForm<</SigFlags 4>>', undefined],
    ['an undefined bit beside SignaturesExist', '/AcroForm<</SigFlags 5>>', 'signatures-exist'],
    ['an undefined bit beside AppendOnly', '/AcroForm<</SigFlags 6>>', 'append-only'],
    ['bits 1, 2 and 32, above the integer range', '/AcroForm<</SigFlags 2147483651>>', 'append-only'],
    ['bits 1 and 32, above the integer range', '/AcroForm<</SigFlags 2147483649>>', 'signatures-exist'],
  ])('reads SigFlags with %s', (_name, catalog, expected) => {
    expect(protection(catalog)).toBe(expected);
  });

  // ISO 32000-1:2008, 12.7.2: SigFlags "is an unsigned 32-bit integer", so a value outside 0 to 4294967295 is not a flag word, whatever bits its two's complement or binary form would set.
  it.each([
    ['-1, every bit of a two’s complement word', '/AcroForm<</SigFlags -1>>', 'unreadable-flags'],
    ['-2, AppendOnly set in two’s complement', '/AcroForm<</SigFlags -2>>', 'unreadable-flags'],
    ['-3, SignaturesExist set in two’s complement', '/AcroForm<</SigFlags -3>>', 'unreadable-flags'],
    ['-4, neither flag set in two’s complement', '/AcroForm<</SigFlags -4>>', 'unreadable-flags'],
    ['an integral negative real', '/AcroForm<</SigFlags -2.0>>', 'unreadable-flags'],
    ['4294967295, every bit of the word', '/AcroForm<</SigFlags 4294967295>>', 'append-only'],
    ['4294967296, one past the word', '/AcroForm<</SigFlags 4294967296>>', 'unreadable-flags'],
    ['4294967297, past the word with bit 1 set', '/AcroForm<</SigFlags 4294967297>>', 'unreadable-flags'],
    ['an integral real past the safe integers', '/AcroForm<</SigFlags 100000000000000000000.0>>', 'unreadable-flags'],
  ])('reads SigFlags %s', (_name, catalog, expected) => {
    expect(protection(catalog)).toBe(expected);
  });

  it('finds a populated signature field without SigFlags', () => {
    const field = { number: 3, body: '<</FT/Sig/V<</Type/Sig/ByteRange[0 10 20 10]/Contents<00>>>>>' };
    expect(protection('/AcroForm<</Fields[3 0 R]>>', [field])).toBe('signatures-exist');
  });

  // ISO 32000-1:2008, 12.7.3.1, Table 220: FT and V are inheritable.
  it('finds signatures when the field type and value come from different levels', () => {
    expect([hierarchyProtection('/V 5 0 R', '/FT/Sig'), hierarchyProtection('/FT/Sig', '/V 5 0 R'), hierarchyProtection('/FT/Tx/V(text)', '')]).toStrictEqual([
      'signatures-exist',
      'signatures-exist',
      undefined,
    ]);
  });

  // ISO 32000-1:2008, 12.7.3.1, Table 220: FT is inheritable.
  it.each([
    ['an unsigned signature field', [{ number: 3, body: '<</FT/Sig>>' }], undefined],
    ['a signature field whose value is null', [{ number: 3, body: '<</FT/Sig/V null>>' }], undefined],
    // ISO 32000-1:2008, 7.3.10: a reference to an object that does not exist is the null object.
    ['a signature field whose value refers to a missing object', [{ number: 3, body: '<</FT/Sig/V 5 0 R>>' }], undefined],
    ['a text field with a value', [{ number: 3, body: '<</FT/Tx/V(signed)>>' }], undefined],
    [
      'a kid that overrides an inherited FT Sig',
      [
        { number: 3, body: '<</FT/Sig/Kids[4 0 R]>>' },
        { number: 4, body: '<</FT/Tx/V(text)>>' },
      ],
      undefined,
    ],
    ['a field that lists itself as a kid', [{ number: 3, body: '<</FT/Sig/Kids[3 0 R]>>' }], undefined],
    ['a field whose bytes do not parse', [{ number: 3, body: '<</FT/Sig/V' }], 'signatures-exist'],
  ])('reads the fields of %s', (_name, objects, expected) => {
    expect(protection('/AcroForm<</Fields[3 0 R]>>', objects)).toBe(expected);
  });

  it('does not take a permissions entry that does not parse as protection', () => {
    expect(protection('/Perms 3 0 R', [{ number: 3, body: '<</DocMDP' }])).toBeUndefined();
  });
});
