import type { InspectWarning } from '../content/inspectWarning.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { listColorants } from './colorants/listColorants.ts';
import { listFonts } from './fonts/listFonts.ts';
import { walkPaints } from './paints/walkPaints.ts';
import { extractText } from './text/extractText.ts';

const truncated = (count: number): InspectWarning => ({
  code: 'warnings-truncated',
  detail: `${String(count)} further warnings were not kept past the first 1024`,
});

describe('inspection warning lists', () => {
  it('keeps the effects of an omitted warning in every inspection', () => {
    const bytes = textPdfBytes({ pages: [{ content: `${'EMC '.repeat(1024)}m EMC` }] });
    const text = extractText(loadDocument(bytes), 0);
    const walk = walkPaints(loadDocument(bytes), 0, () => undefined);
    const colorants = listColorants(loadDocument(bytes));
    const fonts = listFonts(loadDocument(bytes));
    const warnings = [
      ...Array.from({ length: 1024 }, (_, index) => ({
        code: 'marked-content-unbalanced',
        detail: `EMC at offset ${String(index * 4)} of content stream 0: no marked-content sequence is open in this stream`,
      })),
      { code: 'warnings-truncated', detail: '2 further warnings were not kept past the first 1024' },
    ];
    expect([text.complete, text.glyphs, text.warnings]).toStrictEqual([false, [], warnings]);
    expect(walk).toStrictEqual({ page: 0, complete: false, stopped: false, operations: 1026, paints: 0, warnings });
    expect(colorants).toStrictEqual([{ page: 0, colorants: [], complete: false, warnings }]);
    expect(fonts).toStrictEqual({ fonts: [], unreadable: [{ page: 0, reason: 'm at offset 4096 of content stream 0' }] });
  });

  it.each([1023, 1024])('keeps the reason for incomplete results after %i identical form warnings', draws => {
    const resources = '/XObject<</Form 100 0 R>>';
    const bytes = textPdfBytes({
      pages: [{ content: `${'/Form Do '.repeat(draws)}/Nope Do`, resources }],
      objects: [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', 'x') }],
    });
    const repeated = { code: 'unknown-operator', detail: 'x at offset 0 of form 100.0' };
    const missing = { code: 'resource-missing', detail: `Do at offset ${String(draws * 9 + 6)} of content stream 0: the XObject resource Nope is not defined` };
    const text = extractText(loadDocument(bytes), 0);
    expect([text.complete, text.glyphs, text.warnings]).toStrictEqual([
      false,
      [],
      [...Array.from({ length: 1023 }, () => repeated), missing, ...(draws === 1024 ? [truncated(1)] : [])],
    ]);
    expect(walkPaints(loadDocument(bytes), 0, () => undefined)).toStrictEqual({
      page: 0,
      complete: false,
      stopped: false,
      operations: draws * 2 + 1,
      paints: 0,
      warnings: [
        ...Array.from({ length: 511 }, () => repeated),
        missing,
        ...Array.from({ length: 512 }, () => ({ code: 'renderers-differ', detail: `${repeated.detail}: an operator Annex A does not define` })),
        truncated(draws * 2 - 1023),
      ],
    });
    expect(listColorants(loadDocument(bytes))).toStrictEqual([{ page: 0, colorants: [], complete: false, warnings: [repeated, missing] }]);
  });

  it('shares the colorant warning limit in page order and counts only reports that page does not show', () => {
    const bytes = textPdfBytes({
      pages: [
        { entries: '/Contents 100 0 R' },
        { content: '/Form Do /Form Do z /Form Do /Nope Do', resources: '/XObject<</Form 101 0 R>>' },
        { entries: '/Contents 100 0 R' },
        {},
        { content: 'm' },
      ],
      objects: [
        { number: 100, body: streamBody('', 'x '.repeat(1022)) },
        { number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', 'yy') },
      ],
    });
    expect(listColorants(loadDocument(bytes), { pages: [2, 1, 0, 3, 4] })).toStrictEqual([
      {
        page: 2,
        colorants: [],
        complete: true,
        warnings: Array.from({ length: 1022 }, (_, index) => ({
          code: 'unknown-operator',
          detail: `x at offset ${String(index * 2)} of content stream 0`,
        })),
      },
      {
        page: 1,
        colorants: [],
        complete: false,
        warnings: [
          { code: 'unknown-operator', detail: 'yy at offset 0 of form 101.0' },
          { code: 'unknown-operator', detail: 'z at offset 18 of content stream 0' },
          truncated(1),
        ],
      },
      { page: 0, colorants: [], complete: true, warnings: [truncated(1022)] },
      { page: 3, colorants: [], complete: true, warnings: [] },
      { page: 4, colorants: [], complete: false, warnings: [truncated(1)] },
    ]);
  });

  it('lists colorant warnings from content scanning, interpretation and resource scanning in that order', () => {
    const bytes = textPdfBytes({
      pages: [{ content: 'x /Broken cs m', resources: '/ColorSpace<</Broken[/Separation 0/DeviceRGB null]>>', entries: '/SeparationInfo 100 0 R' }],
      objects: [{ number: 100, body: '<<0>>' }],
    });
    expect(listColorants(loadDocument(bytes))).toStrictEqual([
      {
        page: 0,
        colorants: [],
        complete: false,
        warnings: [
          { code: 'colorspace-unreadable', detail: 'the colorant of a Separation space is not a name' },
          { code: 'unknown-operator', detail: 'x at offset 0 of content stream 0' },
          { code: 'bad-operands', detail: 'm at offset 13 of content stream 0' },
          { code: 'content-unreadable', detail: 'the page cannot be read: a dictionary key must be a name' },
        ],
      },
    ]);
  });

  it.each([1024, 1025])('keeps distinct unreadable reasons by page with %i pairs', count => {
    const resources = '/XObject<</Form 100 0 R>>';
    const bytes = textPdfBytes({
      pages: [{ content: 'm '.repeat(count - 2) }, { content: '/Form Do /Form Do', resources }, { content: '/Form Do /Form Do', resources }],
      objects: [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', 'm') }],
    });
    expect(listFonts(loadDocument(bytes))).toStrictEqual({
      fonts: [],
      unreadable: [
        ...Array.from({ length: count - 2 }, (_, index) => ({ page: 0, reason: `m at offset ${String(index * 2)} of content stream 0` })),
        { page: 1, reason: 'm at offset 0 of form 100.0' },
        ...(count === 1024
          ? [{ page: 2, reason: 'm at offset 0 of form 100.0' }]
          : [{ page: -1, reason: '2 further unreadable entries were not kept past the first 1024', omitted: 2 }]),
      ],
    });
  });

  it('excludes repeats of an unreadable entry kept when the list filled', () => {
    const bytes = textPdfBytes({
      pages: [{ content: `${'m '.repeat(1023)}/Form Do /Form Do m`, resources: '/XObject<</Form 100 0 R>>' }],
      objects: [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', 'm') }],
    });
    expect(listFonts(loadDocument(bytes))).toStrictEqual({
      fonts: [],
      unreadable: [
        ...Array.from({ length: 1023 }, (_, index) => ({ page: 0, reason: `m at offset ${String(index * 2)} of content stream 0` })),
        { page: 0, reason: 'm at offset 0 of form 100.0' },
        { page: -1, reason: '1 further unreadable entries were not kept past the first 1024', omitted: 1 },
      ],
    });
  });

  it('counts omitted box, paint walk and colour space warnings in the final entry', () => {
    const content = 'EMC '.repeat(1024);
    const text = extractText(loadDocument(textPdfBytes({ pages: [{ content, entries: '/CropBox (x)' }] })), 0);
    const walk = walkPaints(loadDocument(textPdfBytes({ pages: [{ content: `${content}${'0'.repeat(256)} g` }] })), 0, () => undefined);
    const [colorants] = listColorants(loadDocument(textPdfBytes({ pages: [{ content, resources: '/ColorSpace<</Broken[/Separation 0/DeviceRGB null]>>' }] })));
    const last = { code: 'marked-content-unbalanced', detail: 'EMC at offset 4092 of content stream 0: no marked-content sequence is open in this stream' };
    const summary = { code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' };
    expect([text, walk, colorants].map(result => [result?.complete, result?.warnings.slice(-2)])).toStrictEqual([
      [false, [last, summary]],
      [false, [last, summary]],
      [false, [last, summary]],
    ]);
  });

  it('bounds the paint walk warnings even when content interpretation reports none for those operators', () => {
    const content = `EMC BX ${'x '.repeat(1025)}EX`;
    const walk = walkPaints(loadDocument(textPdfBytes({ pages: [{ content }] })), 0, () => undefined);
    expect(walk).toStrictEqual({
      page: 0,
      complete: false,
      stopped: false,
      operations: 1028,
      paints: 0,
      warnings: [
        { code: 'marked-content-unbalanced', detail: 'EMC at offset 0 of content stream 0: no marked-content sequence is open in this stream' },
        ...Array.from({ length: 1023 }, (_, index) => ({
          code: 'renderers-differ',
          detail: `x at offset ${String(7 + index * 2)} of content stream 0: an operator Annex A does not define`,
        })),
        { code: 'warnings-truncated', detail: '2 further warnings were not kept past the first 1024' },
      ],
    });
  });

  it('lists interpretation warnings before unreadable paint resources', () => {
    const bytes = textPdfBytes({
      pages: [{ content: 'EMC /I cs 0 sc 0 0 1 1 re f m', resources: '/ColorSpace<</I[/Indexed/DeviceRGB 1 102 0 R]>>' }],
      objects: [{ number: 102, body: '<<0>>' }],
    });
    const irregularObject: unknown = expect.stringMatching(/^object 102 is not regularly written:/u);
    expect(walkPaints(loadDocument(bytes), 0, () => undefined)).toStrictEqual({
      page: 0,
      complete: false,
      stopped: false,
      operations: 6,
      paints: 1,
      warnings: [
        { code: 'marked-content-unbalanced', detail: 'EMC at offset 0 of content stream 0: no marked-content sequence is open in this stream' },
        { code: 'bad-operands', detail: 'm at offset 28 of content stream 0' },
        { code: 'content-unreadable', detail: 'an object cannot be read: a dictionary key must be a name' },
        { code: 'renderers-differ', detail: irregularObject },
      ],
    });
  });
});
