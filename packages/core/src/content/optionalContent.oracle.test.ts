import type { TestObject } from '../testing/pdfBuilder.ts';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked } from '../../../../scripts/readerOracle.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

// One page of columns, each a rule of ISO 32000-1:2008, 8.11 applied to one glyph that is a solid box. extractText says whether the glyph prints (visible and not covered), and each renderer whether it inks the box's centre.

// Group On (object 200) is on and Off (201) off in the default configuration; Stray (202) is a group OCProperties does not list.
const CATALOG = '/OCProperties<</OCGs[200 0 R 201 0 R]/D<</OFF[201 0 R]>>>>';
const PROPERTIES = '/Properties<</On 200 0 R/Off 201 0 R/Stray 202 0 R/AllOn 210 0 R/AnyOn 211 0 R/AnyOff 212 0 R/AllOff 213 0 R/NotOn 214 0 R>>';

// Glyph 1 of the font fills its em box from 0 to 800 thousandths up; code 1 shows it.
const PROGRAM = syntheticTrueType({ name: 'Box', glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 1000, 800] }], characters: [[0x41, 1]] });

const SIZE = 20;
const STEP = 23;
const BASELINE = 700;

const glyphAt = (column: number, font = '/B'): string => `BT ${font} ${String(SIZE)} Tf ${String(10 + column * STEP)} ${String(BASELINE)} Td <0001> Tj ET`;

const type3At = (column: number, code: string): string => `BT /T3 ${String(SIZE)} Tf ${String(10 + column * STEP)} ${String(BASELINE)} Td (${code}) Tj ET`;

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 600 800]${dictionary}/Resources<</Font<</B 100 0 R>>${PROPERTIES}>>`, content),
});

interface Rule {
  readonly name: string;
  /** Whether the glyph prints by the rule (ISO 32000-1:2008, 8.11), as a printing application reads the default configuration (8.11.4.5). */
  readonly prints: boolean;
  /** Content of the page for this column. */
  readonly content: (column: number) => string;
  /** Objects the content needs, numbered from 300 + 10 × column. */
  readonly objects?: (column: number) => ReadonlyArray<TestObject>;
  /** An annotation of the page, whose appearance is object 300 + 10 × column. */
  readonly annotation?: string;
}

const RULES: ReadonlyArray<Rule> = [
  { name: 'no optional content', prints: true, content: column => glyphAt(column) },
  { name: 'an on group', prints: true, content: column => `/OC /On BDC ${glyphAt(column)} EMC` },
  { name: 'an off group', prints: false, content: column => `/OC /Off BDC ${glyphAt(column)} EMC` },
  // 8.11.3.2, NOTE 2: nested optional content "is visible only if all the levels indicate visibility".
  { name: 'an on group inside an off group', prints: false, content: column => `/OC /Off BDC /OC /On BDC ${glyphAt(column)} EMC EMC` },
  { name: 'an off group inside an on group', prints: false, content: column => `/OC /On BDC /OC /Off BDC ${glyphAt(column)} EMC EMC` },
  { name: 'content after an off group ends', prints: true, content: column => `/OC /Off BDC EMC ${glyphAt(column)}` },
  // 8.11.3.3: a form's own OC entry, "along with the current visibility state in the context in which the XObject is invoked".
  {
    name: 'a form its own OC entry hides',
    prints: false,
    content: column => `/F${String(column)} Do`,
    objects: column => [form(300 + 10 * column, '/OC 201 0 R', glyphAt(column))],
  },
  {
    name: 'a form drawn in an off group',
    prints: false,
    content: column => `/OC /Off BDC /F${String(column)} Do EMC`,
    objects: column => [form(300 + 10 * column, '', glyphAt(column))],
  },
  {
    name: 'a form its own OC entry shows, drawn in an off group',
    prints: false,
    content: column => `/OC /Off BDC /F${String(column)} Do EMC`,
    objects: column => [form(300 + 10 * column, '/OC 200 0 R', glyphAt(column))],
  },
  // Table 99, P.
  { name: 'AllOn of on and off', prints: false, content: column => `/OC /AllOn BDC ${glyphAt(column)} EMC` },
  { name: 'AnyOn of on and off', prints: true, content: column => `/OC /AnyOn BDC ${glyphAt(column)} EMC` },
  { name: 'AnyOff of on and off', prints: true, content: column => `/OC /AnyOff BDC ${glyphAt(column)} EMC` },
  { name: 'AllOff of on and off', prints: false, content: column => `/OC /AllOff BDC ${glyphAt(column)} EMC` },
  { name: 'a visibility expression against its OCGs and P', prints: false, content: column => `/OC /NotOn BDC ${glyphAt(column)} EMC` },
  // Table 100 requires every group in OCGs; the library gives an unlisted one no effect.
  { name: 'a group OCProperties does not list', prints: true, content: column => `/OC /Stray BDC ${glyphAt(column)} EMC` },
  { name: 'a Type 3 glyph whose procedure paints only in an off group', prints: false, content: column => type3At(column, 'a') },
  { name: 'a d0 Type 3 glyph shown in an off group', prints: false, content: column => `/OC /Off BDC ${type3At(column, 'b')} EMC` },
  { name: 'the same Type 3 glyph shown after', prints: true, content: column => type3At(column, 'b') },
  { name: 'another d0 Type 3 glyph shown only in an off group', prints: false, content: column => `/OC /Off BDC ${type3At(column, 'c')} EMC` },
  { name: 'a d1 Type 3 glyph shown only in an off group', prints: false, content: column => `/OC /Off BDC ${type3At(column, 'd')} EMC` },
  { name: 'a d1 Type 3 glyph whose procedure paints only in an off group', prints: false, content: column => type3At(column, 'e') },
  // 8.7.3.1: a tiling pattern paints by replicating its cell.
  { name: 'a d0 Type 3 glyph filled with a pattern whose cell paints only in an off group', prints: false, content: column => type3At(column, 'f') },
  // 8.11.3.1: a hidden fill is not drawn, so it hides nothing beneath it.
  {
    name: 'a glyph under a white fill in an off group',
    prints: true,
    content: column => `${glyphAt(column)} /OC /Off BDC 1 g ${String(8 + column * STEP)} 690 24 40 re f EMC 0 g`,
  },
  { name: 'an annotation its OC entry hides', prints: false, content: () => '', annotation: '/OC 201 0 R' },
  { name: 'an annotation without an OC entry', prints: true, content: () => '', annotation: '' },
];

const OBJECTS: ReadonlyArray<TestObject> = [
  { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Box/Encoding/Identity-H/DescendantFonts[101 0 R]>>' },
  {
    number: 101,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Box/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/CIDToGIDMap/Identity/FontDescriptor 102 0 R>>',
  },
  {
    number: 102,
    body: '<</Type/FontDescriptor/FontName/Box/Flags 4/FontBBox[0 0 1000 800]/ItalicAngle 0/Ascent 800/Descent 0/CapHeight 800/StemV 80/FontFile2 103 0 R>>',
  },
  { number: 103, body: streamBody('', latin1Text(PROGRAM)) },
  {
    number: 110,
    body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 800]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R/b 112 0 R/c 113 0 R/d 114 0 R/e 115 0 R/f 116 0 R>>/Encoding<</Differences[97/a/b/c/d/e/f]>>/FirstChar 97/LastChar 102/Widths[1000 1000 1000 1000 1000 1000]/Resources<<${PROPERTIES}/Pattern<</Hidden 117 0 R>>>>>>`,
  },
  { number: 111, body: streamBody('', '1000 0 d0 /OC /Off BDC 0 0 1000 800 re f EMC') },
  { number: 112, body: streamBody('', '1000 0 d0 0 0 1000 800 re f') },
  { number: 113, body: streamBody('', '1000 0 d0 0 0 1000 800 re f') },
  { number: 114, body: streamBody('', '1000 0 0 0 1000 800 d1 0 0 1000 800 re f') },
  { number: 115, body: streamBody('', '1000 0 0 0 1000 800 d1 /OC /Off BDC 0 0 1000 800 re f EMC') },
  { number: 116, body: streamBody('', '1000 0 d0 /Pattern cs /Hidden scn 0 0 1000 800 re f') },
  {
    number: 117,
    body: streamBody(
      `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1000 800]/XStep 1000/YStep 800/Resources<<${PROPERTIES}>>`,
      '/OC /Off BDC 0 g 0 0 1000 800 re f EMC',
    ),
  },
  { number: 200, body: '<</Type/OCG/Name(On)>>' },
  { number: 201, body: '<</Type/OCG/Name(Off)>>' },
  { number: 202, body: '<</Type/OCG/Name(Stray)>>' },
  { number: 210, body: '<</Type/OCMD/OCGs[200 0 R 201 0 R]/P/AllOn>>' },
  { number: 211, body: '<</Type/OCMD/OCGs[200 0 R 201 0 R]/P/AnyOn>>' },
  { number: 212, body: '<</Type/OCMD/OCGs[200 0 R 201 0 R]/P/AnyOff>>' },
  { number: 213, body: '<</Type/OCMD/OCGs[200 0 R 201 0 R]/P/AllOff>>' },
  // Table 99: the expression, not OCGs and P, decides: not On is hidden, where AnyOn of On alone is visible.
  { number: 214, body: '<</Type/OCMD/VE[/Not 200 0 R]/OCGs[200 0 R]/P/AnyOn>>' },
];

const PAGE_BYTES = ((): Uint8Array => {
  const xObjects = RULES.flatMap((rule, column) => (rule.objects === undefined ? [] : [`/F${String(column)} ${String(300 + 10 * column)} 0 R`]));
  const annotations = RULES.flatMap((rule, column) => {
    if (rule.annotation === undefined) {
      return [];
    }
    const left = 10 + column * STEP;
    return [
      `<</Type/Annot/Subtype/Square/F 4/Rect[${String(left)} ${String(BASELINE)} ${String(left + SIZE)} ${String(BASELINE + 16)}]/AP<</N ${String(300 + 10 * column)} 0 R>>${rule.annotation}>>`,
    ];
  });
  const appearances = RULES.flatMap((rule, column) =>
    rule.annotation === undefined
      ? []
      : [
          {
            number: 300 + 10 * column,
            body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1000 800]/Resources<</Font<</B 100 0 R>>>>', 'BT /B 1000 Tf 0 0 Td <0001> Tj ET'),
          },
        ],
  );
  return textPdfBytes({
    pages: [
      {
        content: RULES.map((rule, column) => rule.content(column)).join('\n'),
        resources: `/Font<</B 100 0 R/T3 110 0 R>>${PROPERTIES}/XObject<<${xObjects.join('')}>>`,
        entries: `/Annots[${annotations.join(' ')}]`,
      },
    ],
    objects: [...OBJECTS, ...RULES.flatMap((rule, column) => rule.objects?.(column) ?? []), ...appearances],
    catalog: CATALOG,
  });
})();

type Renderer = 'gs printed' | 'gs viewed' | 'mupdf' | 'poppler';

// The samples of a binary PGM image with 8-bit samples, as each renderer writes it; Ghostscript puts a comment line in the header.
interface GrayImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const parsePgm = (bytes: Uint8Array): GrayImage => {
  const header = /^P5\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 256)));
  if (header === null) {
    throw new Error('invalid PGM output');
  }
  const [width, height] = [Number(header[1]), Number(header[2])];
  const data = bytes.subarray(header[0].length);
  if (data.length !== width * height) {
    throw new Error('PGM data does not match its header');
  }
  return { width, height, data };
};

const render = async (renderer: Renderer, file: string): Promise<Uint8Array> => {
  if (renderer === 'mupdf') {
    return (await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'gray', '-F', 'pgm', '-o', '-', file, '1'])).stdout;
  }
  if (renderer === 'poppler') {
    return (await runChecked('pdftoppm', ['-gray', '-r', '72', '-f', '1', '-l', '1', file])).stdout;
  }
  const printed = renderer === 'gs printed' ? '-dPrinted' : '-dPrinted=false';
  return (await runChecked('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', printed, '-sDEVICE=pgmraw', '-r72', '-sOutputFile=-', file])).stdout;
};

// Whether each column's box is inked at its centre, 10 points right of its origin and 8 points above the baseline.
const inkedColumns = (bytes: Uint8Array): Array<boolean> => {
  const { width, height, data } = parsePgm(bytes);
  return RULES.map((_, column) => {
    const x = 10 + column * STEP + SIZE / 2;
    const y = height - (BASELINE + 8);
    // A point off the image would read another row's pixel.
    if (x >= width || y < 0 || y >= height) {
      throw new RangeError(`column ${String(column)} lies off the ${String(width)} by ${String(height)} image`);
    }
    return (data[y * width + x] ?? 255) < 128;
  });
};

const RENDERERS: ReadonlyArray<Renderer> = ['gs printed', 'gs viewed', 'mupdf', 'poppler'];

// The rules each renderer draws otherwise than the specification, as Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 do; Ghostscript gives the same pages whether -dPrinted is true or false.
const GHOSTSCRIPT = ['a visibility expression against its OCGs and P', 'an annotation its OC entry hides'];
const DIFFERENCES: Readonly<Record<Renderer, ReadonlyArray<string>>> = {
  // Ghostscript ignores VE, reading OCGs and P instead, and draws an annotation whose OC entry hides it.
  'gs printed': GHOSTSCRIPT,
  'gs viewed': GHOSTSCRIPT,
  // MuPDF reads AllOn and AnyOff of groups in different states the other way, ignores VE, and draws a d0 Type 3 glyph shown in hidden content.
  mupdf: [
    'AllOn of on and off',
    'AnyOff of on and off',
    'a visibility expression against its OCGs and P',
    'a d0 Type 3 glyph shown in an off group',
    'another d0 Type 3 glyph shown only in an off group',
  ],
  poppler: [],
};

describe('optional content against Ghostscript, MuPDF and Poppler', () => {
  it('prints each rule as extractText reads it, apart from the recorded differences of each renderer', { timeout: 120_000 }, async () => {
    const text = extractText(loadDocument(PAGE_BYTES), 0, { annotations: 'printable' });
    const prints = RULES.map((_, column) =>
      text.glyphs.some(glyph => Math.abs(glyph.origin[0] - (10 + column * STEP)) < 0.5 && glyph.visible && !glyph.covered),
    );
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-optional-content-'));
    try {
      const file = path.join(directory, 'rules.pdf');
      await writeFile(file, PAGE_BYTES);
      const rendered = await Promise.all(RENDERERS.map(async renderer => inkedColumns(await render(renderer, file))));
      const table = RULES.map((rule, column) => [rule.name, prints[column], ...rendered.map(columns => columns[column])]);
      const expected = RULES.map(rule => [
        rule.name,
        rule.prints,
        ...RENDERERS.map(renderer => (DIFFERENCES[renderer].includes(rule.name) ? !rule.prints : rule.prints)),
      ]);
      expect(table).toStrictEqual(expected);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
