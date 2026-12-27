import type { PdfDifference } from '../compare/pdfDifference.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';

import { describe, expect, it } from 'vitest';

import { compareDocuments } from '../compare/compareDocuments.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { rect } from '../document/rect.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { pt } from '../length/length.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { parseObject } from '../parse/parseObject.ts';
import { placePage } from '../place/placePage.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';
import { unhashedKeys } from '../testing/unhashedKeys.ts';

import { LongNameKeys } from './longNameKeys.ts';
import { latin1 } from './objectValues.ts';
import { entryNamed, parsedDictionaryEntries, storesNull } from './pdfDictionaryEntries.ts';
import { pdfInteger, pdfReference } from './pdfObject.ts';

// The most characters of a string V8 hashes; it hashes a longer one by its length alone.
const HASHED = 16_383;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

// Names on both sides of the bound and of the ends of the parts of 16,000 characters, one length differing only in the last character or only in the first, and one name the start of another.
const names = [
  'A'.repeat(HASHED),
  'A'.repeat(HASHED + 1),
  `${'A'.repeat(HASHED)}B`,
  `B${'A'.repeat(HASHED)}`,
  'A'.repeat(32_000),
  'A'.repeat(32_001),
  'A'.repeat(48_000),
  `${'A'.repeat(47_999)}B`,
];

const parsed = (text: string, table: { readonly maxNames?: number } = {}) => {
  const warnings: Array<LoadWarning> = [];
  const context = { ...table, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, maxObjectBytes: Number.POSITIVE_INFINITY, names: new Map<string, Uint8Array>() };
  const lexer = new Lexer({ bytes: encode(text), base: 0, final: true }, 0, {
    ...context,
    warn: warning => {
      warnings.push(warning);
    },
  });
  return { value: parseObject(lexer, 256), warnings };
};

describe('LongNameKeys', () => {
  it('gives each name one key of at most 16,383 characters, and a name of that length its own text', () => {
    const keys = new LongNameKeys();
    const given = names.map(name => keys.keyOf(name));
    expect(given[0]).toBe(names[0]);
    expect(given.filter(key => key.length > HASHED)).toStrictEqual([]);
    expect(new Set(given).size).toBe(names.length);
    expect(names.map(name => keys.keyOf(name))).toStrictEqual(given);
    expect(names.map(name => keys.find(name))).toStrictEqual(given);
  });

  it('finds no key for a long name it was not given, also one that starts as a name it was given', () => {
    const keys = new LongNameKeys();
    expect(keys.find('A'.repeat(20_000))).toBeUndefined();
    keys.keyOf('A'.repeat(48_000));
    expect([32_000, 47_999, 48_001].map(length => keys.find('A'.repeat(length)))).toStrictEqual([keys.keyOf('A'.repeat(32_000)), undefined, undefined]);
  });
});

describe('dictionaries with names longer than 16,383 bytes', () => {
  it('stores, replaces and removes each name on its own', () => {
    const entries = parsedDictionaryEntries(names.map((name, index) => [encode(name), pdfInteger(index)] as const));
    expect(names.map(name => entries.get(encode(name)))).toStrictEqual(names.map((_, index) => pdfInteger(index)));
    expect([entries.get(encode(`${'A'.repeat(32_000)}B`)), entries.delete(encode('C'.repeat(20_000)))]).toStrictEqual([undefined, false]);
    const [, second = '', third = ''] = names;
    expect([entries.delete(encode(second)), entries.delete(encode(second)), entries.has(encode(third)), entries.size]).toStrictEqual([
      true,
      false,
      true,
      names.length - 1,
    ]);
  });

  it('reports a repeated name, and only it, and keeps its last value', () => {
    const [, first = '', second = ''] = names;
    const { value, warnings } = parsed(`<</${first} 1/${second} 2/${first} 3>>`);
    expect(value.kind === 'dictionary' ? [...value.entries.entries()].map(([name, entry]) => [latin1(name), entry]) : undefined).toStrictEqual([
      [first, pdfInteger(3)],
      [second, pdfInteger(2)],
    ]);
    const repeats = warnings.filter(({ code }) => code === 'duplicate-key').map(({ key }) => key);
    expect(repeats).toStrictEqual([encode(first)]);
  });

  it.each([
    ['a table of any names', {}],
    ['a table of names of at most 127 bytes', { maxNames: 4096 }],
  ])('reads names with %s, storing and looking up no string longer than 16,383 characters', (_, table) => {
    expect(unhashedKeys(() => parsed(`<<${names.map(name => `/${name} 1`).join('')}/${names.at(-1) ?? ''} 2>>`, table))).toStrictEqual([]);
  });

  it('looks up no string longer than 16,383 characters in dictionaries, whether or not they hold longer names', () => {
    const holding = parsedDictionaryEntries(names.map(name => [encode(name), pdfInteger(1)] as const));
    const short = parsedDictionaryEntries([[encode('A'), pdfInteger(1)]]);
    const absent = encode('C'.repeat(20_000));
    const found: Array<unknown> = [];
    const keys = unhashedKeys(() => {
      for (const entries of [holding, short]) {
        found.push(
          entries.has(encode(names.at(-1) ?? '')),
          entries.get(absent),
          entryNamed(entries, 'C'.repeat(20_000)),
          storesNull(entries, absent),
          entries.delete(absent),
        );
      }
    });
    expect([found, keys]).toStrictEqual([[true, undefined, undefined, false, false, false, undefined, undefined, false, false], []]);
  });
});

// A document of one page whose Held entry is a dictionary of `entry`, beside an object 4 of `[1]`.
const holding = (entry: string) =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Held<<${entry}>>>>` },
          { number: 4, body: '[1]' },
        ],
      },
    ]).bytes,
  );

// A document of one page whose resources name a font of each BaseFont.
const withFonts = (...fonts: ReadonlyArray<string>) => {
  const listed = fonts.map((name, index) => `/F${String(index)}<</Type/Font/Subtype/Type1/BaseFont/${name}>>`).join('');
  return loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</Font<<${listed}>>>>>>` },
        ],
      },
    ]).bytes,
  );
};

describe('documents with names longer than 16,383 bytes', () => {
  const first = 'A'.repeat(20_000);
  const second = 'B'.repeat(20_000);
  // A page whose graphics states, colour space, colorants, page-piece data and trailer hold both names, and `repeated` twice in one dictionary.
  const document = (repeated = first) =>
    loadDocument(
      buildPdf([
        {
          xref: 'classic',
          trailer: `/Root 1 0 R/${first} 1/${second} 2`,
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            {
              number: 3,
              body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources 5 0 R/LastModified(D:20260101)/PieceInfo<</${first}<</LastModified(D:20260101)>>/${second}<</LastModified(D:20260101)>>>>>>`,
            },
            { number: 4, body: streamBody('', `/${first} cs 1 scn /${second} cs 1 1 scn 0 0 5 5 re f`) },
            {
              number: 5,
              body: `<</ExtGState<</${first}<</LW 1>>/${second}<</LW 1>>/${repeated}<</LW 1>>>>/ColorSpace<</${first}[/Separation/${first}/DeviceGray 6 0 R]/${second}[/DeviceN[/${second}/${first}]/DeviceGray 7 0 R<</Subtype/NChannel/Colorants<</${second}[/Separation/${second}/DeviceGray 6 0 R]>>/Process<</ColorSpace/DeviceGray/Components[/${first}]>>>>]>>>>`,
            },
            { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
            { number: 7, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{pop}') },
          ],
        },
      ]).bytes,
    );

  it('are compared without storing or looking up a string longer than 16,383 characters', () => {
    const differences: Array<PdfDifference> = [];
    const keys = unhashedKeys(() => {
      differences.push(...compareDocuments(document(first), document(second)).differences);
    });
    const found = differences.map(difference =>
      difference.kind === 'ambiguous-duplicate-key' ? [difference.document, latin1(difference.key)] : difference.kind,
    );
    expect([found, keys]).toStrictEqual([
      [
        ['a', first],
        ['b', second],
      ],
      [],
    ]);
  });

  it('are compared within such names, for repeated keys and for values one document writes directly', () => {
    const third = 'C'.repeat(20_000);
    const a = holding(`/${first}<</${first} 1/${first} 2/Z 1/Z 2>>/${second}<</Z 2>>/${third}[4 0 R]`);
    const b = holding(`/${first}<</${first} 2/${first} 2/Z 2>>/${second}<</Z 2/Z 2>>/${third}[[1]]`);
    const found: Array<unknown> = [];
    const keys = unhashedKeys(() => {
      for (const difference of compareDocuments(a, b).differences) {
        found.push(difference.kind === 'ambiguous-duplicate-key' ? [difference.document, difference.where, latin1(difference.key)] : difference.kind);
      }
    });
    expect([found, keys]).toStrictEqual([
      [
        ['a', ['page', 0, 'Held', first], 'Z'],
        ['b', ['page', 0, 'Held', second], 'Z'],
      ],
      [],
    ]);
  });

  it('have their colorants listed without storing or looking up a string longer than 16,383 characters', () => {
    const colorants: Array<readonly [string, string]> = [];
    const keys = unhashedKeys(() => {
      colorants.push(...listColorants(document()).flatMap(page => page.colorants.map(({ name, kind }) => [latin1(name), kind] as const)));
    });
    expect([colorants, keys]).toStrictEqual([
      [
        [first, 'spot'],
        [second, 'spot'],
      ],
      [],
    ]);
  });

  it('are placed and saved without storing or looking up a string longer than 16,383 characters', () => {
    const colorants: Array<ReadonlyArray<string>> = [];
    const keys = unhashedKeys(() => {
      const target = createDocument();
      const form = placePage(target, document(), 0);
      target.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) }).draw(content => {
        content.form(form, [1, 0, 0, 1, 0, 0]);
      });
      target.save().toBytes();
      const edited = document();
      edited.set(pdfReference(3, 0), edited.get(pdfReference(3, 0)));
      edited.save({ mode: 'incremental' }).toBytes();
      edited.save({ mode: 'full' }).toBytes();
      colorants.push(form.placement.colorants.map(name => latin1(name)));
    });
    expect([colorants, keys]).toStrictEqual([[[first, second]], []]);
  });

  it('are pruned to the names a layer selection keeps without storing or looking up a string longer than 16,383 characters', () => {
    const third = 'C'.repeat(20_000);
    const spaces = [third, second, first].map(name => `/${name}[/Separation/${name.slice(0, 1)}/DeviceGray 6 0 R]`).join('');
    const source = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[7 0 R 8 0 R]/D<</Order[7 0 R 8 0 R]>>>>>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources 5 0 R>>' },
            {
              number: 4,
              body: streamBody('', `/OC /${first} BDC /${first} cs 1 scn 0 0 5 5 re f EMC /OC /${second} BDC /${third} cs 1 scn 0 0 5 5 re f EMC`),
            },
            {
              number: 5,
              body: `<</Properties<</${first} 7 0 R/${second} 8 0 R>>/ColorSpace<<${spaces}>>/${third} 1>>`,
            },
            { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
            { number: 7, body: '<</Type/OCG/Name(on)>>' },
            { number: 8, body: '<</Type/OCG/Name(off)>>' },
          ],
        },
      ]).bytes,
    );
    const colorants: Array<string> = [];
    const keys = unhashedKeys(() => {
      const form = placePage(createDocument(), source, 0, { optionalContent: { on: [pdfReference(7, 0)] } });
      colorants.push(...form.placement.colorants.map(name => latin1(name)));
    });
    // Hiding a group removes what it paints and keeps the colour spaces it sets, so only the space no operation names goes.
    expect([colorants.toSorted(), keys]).toStrictEqual([['A', 'C'], []]);
  });

  it('are compared as the names of fonts without storing or looking up a string longer than 16,383 characters', () => {
    const third = `${first.slice(1)}C`;
    const [a, b] = [withFonts(first, second), withFonts(third, first)];
    const found: Array<unknown> = [];
    const keys = unhashedKeys(() => {
      for (const difference of compareDocuments(a, b, { include: ['fonts'] }).differences) {
        found.push(
          difference.kind === 'font-set'
            ? [difference.page, difference.added.map(font => font.baseFont), difference.removed.map(font => font.baseFont)]
            : difference.kind,
        );
      }
    });
    expect([found, keys]).toStrictEqual([
      [
        [0, [third], [second]],
        ['document', [third], [second]],
      ],
      [],
    ]);
  });
});
