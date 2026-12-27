import type { PagePaint } from '../inspect/paints/walkPaints.ts';
import type { PageGlyph } from '../inspect/text/extractText.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { matchText } from '../inspect/text/matchText.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { readContentOperations } from '../parse/contentOperations.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

const documentFor = (pages: ReadonlyArray<TestPage>, objects: ReadonlyArray<TestObject> = []) => loadDocument(textPdfBytes({ pages, objects }));

const FONT_OBJECTS = [
  { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[500 750]/FontDescriptor 12 0 R>>' },
  { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
  { number: 12, body: '<</Type/FontDescriptor/FontName/Helvetica/Flags 32/FontBBox[0 -250 1000 750]/Ascent 750/Descent -250>>' },
];
const FONTS = '/Font<</F1 10 0 R/F2 11 0 R>>';
const text = (after = '') =>
  extractText(documentFor([{ content: `BT /F2 4 Tf /F1 4 Tf 10 20 Td (A) Tj (B) Tj ET${after}`, resources: FONTS }], FONT_OBJECTS), 0);

describe('results kept after the next content operation', () => {
  it('keeps each colour selection', () => {
    const tint = '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>';
    const resources = `/ColorSpace<</A[/Separation/Gold/DeviceGray ${tint}]/B[/Separation/Silver/DeviceGray ${tint}]>>`;
    const alternates = [{ family: 'DeviceGray', definition: 'dc3c8ab72be0042e387c9de93415afdf' }];
    expect(listColorants(documentFor([{ content: '/A cs /B cs 0.25 scn 0.75 scn 0 0 5 5 re f', resources }]))).toStrictEqual([
      {
        page: 0,
        colorants: [
          { name: latin1Bytes('Gold'), kind: 'spot', painted: [], selected: ['colour-space-only'], declared: ['resources'], alternates },
          { name: latin1Bytes('Silver'), kind: 'spot', painted: ['fill'], selected: [], declared: [], alternates },
        ],
        complete: true,
        warnings: [],
      },
    ]);
  });

  it.each([
    ['without later fills', '', false],
    ['with two later fills', ' 9 18 3 6 re f 50 50 5 5 re f', true],
  ] as const)('keeps each shown character and its position %s', (_, after, firstCovered) => {
    const common = {
      cid: undefined,
      gid: undefined,
      font: '10.0',
      reason: undefined,
      toUnicode: null,
      notdef: false,
      empty: false,
      actualText: undefined,
      writingMode: 0,
      fontSize: 4,
      renderMode: 0,
      visible: true,
      invisibleBecause: undefined,
      fillAlpha: 1,
      strokeAlpha: 1,
      softMasked: false,
      covered: false,
      coreHidden: 'none',
      clip: 'inside',
      positionKnown: true,
      extentEstimated: false,
      source: { kind: 'page' },
      markedContent: [],
    } as const;
    const glyphs: ReadonlyArray<PageGlyph> = [
      {
        ...common,
        covered: firstCovered,
        coreHidden: firstCovered ? 'entirely' : 'none',
        index: 0,
        code: Uint8Array.of(65),
        text: 'A',
        encodingText: 'A',
        origin: [10, 20],
        advance: [2, 0],
        width: 0.5,
        quad: [10, 19, 12, 19, 12, 23, 10, 23],
      },
      {
        ...common,
        index: 1,
        code: Uint8Array.of(66),
        text: 'B',
        encodingText: 'B',
        origin: [12, 20],
        advance: [3, 0],
        width: 0.75,
        quad: [12, 19, 15, 19, 15, 23, 12, 23],
      },
    ];
    expect(text(after)).toStrictEqual({
      page: 0,
      glyphs,
      fonts: [{ key: '10.0', cmap: undefined, cmapMissing: false, simpleTrueType: false }],
      actualText: [],
      cropBox: [0, 0, 600, 800],
      mediaBox: [0, 0, 600, 800],
      complete: true,
      warnings: [],
    });
  });

  it('matches the characters of both text shows', () => {
    expect(matchText(text(), 'AB')).toStrictEqual({
      status: 'match',
      intended: 'AB',
      found: 'AB',
      differences: [],
      folds: [],
      duplicates: [],
      fonts: ['10.0'],
      glyphs: [0, 1],
      evidence: 'glyph-text-only',
    });
  });

  it('keeps all fonts shown on each page', () => {
    const pages = [
      { content: 'BT /F1 4 Tf (A) Tj /F2 4 Tf (B) Tj ET', resources: FONTS },
      { content: 'BT /F1 4 Tf /F2 4 Tf (C) Tj (D) Tj ET', resources: FONTS },
    ];
    const common = {
      subtype: 'Type1',
      subtypeBytes: latin1Bytes('Type1'),
      descendant: undefined,
      embedding: { state: 'not-embedded', standard14: true },
      subset: { state: 'not-subset' },
      encoding: { kind: 'font-program' },
      toUnicode: 'absent',
      type3: undefined,
      pages: [0, 1],
      problems: [],
    };
    expect(listFonts(documentFor(pages, FONT_OBJECTS))).toStrictEqual({
      fonts: [
        { ...common, key: '10.0', reference: pdfReference(10, 0), name: latin1Bytes('Helvetica'), descriptor: pdfReference(12, 0), shownOn: [0] },
        { ...common, key: '11.0', reference: pdfReference(11, 0), name: latin1Bytes('Courier'), descriptor: undefined, shownOn: [0, 1] },
      ],
      unreadable: [],
    });
  });

  it.each([
    ['direct device colours', '1 0 0 rg 0 0 5 5 re f EMC 0 1 0 rg 0 0 5 5 re f EMC', 12],
    ['components saved and restored by q and Q', '/DeviceRGB cs 0 1 0 sc q 1 0 0 scn 0 0 5 5 re f EMC Q 0 0 5 5 re f EMC', 15],
  ] as const)('keeps each paint and its open marked content with %s', (_, draw, operations) => {
    const content = `/First BMC /Second BMC 1 0 0 1 10 5 cm 1 0 0 1 2 3 cm ${draw}`;
    const paints: Array<PagePaint> = [];
    const walk = walkPaints(documentFor([{ content, resources: '' }]), 0, paint => {
      paints.push(paint);
      return undefined;
    });
    const common = {
      operation: 'fill',
      inline: false,
      alpha: 1,
      blendMode: 'Normal',
      softMasked: false,
      transfer: false,
      overprint: false,
      overprintMode: 0,
      hidden: false,
      transform: [1, 0, 0, 1, 12, 8],
      sources: [{ kind: 'page' }],
      optionalContentGroups: [],
      mark: 'colour',
    };
    const first = { tag: 'First', mcid: undefined, optionalContent: undefined, optionalContentGroups: [] };
    const second = { tag: 'Second', mcid: undefined, optionalContent: undefined, optionalContentGroups: [] };
    const colour = { space: { family: 'DeviceRGB' }, substituted: false, alternate: undefined };
    expect({ paints, walk }).toStrictEqual({
      paints: [
        { ...common, sequence: 0, markedContent: [first, second], colour: { ...colour, components: [1, 0, 0] } },
        { ...common, sequence: 1, markedContent: [first], colour: { ...colour, components: [0, 1, 0] } },
      ],
      walk: { page: 0, complete: true, stopped: false, operations, paints: 2, warnings: [] },
    });
  });

  it('keeps the operands of consecutive operations read by the caller', () => {
    const reader = readContentOperations(latin1Bytes('1 2 m 3 4 m'));
    const read = [reader.next(), reader.next()];
    const expected = [
      {
        done: false,
        value: {
          operator: 'm',
          operands: [
            { kind: 'integer', value: 1 },
            { kind: 'integer', value: 2 },
          ],
          stream: 0,
          offset: 4,
        },
      },
      {
        done: false,
        value: {
          operator: 'm',
          operands: [
            { kind: 'integer', value: 3 },
            { kind: 'integer', value: 4 },
          ],
          stream: 0,
          offset: 10,
        },
      },
    ];
    expect(read).toStrictEqual(expected);
    expect(reader.next()).toStrictEqual({ done: true, value: [] });
    expect(read).toStrictEqual(expected);
  });
});
