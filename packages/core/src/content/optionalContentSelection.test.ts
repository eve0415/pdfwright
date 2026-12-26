import type { LoadedDocument, OptionalContentSelection, PdfReference } from '@pdfwright/core';
import type { PagePaint } from '@pdfwright/core/inspect';
import type { TestObject } from '@pdfwright/core/testing';

import { InvalidArgumentError, loadDocument, pdfReference } from '@pdfwright/core';
import { extractText, listColorants, walkPaints } from '@pdfwright/core/inspect';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
const MAX_ENTRIES = 1_000_000;

// A one-page document whose catalog holds `catalog` and whose page of `width` by 10 points has the resources and content given, with the objects given beside them.
const documentOf = ({
  catalog,
  resources,
  content,
  objects = [],
  width = 30,
}: {
  readonly catalog: string;
  readonly resources: string;
  readonly content: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly width?: number;
}): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(width)} 10]/Resources<<${resources}>>/Contents 4 0 R>>` },
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
      },
    ]).bytes,
  );

// The value every entry's optionalContent option takes.
type RenderOptionalContent = 'default' | 'ignore' | 'print' | OptionalContentSelection;

const pixels = (document: LoadedDocument, optionalContent: RenderOptionalContent): Array<number> => [
  ...renderPage(document, 0, { size: PPI_72, optionalContent }).rgba,
];

// Each paint the walk gives, as whether optional content hides it.
const hiddenPaints = (document: LoadedDocument, optionalContent: RenderOptionalContent): Array<boolean> => {
  const hidden: Array<boolean> = [];
  walkPaints(
    document,
    0,
    paint => {
      hidden.push(paint.hidden);
      return undefined;
    },
    { optionalContent },
  );
  return hidden;
};

const W = [255, 255, 255, 255];

// Groups A to D as objects 10 to 13.
const GROUPS: ReadonlyArray<TestObject> = [10, 11, 12, 13].map(number => ({ number, body: `<</Type/OCG/Name(G${String(number)})>>` }));

// The pixels of a page of `width` by 10 at 72 pixels per inch, each column `colour(x)`.
const columns = (width: number, colour: (x: number) => ReadonlyArray<number>): Array<number> =>
  Array.from({ length: 10 }, () => Array.from({ length: width }, (_, x) => colour(x)).flat()).flat();

// Two groups named Design, 10 0 R on and 11 0 R off in the default configuration: 10 0 R marks a square in the colorant Left, with the text L where `text` is given, and 11 0 R a square in the colorant Right, with the text R.
const sameNameOf = (text: { readonly left: string; readonly right: string }): LoadedDocument =>
  documentOf({
    catalog: '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[11 0 R]>>>>',
    resources:
      '/Properties<</A 10 0 R/B 11 0 R>>/ColorSpace<</L[/Separation/Left/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]/R[/Separation/Right/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0 1]/N 1>>]>>/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>',
    content: `/OC /A BDC /L cs 1 scn 0 0 10 10 re f ${text.left} EMC /OC /B BDC /R cs 1 scn 20 0 10 10 re f ${text.right} EMC`,
    objects: [
      { number: 10, body: '<</Type/OCG/Name(Design)>>' },
      { number: 11, body: '<</Type/OCG/Name(Design)>>' },
    ],
  });
// A stripe 4 points wide for each way content can name groups A to D: A, B, membership dictionaries under each policy and with a visibility expression, and forms whose OC entry names C and D.
const stripes = (configuration: string): LoadedDocument =>
  documentOf({
    catalog: `/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R 13 0 R]/D<<${configuration}>>>>`,
    width: 40,
    resources: '/Properties<</A 10 0 R/B 11 0 R/M1 20 0 R/M2 21 0 R/M3 22 0 R/M4 23 0 R/M5 24 0 R>>/XObject<</FC 30 0 R/FD 31 0 R>>',
    content: [
      '0 g /OC /A BDC 0 0 4 10 re f EMC',
      '/OC /B BDC 4 0 4 10 re f EMC',
      '/OC /M1 BDC 8 0 4 10 re f EMC',
      '/OC /M2 BDC 12 0 4 10 re f EMC',
      '/OC /M3 BDC 16 0 4 10 re f EMC',
      '/OC /M4 BDC 20 0 4 10 re f EMC',
      '/OC /M5 BDC 24 0 4 10 re f EMC',
      '/FC Do /FD Do',
    ].join(' '),
    objects: [
      ...GROUPS,
      { number: 20, body: '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AllOn>>' },
      { number: 21, body: '<</Type/OCMD/OCGs[10 0 R 13 0 R]/P/AnyOn>>' },
      { number: 22, body: '<</Type/OCMD/OCGs[11 0 R 12 0 R]/P/AnyOff>>' },
      { number: 23, body: '<</Type/OCMD/OCGs[10 0 R 13 0 R]/P/AllOff>>' },
      { number: 24, body: '<</Type/OCMD/VE[/And 11 0 R[/Not 10 0 R]]>>' },
      { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 40 10]/OC 12 0 R', '28 0 4 10 re f') },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 40 10]/OC 13 0 R', '32 0 4 10 re f') },
    ],
  });

describe('a selection of optional content groups', () => {
  const sameName = sameNameOf({ left: 'BT /F1 6 Tf 2 2 Td (L) Tj ET', right: 'BT /F1 6 Tf 22 2 Td (R) Tj ET' });
  const second: OptionalContentSelection = { on: [pdfReference(11, 0)] };

  it('draws only the group selected among two of the same name', () => {
    const squares = sameNameOf({ left: '', right: '' });
    expect(pixels(squares, second)).toStrictEqual(columns(30, x => (x >= 20 ? [0, 0, 255, 255] : W)));
    expect(pixels(squares, 'default')).toStrictEqual(columns(30, x => (x < 10 ? [255, 0, 0, 255] : W)));
  });

  it('hides the group left out of the selection in each inspector', () => {
    const glyphs = (optionalContent: RenderOptionalContent): Array<readonly [string | null, boolean]> =>
      extractText(sameName, 0, { optionalContent }).glyphs.map(glyph => [glyph.text, glyph.visible] as const);
    const colorants = (optionalContent: RenderOptionalContent): Array<readonly [string, ReadonlyArray<string>, ReadonlyArray<string>]> =>
      (listColorants(sameName, { optionalContent })[0]?.colorants ?? []).map(use => [new TextDecoder().decode(use.name), use.painted, use.declared] as const);
    expect([hiddenPaints(sameName, second), glyphs(second), colorants(second)]).toStrictEqual([
      [true, true, false, false],
      [
        ['L', false],
        ['R', true],
      ],
      [
        ['Left', [], ['resources', 'hidden-optional-content']],
        ['Right', ['fill', 'text'], []],
      ],
    ]);
    expect([hiddenPaints(sameName, 'default'), glyphs('default'), colorants('default')]).toStrictEqual([
      [false, false, true, true],
      [
        ['L', true],
        ['R', false],
      ],
      [
        ['Left', ['fill', 'text'], []],
        ['Right', [], ['resources', 'hidden-optional-content']],
      ],
    ]);
  });

  it('draws what a default configuration turning on exactly the selected groups draws', () => {
    // The source turns B and D off; the selection turns B on and leaves A, which the source turns on, out.
    const source = stripes('/OFF[11 0 R 13 0 R]');
    const selected = pixels(source, { on: [pdfReference(11, 0), pdfReference(12, 0)] });
    expect(selected).toStrictEqual(pixels(stripes('/OFF[10 0 R 13 0 R]'), 'default'));
    expect(selected).not.toStrictEqual(pixels(source, 'default'));
  });

  it('draws nothing of a form whose group is left out, though its content marks a selected group', () => {
    // ISO 32000-1:2008, 8.11.3.3: content in an optional form is visible only when the form is.
    const nested = documentOf({
      catalog: '/OCProperties<</OCGs[10 0 R 11 0 R]/D<<>>>>',
      resources: '/XObject<</Fm 30 0 R>>',
      content: '/Fm Do',
      objects: [
        ...GROUPS.slice(0, 2),
        {
          number: 30,
          body: streamBody(
            '/Type/XObject/Subtype/Form/BBox[0 0 30 10]/OC 10 0 R/Resources<</Properties<</B 11 0 R>>>>',
            '/OC /B BDC 0 0 1 rg 0 0 10 10 re f EMC',
          ),
        },
      ],
    });
    expect([pixels(nested, { on: [pdfReference(11, 0)] }), pixels(nested, { on: [pdfReference(10, 0), pdfReference(11, 0)] })]).toStrictEqual([
      columns(30, () => W),
      columns(30, x => (x < 10 ? [0, 0, 255, 255] : W)),
    ]);
  });

  it('changes nothing for a selected group that OCProperties OCGs does not list', () => {
    // Group 14 is not listed; turning it on would hide the square, which the AllOff dictionary shows while A is off.
    const unlisted = documentOf({
      catalog: '/OCProperties<</OCGs[10 0 R]/D<<>>>>',
      resources: '/Properties<</M 20 0 R>>',
      content: '/OC /M BDC 0 0 1 rg 0 0 10 10 re f EMC',
      objects: [...GROUPS.slice(0, 1), { number: 14, body: '<</Type/OCG/Name(G14)>>' }, { number: 20, body: '<</Type/OCMD/OCGs[10 0 R 14 0 R]/P/AllOff>>' }],
    });
    expect(pixels(unlisted, { on: [pdfReference(14, 0)] })).toStrictEqual(columns(30, x => (x < 10 ? [0, 0, 255, 255] : W)));
  });

  it('draws a group whose only intent the configuration does not use, though the selection leaves it out', () => {
    // ISO 32000-1:2008, 8.11.2.3: such a group has no effect on visibility.
    const design = documentOf({
      catalog: '/OCProperties<</OCGs[10 0 R 15 0 R]/D<<>>>>',
      resources: '/Properties<</G 15 0 R>>',
      content: '/OC /G BDC 0 0 1 rg 0 0 10 10 re f EMC',
      objects: [...GROUPS.slice(0, 1), { number: 15, body: '<</Type/OCG/Name(Design)/Intent/Design>>' }],
    });
    expect(pixels(design, { on: [pdfReference(10, 0)] })).toStrictEqual(columns(30, x => (x < 10 ? [0, 0, 255, 255] : W)));
  });

  it.each([
    ['a group whose PrintState printing would apply', '/OCGs[10 0 R]/D<<>>', '<</Type/OCG/Name(A)/Usage<</Print<</PrintState/OFF>>>>>>'],
    ['a default configuration that sets BaseState OFF', '/OCGs[10 0 R]/D<</BaseState/OFF>>', '<</Type/OCG/Name(A)>>'],
  ])('reports no warning and reads completely under a selection on %s', (_name, properties, group) => {
    const warned = documentOf({
      catalog: `/OCProperties<<${properties}>>`,
      resources: '/Properties<</A 10 0 R>>',
      content: '/OC /A BDC 0 0 1 rg 0 0 10 10 re f EMC',
      objects: [{ number: 10, body: group }],
    });
    const walked = (optionalContent: RenderOptionalContent) => {
      const walk = walkPaints(warned, 0, () => undefined, { optionalContent });
      return [walk.complete, walk.warnings.map(warning => warning.code)];
    };
    expect([walked({ on: [pdfReference(10, 0)] }), walked('default')]).toStrictEqual([
      [true, []],
      [true, ['optional-content']],
    ]);
  });

  it('copies the selection before the walk, so that a visit changing it changes nothing', () => {
    // The first paint is unlayered, so the visit runs before any membership reads the configuration; the second is in B, which D turns off.
    const document = documentOf({
      catalog: '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[11 0 R]>>>>',
      resources: '/Properties<</B 11 0 R>>',
      content: '0 0 1 1 re f /OC /B BDC 2 0 1 1 re f EMC',
      objects: GROUPS.slice(0, 2),
    });
    const on: Array<PdfReference> = [pdfReference(10, 0)];
    const hidden: Array<boolean> = [];
    walkPaints(
      document,
      0,
      (paint: PagePaint) => {
        hidden.push(paint.hidden);
        on.push(pdfReference(11, 0));
        return undefined;
      },
      { optionalContent: { on } },
    );
    expect(hidden).toStrictEqual([false, true]);
  });
});

const refusedDocument = documentOf({ catalog: '', resources: '', content: '0 0 1 1 re f' });

// Each entry called with `optionalContent`, as a caller without type checking can pass it.
const entries: ReadonlyArray<readonly [string, (optionalContent: unknown) => void]> = [
  [
    'renderPage',
    optionalContent => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      renderPage(refusedDocument, 0, { size: PPI_72, optionalContent });
    },
  ],
  [
    'walkPaints',
    optionalContent => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      walkPaints(refusedDocument, 0, () => undefined, { optionalContent });
    },
  ],
  [
    'extractText',
    optionalContent => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      extractText(refusedDocument, 0, { optionalContent });
    },
  ],
  [
    'listColorants',
    optionalContent => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      listColorants(refusedDocument, { optionalContent });
    },
  ],
];

// The class, reason and argument of what a call threw, or `returned`.
const refusal = (call: () => void): string | readonly [string, string | undefined, string | undefined] => {
  try {
    call();
  } catch (error: unknown) {
    return error instanceof InvalidArgumentError ? ['InvalidArgumentError', error.reason, error.argument] : `threw ${String(error)}`;
  }
  return 'returned';
};

// renderPage refuses an option with reason render-options and names it; the inspectors give neither.
const refusedBy = (entry: string, argument: string): readonly [string, string | undefined, string | undefined] =>
  entry === 'renderPage' ? ['InvalidArgumentError', 'render-options', `options.${argument}`] : ['InvalidArgumentError', undefined, undefined];

describe('selections refused', () => {
  it.each(entries)('%s refuses a selection that is not an array of references, naming the part', (entry, call) => {
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [{}, 'optionalContent.on'],
      [{ on: pdfReference(10, 0) }, 'optionalContent.on'],
      [{ on: [pdfReference(10, 0), 10] }, 'optionalContent.on[1]'],
      [{ on: [{ kind: 'integer', value: 10 }] }, 'optionalContent.on[0]'],
      [{ on: [{ kind: 'reference', objectNumber: 10, generation: 65_536 }] }, 'optionalContent.on[0].generation'],
      [{ on: [{ kind: 'reference', objectNumber: 10, generation: -1 }] }, 'optionalContent.on[0].generation'],
      [{ on: [{ kind: 'reference', objectNumber: 0, generation: 0 }] }, 'optionalContent.on[0].objectNumber'],
      [{ on: [{ kind: 'reference', objectNumber: 2 ** 53, generation: 0 }] }, 'optionalContent.on[0].objectNumber'],
    ];
    expect(
      cases.map(([value]) =>
        refusal(() => {
          call(value);
        }),
      ),
    ).toStrictEqual(cases.map(([, argument]) => refusedBy(entry, argument)));
  });

  it.each(entries)('%s takes a selection of 1,000,000 references and refuses one more', (entry, call) => {
    // One reference shared by every slot keeps the arrays small.
    const reference = pdfReference(11, 0);
    expect(
      [MAX_ENTRIES, MAX_ENTRIES + 1].map(length =>
        refusal(() => {
          call({ on: Array.from({ length }, () => reference) });
        }),
      ),
    ).toStrictEqual(['returned', refusedBy(entry, 'optionalContent.on')]);
  });

  it.each(entries)('%s takes object numbers 1 and the largest safe integer and generations 0 and 65535', (_entry, call) => {
    const on = [pdfReference(1, 0), pdfReference(10, 0), { kind: 'reference', objectNumber: Number.MAX_SAFE_INTEGER, generation: 65_535 }];
    expect(
      refusal(() => {
        call({ on });
      }),
    ).toBe('returned');
  });
});
