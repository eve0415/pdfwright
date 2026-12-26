import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { ColorSelectEvent, CoverEvent, GlyphDrawnEvent, PaintEvent, TextShowEvent } from './contentEvents.ts';
import type { InspectWarning } from './inspectWarning.ts';
import type { InterpretOptions, InterpretResult } from './interpretOptions.ts';

import { describe, expect, it, vi } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage as interpretPageRaw } from './interpreter.ts';
import { OptionalContent } from './optionalContent.ts';

const interpretPage = inOperationOf(interpretPageRaw);

interface Run {
  readonly paints: Array<PaintEvent>;
  readonly texts: Array<TextShowEvent>;
  readonly selects: Array<ColorSelectEvent>;
  readonly covers: Array<CoverEvent>;
  readonly glyphs: Array<GlyphDrawnEvent>;
  readonly result: InterpretResult;
}

// Group On (object 10) is on and group Off (object 11) off in the default configuration; object 12 is a group OCProperties does not list.
const CATALOG = '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[11 0 R]>>>>';
const PROPERTIES = '/Properties<</On 10 0 R/Off 11 0 R/Unlisted 12 0 R>>';
const GROUPS: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/OCG/Name(On)>>' },
  { number: 11, body: '<</Type/OCG/Name(Off)>>' },
  { number: 12, body: '<</Type/OCG/Name(Unlisted)>>' },
  // Code 65 (A) is 667 thousandths wide, as in Helvetica.
  { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[667]>>' },
];
const RESOURCES = `${PROPERTIES}/Font<</F1 101 0 R>>`;

const FILL = '0 0 1 1 re f';

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<${RESOURCES}>>${dictionary}`, content),
});

// A printable annotation whose normal appearance is object 30.
const annotation = (number: number, entries: string): TestObject => ({
  number,
  body: `<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 30 0 R>>${entries}>>`,
});

// Interprets the page with a reader of its optional content, unless `reader` is false, when `options` alone decides.
const run = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: InterpretOptions = {}, reader = true, catalog = CATALOG): Run => {
  const run: Run = { paints: [], texts: [], selects: [], covers: [], glyphs: [], result: { complete: true, warnings: [], operations: 0, stopped: false } };
  const document = textPdf({ pages: [page], objects: [...GROUPS, ...objects], catalog });
  const base: InterpretOptions = reader ? { optionalContent: new OptionalContent(document), ...options } : options;
  const result = interpretPage(document, 0, {
    ...base,
    paint: event => {
      run.paints.push(event);
    },
    text: event => {
      run.texts.push(event);
    },
    select: event => {
      run.selects.push(event);
    },
    cover: event => {
      run.covers.push(event);
    },
    glyph: event => {
      run.glyphs.push(event);
    },
  });
  return { ...run, result };
};

const page = (content: string, resources = ''): TestPage => ({ content, resources: `${RESOURCES}${resources}` });

// Each paint as its kind, the source of the stream it is in, and whether it is hidden.
const paintsOf = ({ paints }: Run): Array<string> =>
  paints.map(paint => `${paint.kind}:${paint.context.sources.at(-1)?.kind ?? ''}:${paint.hidden ? 'hidden' : 'shown'}`);

const codes = ({ result }: Run): Array<string> => result.warnings.map(warning => warning.code);

describe('optional content in marked content', () => {
  const NESTED = `/OC /On BDC ${FILL} /OC /Off BDC ${FILL} EMC ${FILL} EMC /OC /Off BDC ${FILL} /OC /On BDC ${FILL} EMC ${FILL} EMC ${FILL}`;

  it('hides a sequence any open OC sequence hides, and nothing after it ends', () => {
    // ISO 32000-1:2008, 8.11.3.2, NOTE 2: nested optional content "is visible only if all the levels indicate visibility".
    const nested = run(page(NESTED));
    expect(paintsOf(nested).map(paint => paint.split(':')[2])).toStrictEqual(['shown', 'hidden', 'shown', 'hidden', 'hidden', 'hidden', 'shown']);
    expect(nested.paints.map(paint => paint.markedContent.map(sequence => sequence.optionalContent))).toStrictEqual([
      ['visible'],
      ['visible', 'hidden'],
      ['visible'],
      ['hidden'],
      ['hidden', 'visible'],
      ['hidden'],
      [],
    ]);
    expect([nested.result.complete, codes(nested)]).toStrictEqual([true, []]);
  });

  it('hides nothing when optional content is ignored, the default', () => {
    const results = [run(page(NESTED), [], {}, false), run(page(NESTED), [], { optionalContent: 'ignore' })];
    expect(
      results.map(result => [
        paintsOf(result).filter(paint => paint.endsWith('hidden')),
        result.paints[1]?.markedContent.map(sequence => sequence.optionalContent),
      ]),
    ).toStrictEqual([
      [[], [undefined, undefined]],
      [[], [undefined, undefined]],
    ]);
  });

  it('hides text but moves the text position past it', () => {
    // 8.11.3.1: "the current text position shall be updated even for text wrapped in optional content".
    const { texts, paints } = run(page('BT /F1 10 Tf /OC /Off BDC (A) Tj EMC (A) Tj ET'));
    expect(texts.map(text => [text.hidden, text.shown.glyphs.map((_, index) => text.shown.textMatrices[6 * index + 4])])).toStrictEqual([
      [true, [0]],
      [false, [6.67]],
    ]);
    expect(paints.map(paint => paint.hidden)).toStrictEqual([true, false]);
  });

  it('counts hidden text against maxGlyphs, since its glyphs still move the text position', () => {
    const hidden = page('BT /F1 10 Tf /OC /Off BDC (AA) Tj (A) Tj EMC ET');
    expect(run(hidden, [], { maxGlyphs: 3 }).texts.map(text => [text.hidden, text.shown.glyphs.length])).toStrictEqual([
      [true, 2],
      [true, 1],
    ]);
    expect(() => run(hidden, [], { maxGlyphs: 2 })).toThrow(ResourceLimitError);
    expect(() => run(hidden, [], { maxGlyphs: 2 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('keeps the graphics state that hidden content sets', () => {
    // 8.11.3.1: "graphics state parameters that persist past the end of a marked-content section shall be the same whether the optional content is visible or not".
    const { paints, selects } = run(page(`/OC /Off BDC 1 0 0 rg 2 0 0 2 0 0 cm 0 0 1 1 re W n EMC ${FILL}`));
    const fill = paints.at(-1);
    expect([
      fill?.hidden,
      fill?.state.fill.components,
      fill?.state.ctm,
      fill?.state.clip === paints[0]?.state.clip,
      selects.map(select => select.skippable),
    ]).toStrictEqual([false, [1, 0, 0], [2, 0, 0, 2, 0, 0], false, [false]]);
    expect(paints[0]?.kind).toBe('clip');
  });

  it.each([
    ['a tag other than OC', `/Span /Off BDC ${FILL} EMC`, [false], []],
    ['BMC', `/OC BMC ${FILL} EMC`, [false], []],
    ['DP', `/OC /Off DP ${FILL}`, [false], []],
    ['an inline property list', `/OC <</Type/OCG/Name(Inline)>> BDC ${FILL} EMC`, [false], []],
    ['a property name the resources do not define', `/OC /Missing BDC ${FILL} EMC`, [false], ['resource-missing']],
    ['a group OCProperties does not list', `/OC /Unlisted BDC ${FILL} EMC /OC /Unlisted BDC ${FILL} EMC`, [false, false], ['optional-content']],
  ])('does not hide content marked with %s', (_name, content, hidden, warnings) => {
    // 8.11.3.2: marked content is optional content "only if the tag is OC and the dictionary operand is a valid optional content group or optional content membership dictionary", named in the Properties resources.
    const result = run(page(content));
    expect([
      result.paints.map(paint => [paint.kind, paint.hidden]),
      result.paints.map(paint => paint.markedContent.map(sequence => sequence.optionalContent)),
      codes(result),
    ]).toStrictEqual([hidden.map(flag => ['fill', flag]), hidden.map(() => (content.startsWith('/OC /Off DP') ? [] : [undefined])), warnings]);
  });

  it('reads a property name in the resources of the stream that uses it', () => {
    // 14.6.2 and 7.8.3: the name is looked up in the Properties of "the current resource dictionary", the form's own, where P names the group that is on.
    const form: TestObject = {
      number: 20,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</Properties<</P 10 0 R>>>>', `/OC /P BDC ${FILL} EMC`),
    };
    const result = run({ content: `/F Do /OC /P BDC ${FILL} EMC`, resources: '/Properties<</P 11 0 R>>/XObject<</F 20 0 R>>' }, [form]);
    expect(paintsOf(result)).toStrictEqual(['fill:form:shown', 'fill:page:hidden']);
  });

  it('reports no cover from a hidden fill', () => {
    const { covers } = run(page('/OC /Off BDC 0 0 10 10 re f EMC 20 20 10 10 re f'));
    expect(covers.map(cover => cover.rectangle)).toStrictEqual([[20, 20, 30, 30]]);
  });
});

describe('optional content at text objects and stream boundaries', () => {
  it.each([
    ['inside one text object', 'BT /F1 10 Tf /OC /Off BDC (A) Tj EMC (A) Tj ET', [true, false], []],
    ['from outside a text object into it', '/OC /Off BDC BT /F1 10 Tf (A) Tj EMC (A) Tj ET', [true, false], ['marked-content-unbalanced']],
    [
      'from inside a text object out of it',
      'BT /F1 10 Tf /OC /Off BDC (A) Tj ET BT (A) Tj ET EMC BT (A) Tj ET',
      [true, true, false],
      ['marked-content-unbalanced'],
    ],
    ['from one text object into another', 'BT /F1 10 Tf /OC /Off BDC (A) Tj ET BT (A) Tj EMC (A) Tj ET', [true, true, false], ['marked-content-unbalanced']],
    ['just after the text object it began in', 'BT /F1 10 Tf /OC /Off BDC (A) Tj ET EMC', [true], ['marked-content-unbalanced']],
  ])('ends a sequence where EMC falls %s, and warns when it crosses BT or ET', (_name, content, hidden, warnings) => {
    // 14.6: "each pair of matching operators (BMC … EMC, BDC … EMC, or BT … ET) shall be properly (separately) nested"; renderers end a sequence that is not at its EMC.
    const result = run(page(content));
    expect([result.texts.map(text => text.hidden), codes(result)]).toStrictEqual([hidden, warnings]);
  });

  it.each([
    ['into a text object', '/Span BMC BT /F1 10 Tf (A) Tj EMC ET'],
    ['out of a text object', 'BT /F1 10 Tf /Span BMC (A) Tj ET EMC'],
  ])('warns of a sequence crossing %s only when optional content is read', (_name, content) => {
    const results = [run(page(content), [], {}, false), run(page(content), [], { optionalContent: 'ignore' }), run(page(content))];
    expect(results.map(result => codes(result))).toStrictEqual([[], [], ['marked-content-unbalanced']]);
  });

  it('does not let the text objects of a glyph procedure end the text object that shows the glyph', () => {
    // The procedure's own BT and ET belong to its stream; the page's sequence begins and ends in one text object.
    const font: TestObject = {
      number: 40,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 41 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<${RESOURCES}>>>>`,
    };
    const procedure: TestObject = { number: 41, body: streamBody('', '1000 0 d0 BT /F1 1 Tf (A) Tj ET') };
    const result = run(page('BT /T3 10 Tf /OC /Off BDC (a) Tj EMC (a) Tj ET', '/Font<</T3 40 0 R>>'), [font, procedure]);
    expect([result.texts.map(text => text.hidden), codes(result)]).toStrictEqual([[true, false], []]);
  });

  it('does not let a stream close or keep open the hidden content of the stream that draws it', () => {
    // The form's stray EMC cannot end the page's visible sequence, and the hidden sequence it leaves open ends with it.
    const result = run(page(`/OC /On BDC /F Do ${FILL} EMC ${FILL}`, '/XObject<</F 20 0 R>>'), [form(20, '', `EMC /OC /Off BDC ${FILL}`)]);
    expect([paintsOf(result), result.paints[1]?.markedContent.map(sequence => sequence.optionalContent), codes(result)]).toStrictEqual([
      ['fill:form:hidden', 'fill:page:shown', 'fill:page:shown'],
      ['visible'],
      ['marked-content-unbalanced', 'marked-content-unbalanced'],
    ]);
  });
});

describe('what reading optional content reports', () => {
  it('reports a warning that several memberships share once', () => {
    // BaseState Unchanged reads as ON with a warning about the configuration, which both groups' memberships carry.
    const catalog = '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</BaseState/Unchanged/OFF[11 0 R]>>>>';
    const result = run(page(`/OC /On BDC ${FILL} EMC /OC /Off BDC ${FILL} EMC`), [], {}, true, catalog);
    expect([result.paints.map(paint => paint.hidden), codes(result), result.result.complete]).toStrictEqual([[false, true], ['optional-content'], true]);
  });

  it('tracks shared membership warnings weakly even when a handler receives every report', () => {
    const catalog = '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</BaseState/Unchanged/OFF[11 0 R]>>>>';
    const reports: Array<InspectWarning> = [];
    const [result, tracked] = (() => {
      using add = vi.spyOn(WeakSet.prototype, 'add');
      const result = run(
        page('/OC /On BDC EMC /OC /Off BDC EMC'),
        [],
        {
          warning: warning => {
            reports.push(warning);
          },
        },
        true,
        catalog,
      );
      const tracked = add.mock.calls.filter(([value]) => typeof value === 'object' && 'code' in value).map(([value]) => value);
      return [result, tracked] as const;
    })();
    expect(reports.map(({ code }) => code)).toStrictEqual(['optional-content']);
    expect([result.result.warnings, tracked]).toStrictEqual([[], reports]);
  });

  it('marks the page incomplete when a membership reads an object that cannot be read', () => {
    const objects = [
      { number: 13, body: '<</Type/OCMD/OCGs[10 0 R 14 0 R]/P/AllOn>>' },
      { number: 14, body: '<</Type/OCG/Name(Damaged)' },
    ];
    const result = run(page(`/OC /Partial BDC ${FILL} EMC`, '/Properties<</Partial 13 0 R>>'), objects);
    expect([result.paints.map(paint => paint.hidden), codes(result), result.result.complete]).toStrictEqual([[false], ['content-unreadable'], false]);
  });
});

describe('optional content of nested streams', () => {
  it('hides every kind of paint in hidden marked content', () => {
    const objects = [
      { number: 20, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true', '\u0000') },
      { number: 21, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>' },
    ];
    const content = '/OC /Off BDC /Sh sh BI /IM true /W 1 /H 1 ID \u0000 EI /Mask Do 0 0 1 1 re W n 0 0 1 1 re S 0 0 1 1 re B EMC';
    const result = run(page(content, '/XObject<</Mask 20 0 R>>/Shading<</Sh 21 0 R>>'), objects);
    expect(result.paints.map(paint => [paint.kind, paint.hidden])).toStrictEqual([
      ['shading', true],
      ['inline-image-mask', true],
      ['image-mask', true],
      ['clip', true],
      ['stroke', true],
      ['fill-stroke', true],
    ]);
  });

  it('marks everything a form hidden by its own OC entry draws as skippable', () => {
    // 8.11.3.1 lets a reader skip the form whole, and with it the forms, cells and soft-mask groups it would draw.
    const objects: Array<TestObject> = [
      {
        number: 20,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 11 0 R/Resources<<${RESOURCES}/XObject<</In 21 0 R>>/Pattern<</P 30 0 R>>/ExtGState<</Mask<</SMask<</S/Luminosity/G 31 0 R>>>>>>>>`,
          `/In Do /Pattern cs /P scn ${FILL} /Mask gs`,
        ),
      },
      form(21, '', `0 g ${FILL}`),
      { number: 30, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '1 0 0 rg 0 0 5 5 re f') },
      form(31, '/Group<</S/Transparency/CS/DeviceGray>>', `0.5 g ${FILL}`),
    ];
    const result = run(page('/F Do', '/XObject<</F 20 0 R>>'), objects);
    expect([paintsOf(result), result.selects.map(select => [select.context.sources.at(-1)?.kind, select.skippable])]).toStrictEqual([
      ['fill:form:hidden', 'fill:form:hidden', 'fill:tiling-pattern:hidden', 'fill:soft-mask:hidden'],
      [
        ['form', true],
        ['form', true],
        ['tiling-pattern', true],
        ['soft-mask', true],
      ],
    ]);
  });

  it.each([
    ['a form drawn in hidden marked content', `/OC /Off BDC /F Do EMC`, '', ['hidden', 'hidden'], [false]],
    ['a form its own OC entry hides', `/F Do`, '/OC 11 0 R', ['hidden', 'hidden'], [true]],
    ['a form its own OC entry shows, drawn in hidden marked content', `/OC /Off BDC /F Do EMC`, '/OC 10 0 R', ['hidden', 'hidden'], [false]],
    ['a form its own OC entry shows', `/F Do`, '/OC 10 0 R', ['shown', 'shown'], [false]],
  ])('hides %s', (_name, content, entry, hidden, skippable) => {
    // 8.11.3.3: a form's visibility is its OC entry's "along with the current visibility state in the context in which the XObject is invoked"; 8.11.3.1 lets a reader skip a form its own entry hides.
    const result = run(page(content, '/XObject<</F 20 0 R>>'), [form(20, entry, `/OC /On BDC 1 0 0 rg ${FILL} EMC ${FILL}`)]);
    expect([paintsOf(result).map(paint => paint.split(':')[2]), result.selects.map(select => select.skippable)]).toStrictEqual([hidden, skippable]);
  });

  it.each([
    ['hidden by its own OC entry', `/Im Do`, '/OC 11 0 R', true],
    ['shown by its own OC entry, drawn in hidden marked content', `/OC /Off BDC /Im Do EMC`, '/OC 10 0 R', true],
    ['shown by its own OC entry', `/Im Do`, '/OC 10 0 R', false],
  ])('hides an image %s', (_name, content, entry, hidden) => {
    const image: TestObject = {
      number: 20,
      body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8${entry}`, '\u0000'),
    };
    const result = run(page(content, '/XObject<</Im 20 0 R>>'), [image]);
    expect(result.paints.map(paint => [paint.kind, paint.hidden])).toStrictEqual([['image', hidden]]);
  });

  it('hides an annotation its OC entry hides, and starts each annotation outside the hidden content of the page', () => {
    // 8.11.3.3: an annotation with an OC entry is visible "only if the flags have the appropriate settings and the group or membership dictionary indicates it shall be visible". The page leaves a hidden sequence open, which an appearance does not continue.
    const result = run(
      { ...page('/OC /Off BDC'), entries: '/Annots[20 0 R 21 0 R 22 0 R]' },
      [annotation(20, '/OC 11 0 R'), annotation(21, ''), annotation(22, '/OC 10 0 R'), form(30, '', `0 g ${FILL}`)],
      { annotations: 'printable' },
    );
    expect([
      result.paints.map(paint => paint.hidden),
      result.selects.map(select => select.skippable),
      result.paints.map(paint => paint.markedContent.length),
    ]).toStrictEqual([
      [true, false, false],
      [true, false, false],
      [0, 0, 0],
    ]);
  });

  it('says whether optional content hides an annotation whose appearance is missing', () => {
    const missing: Array<{ readonly index: number; readonly hidden: boolean }> = [];
    const document = textPdf({
      pages: [{ ...page(''), entries: '/Annots[20 0 R 21 0 R]' }],
      objects: [
        ...GROUPS,
        { number: 20, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 11 0 R>>' },
        { number: 21, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 10 0 R>>' },
      ],
      catalog: CATALOG,
    });
    const options: InterpretOptions = {
      annotations: 'printable',
      missingAppearance: ({ index, hidden }) => {
        missing.push({ index, hidden });
      },
    };
    interpretPage(document, 0, { ...options, optionalContent: new OptionalContent(document) });
    interpretPage(document, 0, options);
    expect(missing).toStrictEqual([
      { index: 0, hidden: true },
      { index: 1, hidden: false },
      { index: 0, hidden: false },
      { index: 1, hidden: false },
    ]);
  });

  it('draws the group of a soft mask visible wherever the mask is set, hidden only by its own marked content', () => {
    // 8.11.3.1 applies graphics state set in hidden content, and the mask is graphics state; the group's own hidden sequence still hides its paint.
    const group = form(30, '/Group<</S/Transparency/CS/DeviceGray>>', `/OC /Off BDC ${FILL} EMC ${FILL}`);
    const result = run(page(`/OC /Off BDC /Mask gs EMC ${FILL}`, '/ExtGState<</Mask<</SMask<</S/Luminosity/G 30 0 R>>>>>>'), [group]);
    expect([paintsOf(result), result.paints.at(-1)?.state.softMask?.group]).toStrictEqual([
      ['fill:soft-mask:hidden', 'fill:soft-mask:shown', 'fill:page:shown'],
      { kind: 'reference', objectNumber: 30, generation: 0 },
    ]);
  });

  it('hides the cell of a tiling pattern that a hidden paint draws, and marks its selections skippable', () => {
    const cell: TestObject = {
      number: 30,
      body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', `1 0 0 rg 0 0 5 5 re f`),
    };
    const result = run(page(`/Pattern cs /P scn /OC /Off BDC ${FILL} EMC ${FILL}`, '/Pattern<</P 30 0 R>>'), [cell]);
    expect([paintsOf(result), result.selects.map(select => [select.context.sources.at(-1)?.kind, select.skippable])]).toStrictEqual([
      ['fill:page:hidden', 'fill:tiling-pattern:hidden', 'fill:page:shown', 'fill:tiling-pattern:shown'],
      [
        ['page', false],
        ['tiling-pattern', true],
        ['tiling-pattern', false],
      ],
    ]);
  });

  it('hides the group of a soft mask set in a glyph procedure of hidden text', () => {
    // The mask affects only the procedure's paints, which are hidden, so the glyph is not seen.
    const font: TestObject = {
      number: 40,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 41 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</ExtGState<</M<</SMask<</S/Luminosity/G 30 0 R>>>>>>>>>>`,
    };
    const procedure: TestObject = { number: 41, body: streamBody('', `1000 0 d0 /M gs ${FILL}`) };
    const result = run(page('BT /T3 10 Tf /OC /Off BDC (a) Tj EMC ET', '/Font<</T3 40 0 R>>'), [
      font,
      procedure,
      form(30, '/Group<</S/Transparency/CS/DeviceGray>>', `1 g ${FILL}`),
    ]);
    expect([paintsOf(result), result.glyphs.map(glyph => [glyph.paints, glyph.visiblePaints, glyph.seenPaints])]).toStrictEqual([
      ['text:page:hidden', 'fill:soft-mask:hidden', 'fill:type3-glyph:hidden'],
      [[1, 0, 0]],
    ]);
  });

  it('keeps the text objects of the stream that shows a glyph apart from those its procedure ends', () => {
    // A procedure starts outside any text object, so its stray ET does not make its own sequence cross one.
    const font: TestObject = {
      number: 40,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 41 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<${PROPERTIES}>>>>`,
    };
    const procedure: TestObject = { number: 41, body: streamBody('', `1000 0 d0 /OC /Off BDC ET ${FILL} EMC`) };
    const result = run(page('BT /T3 10 Tf (a) Tj ET', '/Font<</T3 40 0 R>>'), [font, procedure]);
    expect([paintsOf(result), codes(result)]).toStrictEqual([['text:page:shown', 'fill:type3-glyph:hidden'], []]);
  });

  it('hides the procedure of hidden Type 3 text, and counts the visible paints of each glyph', () => {
    const font: TestObject = {
      number: 40,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 41 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<${PROPERTIES}>>>>`,
    };
    const procedure: TestObject = { number: 41, body: streamBody('', `1000 0 d0 1 0 0 rg /OC /Off BDC ${FILL} EMC ${FILL}`) };
    const result = run(page('BT /T3 10 Tf (a) Tj /OC /Off BDC (a) Tj EMC ET', '/Font<</T3 40 0 R>>'), [font, procedure]);
    expect([
      result.texts.map(text => text.hidden),
      paintsOf(result),
      result.glyphs.map(glyph => [glyph.paints, glyph.visiblePaints, glyph.seenPaints]),
      result.selects.map(select => select.skippable),
    ]).toStrictEqual([
      [false, true],
      ['text:page:shown', 'fill:type3-glyph:hidden', 'fill:type3-glyph:shown', 'text:page:hidden', 'fill:type3-glyph:hidden', 'fill:type3-glyph:hidden'],
      [
        [2, 1, 1],
        [2, 0, 0],
      ],
      [false, true],
    ]);
  });
});

// A recorded value as its reference, or its kind; `absent` for a value recorded as undefined.
const shown = (value: PdfDirectObject | undefined): string => {
  if (value === undefined) {
    return 'absent';
  }
  return value.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)} R` : value.kind;
};

// The OC values the marked content open at a paint records, one for each sequence that has the field.
const marked = (paint: PaintEvent): Array<PdfDirectObject | undefined> =>
  paint.markedContent.flatMap(sequence => ('optionalContentValue' in sequence ? [sequence.optionalContentValue] : []));

// A 1 × 1 image XObject with the entries given.
const image = (number: number, entries: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1${entries}`, '\u0000'),
});

// A run's paints without what recording adds, and its result, as text.
const plain = ({ paints, result }: Run): string =>
  JSON.stringify([
    paints.map(paint => [
      paint.kind,
      paint.sequence,
      paint.hidden,
      paint.contested,
      paint.markedContent.map(sequence => [sequence.id, sequence.optionalContent, sequence.hiddenFrom, sequence.agreedFrom]),
    ]),
    result,
  ]);

describe('recording the optional content each paint is under', () => {
  // Group Design (object 13) is listed but of an intent the configuration does not use; membership dictionary 40 names On and the unlisted group, 41 names On in OCGs and Off in a valid VE, and 42 names On and Off under AllOff.
  const RECORDED_CATALOG = '/OCProperties<</OCGs[10 0 R 11 0 R 13 0 R]/D<</OFF[11 0 R]>>>>';
  const MEMBERSHIPS: ReadonlyArray<TestObject> = [
    { number: 13, body: '<</Type/OCG/Name(Design)/Intent/Design>>' },
    { number: 40, body: '<</Type/OCMD/OCGs[10 0 R 12 0 R]>>' },
    { number: 41, body: '<</Type/OCMD/OCGs[10 0 R]/VE[/Not 11 0 R]>>' },
    { number: 42, body: '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AllOff>>' },
  ];
  const NAMED = '/Properties<</On 10 0 R/Off 11 0 R/Design 13 0 R/Some 40 0 R/Ve 41 0 R/AllOff 42 0 R>>';

  // Each paint as its kind, the OC entries of what draws it, the OC values of its marked content, and the groups each of those values names by a reader of the default configuration.
  interface Recording {
    readonly document: ReturnType<typeof textPdf>;
    readonly paints: ReadonlyArray<PaintEvent>;
    readonly named: ReadonlyArray<string>;
  }

  // Interprets one page recording optional content, with optional content ignored or read under the default configuration.
  const recording = (
    mode: 'ignore' | 'default',
    content: string,
    objects: ReadonlyArray<TestObject> = [],
    { resources = '', entries = '', options = {} }: { resources?: string; entries?: string; options?: InterpretOptions } = {},
  ): Recording => {
    const document = textPdf({
      pages: [{ content, resources: `${NAMED}${resources}`, entries }],
      objects: [...GROUPS, ...MEMBERSHIPS, ...objects],
      catalog: RECORDED_CATALOG,
    });
    const paints: Array<PaintEvent> = [];
    const named: Array<string> = [];
    interpretPage(document, 0, {
      ...options,
      optionalContent: mode === 'ignore' ? 'ignore' : new OptionalContent(document),
      optionalContentRecording: 'record',
      paint: event => {
        paints.push(event);
      },
      optionalContentNamed: ({ value }) => {
        named.push(shown(value));
      },
    });
    return { document, paints, named };
  };

  // Each paint as its kind, the OC entries of what draws it, the OC values of its marked content, and the groups each of those values names by a reader of the default configuration.
  const recorded = (...args: Parameters<typeof recording>): Array<[string, Array<string>, Array<string>, Array<ReadonlyArray<string>>]> => {
    const { document, paints } = recording(...args);
    const groups = new OptionalContent(document);
    return paints.map(paint => {
      const values = [...(paint.optionalContentValues ?? []), ...marked(paint)];
      return [
        paint.kind,
        (paint.optionalContentValues ?? []).map(shown),
        marked(paint).map(shown),
        inOperation(() => values.map(value => groups.groupsOf(value))),
      ];
    });
  };

  const cell: TestObject = {
    number: 31,
    body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '1 0 0 rg 0 0 5 5 re f'),
  };

  describe.each(['ignore', 'default'] as const)('with optionalContent %s', mode => {
    it('records the value a named property list selects, and the groups it names', () => {
      expect(recorded(mode, `/OC /On BDC ${FILL} EMC /OC /Off BDC ${FILL} EMC`)).toStrictEqual([
        ['fill', [], ['10 0 R'], [['10 0']]],
        ['fill', [], ['11 0 R'], [['11 0']]],
      ]);
    });

    it('records the OC entry of a form for everything it draws', () => {
      expect(recorded(mode, `/F Do ${FILL}`, [form(20, '/OC 11 0 R', FILL)], { resources: '/XObject<</F 20 0 R>>' })).toStrictEqual([
        ['fill', ['11 0 R'], [], [['11 0']]],
        ['fill', [], [], []],
      ]);
    });

    it('records the OC entry of an image, and of an image mask for the cells of the pattern it paints with', () => {
      // 8.11.3.3 applies an image's OC entry to the image; the cell is drawn as part of the image mask's paint.
      const objects = [image(21, '/ColorSpace/DeviceGray/BitsPerComponent 8/OC 10 0 R'), image(22, '/ImageMask true/OC 11 0 R'), cell];
      expect(
        recorded(mode, '/Im Do /Pattern cs /P scn /Mask Do', objects, { resources: '/XObject<</Im 21 0 R/Mask 22 0 R>>/Pattern<</P 31 0 R>>' }),
      ).toStrictEqual([
        ['image', ['10 0 R'], [], [['10 0']]],
        ['image-mask', ['11 0 R'], [], [['11 0']]],
        ['fill', ['11 0 R'], [], [['11 0']]],
      ]);
    });

    it('records the OC entry of an annotation for its appearance, apart from the marked content the page leaves open', () => {
      const objects = [annotation(22, '/OC 11 0 R'), form(30, '', FILL)];
      expect(recorded(mode, '/OC /On BDC', objects, { entries: '/Annots[22 0 R]', options: { annotations: 'printable' } })).toStrictEqual([
        ['fill', ['11 0 R'], [], [['11 0']]],
      ]);
    });

    it('records the OC entries of a form within a form outermost first, beside the marked content around and inside them', () => {
      const outer: TestObject = {
        number: 20,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 42 0 R/Resources<</XObject<</G 23 0 R>>>>`, '/G Do'),
      };
      const inner: TestObject = {
        number: 23,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 41 0 R/Resources<<${NAMED}>>`, `/OC /Off BDC ${FILL} EMC`),
      };
      expect(recorded(mode, '/OC /On BDC /F Do EMC', [outer, inner], { resources: '/XObject<</F 20 0 R>>' })).toStrictEqual([
        ['fill', ['42 0 R', '41 0 R'], ['10 0 R', '11 0 R'], [['10 0', '11 0'], ['11 0'], ['10 0'], ['11 0']]],
      ]);
    });

    it.each([
      // Table 99: P applies to the OCGs entries that have an effect, and the unlisted group has none (8.11.2.3).
      ['OCGs alone, one of them unlisted', 'Some', ['40 0 R'], [['10 0']]],
      // Table 99, NOTE 2: a valid VE is used in preference to OCGs, so On, which only OCGs names, takes no part.
      ['both OCGs and a valid VE naming another group', 'Ve', ['41 0 R'], [['11 0']]],
      // Whether a group's state shows or hides the content does not matter.
      ['the AllOff policy', 'AllOff', ['42 0 R'], [['10 0', '11 0']]],
      // 8.11.2.3: a group whose intents the configuration does not use has no effect.
      ['a group of an intent the configuration does not use', 'Design', ['13 0 R'], [[]]],
    ])('records a membership through %s and names its groups with an effect', (_name, name, values, groups) => {
      expect(recorded(mode, `/OC /${name} BDC ${FILL} EMC`)).toStrictEqual([['fill', [], values, groups]]);
    });

    it('reports each value the content reaches where it reaches it, with nothing painted under it too', () => {
      // An empty sequence, a form and an annotation appearance that paint nothing, and an image, in that order; the inline property list reaches none.
      const objects = [
        form(20, '/OC 11 0 R', ''),
        image(21, '/ColorSpace/DeviceGray/BitsPerComponent 8/OC 41 0 R'),
        annotation(22, '/OC 42 0 R'),
        form(30, '', ''),
      ];
      const result = recording(mode, '/OC /On BDC EMC /F Do /OC /Design BDC /Im Do EMC /OC <</Type/OCG/Name(Inline)>> BDC EMC', objects, {
        resources: '/XObject<</F 20 0 R/Im 21 0 R>>',
        entries: '/Annots[22 0 R]',
        options: { annotations: 'printable' },
      });
      expect([result.named, result.paints.map(paint => paint.kind)]).toStrictEqual([['10 0 R', '11 0 R', '13 0 R', '41 0 R', '42 0 R'], ['image']]);
    });

    it('records how many OC entries of the streams drawing a sequence enclose it, only those of the streams around the one it opened in', () => {
      // Form F, under Off, opens Off and draws form G, which has no OC entry and opens On: On on the page lies outside F's entry, Off and the On in G inside it.
      const outer: TestObject = {
        number: 20,
        body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 11 0 R/Resources<<${NAMED}/XObject<</G 23 0 R>>>>`, '/OC /Off BDC /G Do EMC'),
      };
      const inner = form(23, '', `/OC /On BDC ${FILL} EMC`);
      const { paints } = recording(mode, `/OC /On BDC ${FILL} /F Do EMC`, [outer, inner], { resources: '/XObject<</F 20 0 R>>' });
      expect(
        paints.map(paint => [
          paint.optionalContentValues?.map(shown),
          paint.markedContent.map(sequence => [shown(sequence.optionalContentValue), sequence.optionalContentDepth]),
        ]),
      ).toStrictEqual([
        [[], [['10 0 R', 0]]],
        [
          ['11 0 R'],
          [
            ['10 0 R', 0],
            ['11 0 R', 1],
            ['10 0 R', 1],
          ],
        ],
      ]);
    });

    it('records the OC entry of an annotation whose appearance is missing on its report, and nothing unless recording', () => {
      const document = textPdf({
        pages: [{ content: '', resources: NAMED, entries: '/Annots[22 0 R 24 0 R]' }],
        objects: [
          ...GROUPS,
          { number: 22, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 11 0 R>>' },
          { number: 24, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4>>' },
        ],
        catalog: RECORDED_CATALOG,
      });
      const reports = (recordingMode: 'off' | 'record'): Array<[number, boolean, string]> => {
        const seen: Array<[number, boolean, string]> = [];
        interpretPage(document, 0, {
          optionalContent: mode === 'ignore' ? 'ignore' : new OptionalContent(document),
          optionalContentRecording: recordingMode,
          annotations: 'printable',
          missingAppearance: event => {
            seen.push([event.index, 'optionalContentValue' in event, shown(event.optionalContentValue)]);
          },
        });
        return seen;
      };
      expect([reports('record'), reports('off')]).toStrictEqual([
        [
          [0, true, '11 0 R'],
          [1, false, 'absent'],
        ],
        [
          [0, false, 'absent'],
          [1, false, 'absent'],
        ],
      ]);
    });

    it('records nothing for an inline property list, which is not optional content', () => {
      // 8.11.3.2: the property list "shall be a named resource listed in the Properties subdictionary".
      expect(recorded(mode, `/OC <</Type/OCG/Name(Inline)>> BDC ${FILL} EMC /Span /On BDC ${FILL} EMC`)).toStrictEqual([
        ['fill', [], [], []],
        ['fill', [], [], []],
      ]);
    });
  });

  it('reports no value unless recording, and refuses the report with forms once-per-state', () => {
    const named: Array<PdfDirectObject> = [];
    const document = textPdf({ pages: [page(`/OC /On BDC ${FILL} EMC`)], objects: GROUPS, catalog: CATALOG });
    const options: InterpretOptions = {
      optionalContentNamed: ({ value }) => {
        named.push(value);
      },
    };
    interpretPage(document, 0, options);
    interpretPage(document, 0, { ...options, optionalContentRecording: 'off', optionalContent: new OptionalContent(document) });
    expect(named).toStrictEqual([]);
    expect(() => interpretPage(document, 0, { ...options, optionalContentRecording: 'record', forms: 'once-per-state' })).toThrow(InvalidArgumentError);
  });

  it('records nothing unless asked, and changes no event, warning or completeness when it records', () => {
    const outer: TestObject = {
      number: 20,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 42 0 R/Resources<<${NAMED}>>`, `/OC /Ve BDC ${FILL} EMC /OC /Off BDC ${FILL} EMC`),
    };
    const objects = [...MEMBERSHIPS, outer, image(21, '/ColorSpace/DeviceGray/BitsPerComponent 8/OC 12 0 R')];
    const content = `/OC /On BDC /F Do EMC /Im Do /OC /Design BDC ${FILL} EMC`;
    const runWith = (options: InterpretOptions): Run =>
      run({ content, resources: `${NAMED}/XObject<</F 20 0 R/Im 21 0 R>>` }, objects, options, true, RECORDED_CATALOG);
    const runs = [runWith({}), runWith({ optionalContentRecording: 'off' }), runWith({ optionalContentRecording: 'record' })];
    expect(
      runs.map(result =>
        result.paints.map(paint => [
          'optionalContentValues' in paint,
          paint.markedContent.map(sequence => ['optionalContentValue' in sequence, 'optionalContentDepth' in sequence]),
        ]),
      ),
    ).toStrictEqual([
      [
        [
          false,
          [
            [false, false],
            [false, false],
          ],
        ],
        [
          false,
          [
            [false, false],
            [false, false],
          ],
        ],
        [false, []],
        [false, [[false, false]]],
      ],
      [
        [
          false,
          [
            [false, false],
            [false, false],
          ],
        ],
        [
          false,
          [
            [false, false],
            [false, false],
          ],
        ],
        [false, []],
        [false, [[false, false]]],
      ],
      [
        [
          true,
          [
            [true, true],
            [true, true],
          ],
        ],
        [
          true,
          [
            [true, true],
            [true, true],
          ],
        ],
        [true, []],
        [true, [[true, true]]],
      ],
    ]);
    expect(runs.map(plain)).toStrictEqual([plain(runWith({})), plain(runWith({})), plain(runWith({}))]);
    expect(runs.map(codes)).toStrictEqual([['optional-content'], ['optional-content'], ['optional-content']]);
  });
});
