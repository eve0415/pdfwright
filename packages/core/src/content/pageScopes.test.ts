import type { PageEntry } from '../document/pageTree.ts';
import type { TextPdf } from '../testing/textPdf.ts';
import type { SpaceScopes } from './spaceScopes.ts';

import { describe, expect, it } from 'vitest';

import { requireInternals } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { PageScopes } from './pageScopes.ts';

const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 1 1]';
const type3 = (resources: string): string => `<</Type/Font/Subtype/Type3/CharProcs 210 0 R${resources}>>`;

// Runs `read` with the pages that reach content stream 200 and those that stand for every page. Pages without content are objects 3 and on.
const withScopes = <Value>(
  { objects = [], ...pdf }: TextPdf,
  read: (of: SpaceScopes<PageEntry> | undefined, every: SpaceScopes<PageEntry> | undefined) => Value,
): Value =>
  inOperation(() => {
    const document = loadDocument(textPdfBytes({ ...pdf, objects: [...objects, { number: 200, body: streamBody(FORM, '') }] }));
    const scopes = new PageScopes(requireInternals(document));
    return read(scopes.of(pdfReference(200, 0)), scopes.every);
  });

const indexes = (scopes: SpaceScopes<PageEntry> | undefined): ReadonlyArray<number> | undefined => scopes?.scopes.map(page => page.reference.objectNumber - 3);

describe('PageScopes', () => {
  // ISO 32000-1:2008, 7.8.3, 8.7.4.1, 8.10.1, 9.6.5, 11.6.5.2 and 12.5.5: what a page paints through its resources and the appearances of its annotations.
  it.each<[string, TextPdf['pages'][number], TextPdf['objects'], ReadonlyArray<number> | undefined]>([
    ['a form', { resources: '/XObject<</F 200 0 R>>' }, [], [1]],
    [
      'a form that another form names, through indirect dictionaries',
      { resources: '/XObject 201 0 R' },
      [
        { number: 201, body: '<</F 202 0 R>>' },
        { number: 202, body: streamBody(`${FORM}/Resources 203 0 R`, '') },
        { number: 203, body: '<</XObject 204 0 R>>' },
        { number: 204, body: '<</G 200 0 R/F 202 0 R>>' },
      ],
      [1],
    ],
    ['a tiling pattern', { resources: '/Pattern<</P 200 0 R>>' }, [], [1]],
    ['a glyph of a font without Resources', { resources: `/Font<</T ${type3('')}>>` }, [{ number: 210, body: '<</a 200 0 R>>' }], [1]],
    [
      'a glyph of a font with Resources, which takes those',
      { resources: `/Font<</T ${type3('/Resources<<>>')}>>` },
      [{ number: 210, body: '<</a 200 0 R>>' }],
      undefined,
    ],
    [
      'a glyph of a font that a graphics state selects',
      { resources: `/ExtGState<</S<</Font[201 0 R 1]>>>>` },
      [
        { number: 201, body: type3('') },
        { number: 210, body: '<</a 200 0 R>>' },
      ],
      [1],
    ],
    ['the group of a soft mask', { resources: '/ExtGState<</S<</SMask<</G 200 0 R>>>>>>' }, [], [1]],
    ['the group of a soft mask of a shading pattern', { resources: '/Pattern<</P<</PatternType 2/ExtGState<</SMask<</G 200 0 R>>>>>>>>' }, [], [1]],
    ['the appearance of an annotation', { entries: '/Annots[<</AP<</N 200 0 R>>>>]' }, [], [1]],
    ['a state of an appearance of an annotation', { entries: '/Annots 201 0 R' }, [{ number: 201, body: '[<</AP<</D<</On 200 0 R>>>>>>]' }], [1]],
    [
      'a form that names a dictionary it cannot read as well',
      { resources: '/XObject<</F 200 0 R/G 201 0 R>>/Font 201 0 R' },
      [{ number: 201, body: '<</A [ 1 2' }],
      [1],
    ],
    [
      'nothing it paints',
      { resources: '/Properties<</F 200 0 R>>', entries: '/Annots[<</Parent<</AP<</N 200 0 R>>>>>>]/PieceInfo<</A 200 0 R>>' },
      [],
      undefined,
    ],
  ])('finds the page that reaches %s', (_, page, objects = [], expected) => {
    expect(withScopes({ pages: [{ resources: '' }, page, { resources: '' }], objects }, indexes)).toStrictEqual(expected);
  });

  it('finds every page that reaches content by more than one way, each once, in the order of the pages', () => {
    const objects = ['200 0 R', '201 0 R'].map((named, index) => ({
      number: 201 + index,
      body: streamBody(`${FORM}/Resources<</XObject<</F ${named}/G 202 0 R>>>>`, ''),
    }));
    const pages = ['', '/F 202 0 R', '/F 200 0 R/G 201 0 R', '', '/F 201 0 R'].map(forms => ({ resources: `/XObject<<${forms}>>` }));
    expect(withScopes({ pages, objects }, (of, every) => [indexes(of), indexes(every)])).toStrictEqual([
      [1, 2, 4],
      [0, 1, 2, 3, 4],
    ]);
  });

  // ISO 32000-1:2008, 7.7.3.4: pages inherit a dictionary, or name one object.
  it('takes the first of the pages with one resource dictionary for them all, and what each paints for what all do', () => {
    const inheriting = { pages: [{ resources: '' }, {}, { entries: '/Annots[<</AP<</N 200 0 R>>>>]' }], root: '/Resources<<>>' };
    const naming = {
      pages: Array.from({ length: 2 }, () => ({ entries: '/Resources 201 0 R' })),
      objects: [{ number: 201, body: '<</XObject<</F 200 0 R>>>>' }],
    };
    expect([inheriting, naming].map(pdf => withScopes(pdf, (of, every) => [indexes(of), indexes(every)]))).toStrictEqual([
      [[1], [0, 1]],
      [[0], [0]],
    ]);
  });

  it('divides pages by the numbers of components they give a space, none where they do not name it', () => {
    const pages = ['/Z/DeviceRGB', '/Z/DeviceGray', '', '/Z[/CalRGB<<>>]'].map(space => ({ resources: `/ColorSpace<<${space}>>/XObject<</F 200 0 R>>` }));
    const divided = withScopes({ pages }, of => Array.from(of?.by(pdfName('Z')) ?? [], ([count, scopes]) => [count, indexes(scopes)] as const));
    expect(divided).toStrictEqual([
      [3, [0, 3]],
      [1, [1]],
      [undefined, [2]],
    ]);
  });

  it('gives contents that the same pages reach the same scopes, so that each divides them once', () => {
    const pages = Array.from({ length: 2 }, () => ({ resources: '/XObject 201 0 R' }));
    const objects = [
      { number: 201, body: '<</F 200 0 R/G 202 0 R>>' },
      { number: 202, body: streamBody(FORM, '') },
      { number: 200, body: streamBody(FORM, '') },
    ];
    const same = inOperation(() => {
      const scopes = new PageScopes(requireInternals(loadDocument(textPdfBytes({ pages, objects }))));
      return scopes.of(pdfReference(200, 0)) === scopes.of(pdfReference(202, 0));
    });
    expect(same).toBe(true);
  });
});
