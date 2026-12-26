import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';

import { describe, expect, it } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { PdfDictionaryEntries } from '../object/pdfObject.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

// The inspection entries interpret content without a draw handler, so what a draw handler alone is given must leave their output, warnings and charges as they are. Each figure below was recorded before the soft mask events were extended, on pages with transparency groups and soft masks set in every kind of stream. The undecodable group's digests were recorded again when its warning gained the reason of the error behind it, and its charges are those first recorded. The walkPaints digests were recorded again when each paint and marked-content sequence gained its optional content groups, and when each paint gained its overprint flag and mode, with the charges unchanged, and again when its fields and values about colour took the spelling `color`. The listColorants charges were recorded again when it began to charge the 3 resources of the page that can name a colour space, 128 bytes each.

const isDictionaryEntries = (entry: unknown): entry is PdfDictionaryEntries =>
  typeof entry === 'object' && entry !== null && Reflect.getPrototypeOf(entry) === PdfDictionaryEntries.prototype;

// Preserves property order, undefined fields, literal bytes and every bit of each number.
const digest = async (value: unknown): Promise<string> => {
  const number = new DataView(new ArrayBuffer(8));
  const json = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === undefined) {
      return { undefined: true };
    }
    if (typeof entry === 'number') {
      number.setFloat64(0, entry);
      return { number: number.getBigUint64(0).toString(16).padStart(16, '0') };
    }
    if (isUint8Array(entry)) {
      return { bytes: [...entry] };
    }
    if (isDictionaryEntries(entry)) {
      return { entries: [...entry.entries()] };
    }
    return entry;
  });
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
};

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form${dictionary}`, content),
});

const MASK_GROUP = '/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>';

const OBJECTS: ReadonlyArray<TestObject> = [
  { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' },
  form(110, MASK_GROUP, '0.6 g 0 0 10 10 re f'),
  // A mask group whose data does not inflate.
  { number: 111, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>/Filter/FlateDecode', 'not deflated') },
  // A mask group that sets a soft mask of its own.
  form(112, `${MASK_GROUP}/Resources<</ExtGState<</Inner<</SMask<</S/Alpha/G 110 0 R>>>>>>>>`, '/Inner gs 0.3 g 0 0 10 10 re f'),
  // A soft mask dictionary written as a stream.
  { number: 113, body: streamBody('/S/Luminosity/G 110 0 R', '') },
  form(114, '/BBox[0 0 50 50]/Resources<</ExtGState<</B<</SMask<</S/Luminosity/G 110 0 R>>>>>>>>', '/B gs 1 0 0 rg 0 0 5 5 re f'),
  form(
    115,
    '/BBox[0 0 50 50]/Group<</S/Transparency/I true/K true>>/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 110 0 R>>>>>>>>',
    '/B gs 0 0 1 rg 0 0 5 5 re f',
  ),
  {
    number: 116,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 117 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</ExtGState<</B<</SMask<</S/Luminosity/G 110 0 R>>>>>>>>>>',
  },
  { number: 117, body: streamBody('', '1000 0 d0 /B gs 0 0 500 700 re f') },
  {
    number: 118,
    body: streamBody(
      '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 110 0 R>>>>>>>>',
      '/B gs 0 0 1 rg 0 0 5 5 re f',
    ),
  },
  { number: 119, body: '<</Type/Annot/Subtype/Square/Rect[400 400 420 410]/F 4/AP<</N 120 0 R>>>>' },
  form(120, '/BBox[0 0 20 10]/Resources<</ExtGState<</B<</SMask<</S/Luminosity/G 110 0 R>>>>>>>>', '/B gs 0 0 1 RG 0 0 20 10 re S'),
];

const RESOURCES =
  '/Font<</F1 101 0 R/T3 116 0 R>>/XObject<</F 114 0 R/G 115 0 R>>/Pattern<</P 118 0 R>>/ExtGState<</M<</SMask<</S/Luminosity/G 110 0 R/BC[0.7]>>>>/A<</SMask<</S/Alpha/G 110 0 R>>/ca 0.4>>/U<</SMask<</S/Luminosity/G 111 0 R>>>>/X<</SMask<</S/Luminosity/G 7>>>>/S<</SMask 113 0 R>>/Nest<</SMask<</S/Luminosity/G 112 0 R>>>>/N<</SMask/None>>/H<</ca 0.5>>>>';

const TEXT = 'BT /F1 12 Tf 20 20 Td (A) Tj ET';

// Each page with what its content does with soft masks.
const PAGES: ReadonlyArray<readonly [string, TestPage]> = [
  ['replaced and removed', { content: `/M gs 1 0 0 rg 0 0 10 10 re f /A gs 0 0 5 5 re f ${TEXT} /N gs 0 0 2 2 re f` }],
  ['set inside q and restored past', { content: `/M gs q /A gs 0 0 1 1 re f Q 0 1 0 rg 0 0 3 3 re f q /N gs Q 0 0 4 4 re B ${TEXT}` }],
  ['undecodable group', { content: `/U gs 0 0 1 rg 0 0 10 10 re f ${TEXT}` }],
  ['group not a stream', { content: '/X gs 0 0 10 10 re f' }],
  ['stream soft mask', { content: '/M gs /S gs 0 0 10 10 re f' }],
  ['set in a form', { content: `/M gs /F Do 0 0 1 1 re f ${TEXT}` }],
  ['set in a group at alpha 0.5', { content: '/H gs /M gs /G Do 0 0 1 1 re f' }],
  ['set in a glyph procedure', { content: 'BT /T3 10 Tf 10 10 Td (aa) Tj ET 0 0 1 1 re f' }],
  ['set in a tiling cell', { content: '/Pattern cs /P scn 0 0 30 30 re f' }],
  ['set in an annotation appearance', { content: `/M gs 0 0 1 1 re f ${TEXT}`, entries: '/Annots[119 0 R]' }],
  ['unbalanced Q', { content: `/M gs Q Q 0 0 1 1 re f /A gs 0 0 2 2 re f ${TEXT}` }],
  ['set in a mask group', { content: '/Nest gs 0 0 10 10 re f' }],
  ['inline image keys past a name', { content: `/M gs q 10 0 0 10 0 0 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /${'a'.repeat(128)} 1 /K#80ey 2 ID abc EI Q` }],
];

// What an entry returns, and the warnings it gives.
interface Inspected {
  readonly output: unknown;
  readonly warnings: ReadonlyArray<{ readonly code: string }>;
}

// What one entry gives on a fresh load of the page: the digest of its output, the processed bytes it charges and the codes of its warnings.
const entry = async (name: string, bytes: Uint8Array, run: (document: LoadedDocument) => Inspected): Promise<string> => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const { output, warnings } = budget.run(() => run(document));
  return `${name} ${(await digest(output)).slice(0, 16)} ${String(budget.processedBytes.spent)} [${warnings.map(warning => warning.code).join(',')}]`;
};

// walkPaints over every paint, with the printable annotations, or with forms run once for each state.
const walk =
  (forms: 'every-draw' | 'once-per-state') =>
  (document: LoadedDocument): Inspected => {
    const paints: Array<unknown> = [];
    const result = walkPaints(
      document,
      0,
      paint => {
        paints.push(paint);
        return undefined;
      },
      forms === 'every-draw' ? { annotations: 'printable' } : { forms, optionalContent: 'ignore' },
    );
    return { output: { result, paints }, warnings: result.warnings };
  };

const inspected = async (page: TestPage): Promise<Array<string>> => {
  const bytes = textPdfBytes({ pages: [{ ...page, resources: RESOURCES }], objects: OBJECTS });
  return [
    await entry('walkPaints', bytes, walk('every-draw')),
    await entry('walkPaints once-per-state', bytes, walk('once-per-state')),
    await entry('extractText', bytes, document => {
      const text = extractText(document, 0);
      return { output: text, warnings: text.warnings };
    }),
    await entry('listColorants', bytes, document => {
      const pages = listColorants(document);
      return { output: pages, warnings: pages.flatMap(page => page.warnings) };
    }),
    await entry('listFonts', bytes, document => ({ output: listFonts(document), warnings: [] })),
  ];
};

const RECORDED: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
  [
    'set in a group at alpha 0.5',
    [
      'walkPaints a88a79a73e8f1b68 8275 []',
      'walkPaints once-per-state 0614cc0c5eea9a15 8275 []',
      'extractText 56fc39fd3a2925d9 10161 []',
      'listColorants d2bedfdc9404b29d 32956 []',
      'listFonts ecc8c06a364ae284 33957 []',
    ],
  ],
  [
    'set in a mask group',
    [
      'walkPaints 4acab03e876ce914 8003 []',
      'walkPaints once-per-state 7d977c6ce54ecd9b 8003 []',
      'extractText 56fc39fd3a2925d9 8989 []',
      'listColorants d2bedfdc9404b29d 32932 []',
      'listFonts ecc8c06a364ae284 33933 []',
    ],
  ],
  [
    'undecodable group',
    [
      'walkPaints 2408d472e7d18bd3 5012 [content-unreadable]',
      'walkPaints once-per-state 582e8c23079f07e4 5012 [content-unreadable]',
      'extractText 41b02166e0a3b3a8 5186 [content-unreadable]',
      'listColorants 2e6c7c310a5a5275 32932 [content-unreadable]',
      'listFonts 5a93fb703ef1cb44 33933 []',
    ],
  ],
  [
    'stream soft mask',
    [
      'walkPaints 10dbd0e2fdca7272 4674 []',
      'walkPaints once-per-state facf3b66c1b22038 4674 []',
      'extractText 56fc39fd3a2925d9 5785 []',
      'listColorants d2bedfdc9404b29d 32925 []',
      'listFonts ecc8c06a364ae284 33926 []',
    ],
  ],
  [
    'unbalanced Q',
    [
      'walkPaints 8fdae773425ae074 5042 [renderers-differ,renderers-differ]',
      'walkPaints once-per-state 0e06ff801e562d9c 5042 [renderers-differ,renderers-differ]',
      'extractText 0d415eb5eb9998f2 6117 []',
      'listColorants d2bedfdc9404b29d 32972 []',
      'listFonts e9520e571a49ffcd 33973 []',
    ],
  ],
  [
    'set in a glyph procedure',
    [
      'walkPaints f16b6557b13ac1a8 11820 []',
      'walkPaints once-per-state 268358f61f098b1f 11820 []',
      'extractText e141ec379cd89fcc 12702 []',
      'listColorants d2bedfdc9404b29d 34393 []',
      'listFonts e71c3bd3b41738f2 34969 []',
    ],
  ],
  [
    'set in a tiling cell',
    [
      'walkPaints 11b1a4c2e8a2b1e9 7978 []',
      'walkPaints once-per-state 5159842f6cb8f455 7978 []',
      'extractText 56fc39fd3a2925d9 8084 []',
      'listColorants d2bedfdc9404b29d 32939 []',
      'listFonts ecc8c06a364ae284 33940 []',
    ],
  ],
  [
    'set in a form',
    [
      'walkPaints 3b05189bea0cd8ab 8529 []',
      'walkPaints once-per-state b3b673ac224c6c9e 8529 []',
      'extractText 3631e0cbd2451f6b 10370 []',
      'listColorants d2bedfdc9404b29d 32982 []',
      'listFonts e9520e571a49ffcd 33983 []',
    ],
  ],
  [
    'group not a stream',
    [
      'walkPaints 271ff08360d6919f 976 []',
      'walkPaints once-per-state 6a1e3e74d8d75f67 976 []',
      'extractText 56fc39fd3a2925d9 440 []',
      'listColorants d2bedfdc9404b29d 32879 []',
      'listFonts ecc8c06a364ae284 33880 []',
    ],
  ],
  [
    'replaced and removed',
    [
      'walkPaints df7edf8847880742 5068 []',
      'walkPaints once-per-state 65cda7ff6b60f3d9 5068 []',
      'extractText 0d415eb5eb9998f2 6143 []',
      'listColorants d2bedfdc9404b29d 32998 []',
      'listFonts e9520e571a49ffcd 33999 []',
    ],
  ],
  [
    'inline image keys past a name',
    [
      'walkPaints 620f8a3ef3cd908b 3841 [renderers-differ]',
      'walkPaints once-per-state 2b7724a6f658b128 3841 [renderers-differ]',
      'extractText 56fc39fd3a2925d9 4095 []',
      'listColorants d2bedfdc9404b29d 33087 []',
      'listFonts ecc8c06a364ae284 34088 []',
    ],
  ],
  [
    'set inside q and restored past',
    [
      'walkPaints a3724f7c5c5a8323 5076 []',
      'walkPaints once-per-state 71ddd6c9060aab43 5076 []',
      'extractText 3631e0cbd2451f6b 6150 []',
      'listColorants d2bedfdc9404b29d 33005 []',
      'listFonts e9520e571a49ffcd 34006 []',
    ],
  ],
  [
    'set in an annotation appearance',
    [
      'walkPaints 64c7f38faad67773 10887 []',
      'walkPaints once-per-state e43aaa23fadbb35c 5015 []',
      'extractText 3631e0cbd2451f6b 5178 []',
      'listColorants d2bedfdc9404b29d 38847 []',
      'listFonts e9520e571a49ffcd 39848 []',
    ],
  ],
]);

describe('inspection of pages with transparency groups and soft masks', () => {
  it.each(PAGES)('gives what it gave before the soft mask events were extended: %s', async (name, page) => {
    expect(await inspected(page)).toStrictEqual(RECORDED.get(name));
  });
});
