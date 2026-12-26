import type { MissingAppearanceEvent } from '../../content/contentEvents.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it, vi } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { currentMeter } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdf, textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

import { MissingAppearances } from './missingAppearances.ts';

interface Spec {
  // The annotation dictionaries' entries, each numbered from 100 and listed in Annots in this order.
  readonly annotations: ReadonlyArray<string>;
  readonly catalog?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly options?: RenderPageOptions;
  readonly maxNesting?: number;
}

// The page box is 100 by 100 points, drawn at one pixel a point.
const render = ({ annotations, catalog = '', objects = [], options = {}, maxNesting }: Spec): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content: '', entries: `/CropBox[0 0 100 100]/Annots[${annotations.map((_, index) => `${String(100 + index)} 0 R`).join(' ')}]` }],
        objects: [...annotations.map((entries, index) => ({ number: 100 + index, body: `<</Type/Annot${entries}>>` })), ...objects],
        catalog,
      }),
      maxNesting === undefined ? {} : { maxNesting },
    ),
    0,
    { size: { kind: 'resolution', pixelsPerInch: 72 }, ...options },
  );

const SQUARE = '/Subtype/Square/Rect[10 10 90 90]/C[1 0 0]/IC[1 1 0]/F 4';
// A red appearance filling its 10 by 10 box, object 200.
const APPEARANCE: TestObject = { number: 200, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '1 0 0 rg 0 0 10 10 re f') };
const WIDGET = '/Subtype/Widget/FT/Tx/T(name)/Rect[10 10 20 20]/F 4/AP<</N 200 0 R>>';
const NEED_APPEARANCES = '/AcroForm<</Fields[100 0 R]/NeedAppearances true>>';

// A text field's widget with no appearance and no Rect, and the same with the appearance object 200 in a document that sets NeedAppearances.
const FIELD = '/Subtype/Widget/FT/Tx/T(name)/F 4';
const widget = (rect: string): Spec => ({ annotations: [`${FIELD}/Rect${rect}/AP<</N 200 0 R>>`], objects: [APPEARANCE], catalog: NEED_APPEARANCES });

// A widget drawn when printable annotations are, under F 36, which sets Print and NoView, or F 4, which sets Print alone.
const signature = (entries: string, objects: ReadonlyArray<TestObject> = [], catalog = ''): Spec => ({
  annotations: [`/Subtype/Widget/T(sig)/Rect[10 10 90 90]${entries}`],
  objects,
  catalog,
  options: { annotations: 'printable' },
});

const noAppearance = (detail: string): RenderedPage['warnings'][number] => ({ kind: 'annotation-not-drawn', detail, reason: 'no-normal-appearance' });

// An annotation without an appearance for each subtype listed, in order.
const ofSubtypes = (subtypes: ReadonlyArray<string>): Spec => ({ annotations: subtypes.map(subtype => `/Subtype/${subtype}/Rect[10 10 90 90]`) });
const EIGHT = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

const blank = (page: RenderedPage): boolean => page.rgba.every(value => value === 255);

// The number of pixels of the appearance's red.
const red = (page: RenderedPage): number => {
  let count = 0;
  for (let index = 0; index < page.rgba.length; index += 4) {
    if (page.rgba[index] === 255 && page.rgba[index + 1] === 0 && page.rgba[index + 2] === 0) {
      count++;
    }
  }
  return count;
};

describe('annotations whose normal appearance is not drawn', () => {
  describe('an annotation with no normal appearance', () => {
    it('draws nothing for a Square without AP and warns of it', () => {
      const page = render({ annotations: [SQUARE] });
      expect([blank(page), page.warnings]).toStrictEqual([
        true,
        [noAppearance('1 annotation (Square) has no normal appearance that can be drawn, and is not drawn')],
      ]);
    });

    it('draws the same Square given an appearance, with no warning', () => {
      const page = render({ annotations: [`${SQUARE}/AP<</N 200 0 R>>`], objects: [APPEARANCE] });
      expect([red(page), page.warnings]).toStrictEqual([6400, []]);
    });

    it('warns of an annotation whose appearance subdictionary has no state that AS selects', () => {
      const page = render({ annotations: [`${SQUARE}/AP<</N<</On 200 0 R>>>>/AS/Off`], objects: [APPEARANCE] });
      expect([blank(page), page.warnings]).toStrictEqual([
        true,
        [noAppearance('1 annotation (Square) has no normal appearance that can be drawn, and is not drawn')],
      ]);
    });

    it('warns of an annotation whose appearance cannot be decoded, beside the content-unreadable of the stream', () => {
      const page = render({
        annotations: [`${SQUARE}/AP<</N 200 0 R>>`],
        objects: [{ number: 200, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Filter/FlateDecode', 'garbage') }],
      });
      expect([blank(page), page.warnings]).toStrictEqual([
        true,
        [
          { kind: 'content-unreadable', detail: 'the appearance of annotation 0: the stream cannot be read: invalid zlib header', reason: 'stream-data' },
          noAppearance('1 annotation (Square) has no normal appearance that can be drawn, and is not drawn'),
        ],
      ]);
    });

    it('names an annotation with no Subtype', () => {
      const page = render({ annotations: ['/Rect[10 10 90 90]'] });
      expect(page.warnings).toStrictEqual([noAppearance('1 annotation (no Subtype) has no normal appearance that can be drawn, and is not drawn')]);
    });
  });

  describe('a widget in a document whose interactive form sets NeedAppearances', () => {
    it('draws the appearance it has and warns that none is constructed', () => {
      const page = render({ annotations: [WIDGET], catalog: NEED_APPEARANCES, objects: [APPEARANCE] });
      expect([red(page), page.warnings]).toStrictEqual([
        100,
        [
          {
            kind: 'annotation-not-drawn',
            detail:
              'the interactive form sets NeedAppearances, so 1 annotation (Widget) is drawn from the appearance it has, if any, rather than one constructed for its field',
            reason: 'need-appearances',
          },
        ],
      ]);
    });

    it('draws nothing for a widget with no appearance and gives one warning, for NeedAppearances', () => {
      const page = render({ annotations: ['/Subtype/Widget/FT/Tx/T(name)/Rect[10 10 20 20]/F 4'], catalog: NEED_APPEARANCES });
      expect([blank(page), page.warnings]).toStrictEqual([
        true,
        [
          {
            kind: 'annotation-not-drawn',
            detail:
              'the interactive form sets NeedAppearances, so 1 annotation (Widget) is drawn from the appearance it has, if any, rather than one constructed for its field',
            reason: 'need-appearances',
          },
        ],
      ]);
    });

    // Object 201 is an appearance whose filter cannot be decoded.
    const UNDECODABLE: TestObject = { number: 201, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Filter/FlateDecode', 'garbage') };
    const undecodableWarning = {
      kind: 'content-unreadable',
      detail: 'the appearance of annotation 0: the stream cannot be read: invalid zlib header',
      reason: 'stream-data',
    };

    it('warns of a widget whose appearance cannot be decoded as one with no normal appearance that can be drawn', () => {
      const page = render({
        annotations: ['/Subtype/Widget/FT/Tx/T(name)/Rect[10 10 20 20]/F 4/AP<</N 201 0 R>>'],
        catalog: NEED_APPEARANCES,
        objects: [UNDECODABLE],
      });
      expect([blank(page), page.warnings]).toStrictEqual([
        true,
        [undecodableWarning, noAppearance('1 annotation (Widget) has no normal appearance that can be drawn, and is not drawn')],
      ]);
    });

    it('gives no annotation warning for an invisible signature widget whose appearance cannot be decoded', () => {
      expect(render(signature('/FT/Sig/F 36/AP<</N 201 0 R>>', [UNDECODABLE], NEED_APPEARANCES)).warnings).toStrictEqual([undecodableWarning]);
    });

    it('gives no warning for the same widget when NeedAppearances is false', () => {
      const page = render({ annotations: [WIDGET], catalog: '/AcroForm<</Fields[100 0 R]/NeedAppearances false>>', objects: [APPEARANCE] });
      expect([red(page), page.warnings]).toStrictEqual([100, []]);
    });

    it('gives no warning for an annotation other than a widget with an appearance in that document', () => {
      const page = render({ annotations: [`${SQUARE}/AP<</N 200 0 R>>`], catalog: NEED_APPEARANCES, objects: [APPEARANCE] });
      expect([red(page), page.warnings]).toStrictEqual([6400, []]);
    });
  });

  describe('annotations that draw nothing without an appearance', () => {
    const LINK = '/Subtype/Link/Rect[10 10 90 90]/F 4';
    const linkWarning = noAppearance('1 annotation (Link) has no normal appearance that can be drawn, and is not drawn');

    it.each([
      ['a Border of width 0', '/Border[0 0 0]', []],
      ['a Border of width 1', '/Border[0 0 1]', [linkWarning]],
      ['no Border, which is [0 0 1] by default', '', [linkWarning]],
      ['a BS of width 0, which makes a Border of width 1 ignored', '/BS<</W 0>>/Border[0 0 1]', []],
      ['a BS with no width, which is 1 by default, beside a Border of width 0', '/BS<<>>/Border[0 0 0]', [linkWarning]],
      ['a BS of width 0.5', '/BS<</W 0.5>>', [linkWarning]],
    ])('warns of a Link without an appearance by whether its border is visible: %s', (_, entries, warnings) => {
      expect(render({ annotations: [`${LINK}${entries}`] }).warnings).toStrictEqual(warnings);
    });

    // Object 300 does not parse, so the entry that refers to it cannot be read.
    const UNPARSABLE: TestObject = { number: 300, body: '<</W 1' };

    it.each([
      ['its BS', '/BS 300 0 R'],
      ['the width in its BS', '/BS<</W 300 0 R>>'],
      ['its Border', '/Border 300 0 R'],
      ['the width in its Border', '/Border[0 0 300 0 R]'],
    ])('warns of a Link without an appearance as one with a border when %s cannot be read', (_, entries) => {
      expect(render({ annotations: [`${LINK}${entries}`], objects: [UNPARSABLE] }).warnings).toStrictEqual([linkWarning]);
    });

    // Each BS would make the Border of width 0 ignored, and give the border its default width 1, if it were present.
    it.each([
      ['a BS of null', '/BS null', []],
      ['a BS referring to null', '/BS 301 0 R', [{ number: 301, body: 'null' }]],
      ['a BS referring to no object', '/BS 302 0 R', []],
      ['a BS that cannot be read', '/BS 300 0 R', [UNPARSABLE]],
    ])('gives no warning for a Link with a Border of width 0 and %s, which is absent', (_, entries, objects) => {
      expect(render({ annotations: [`${LINK}${entries}/Border[0 0 0]`], objects }).warnings).toStrictEqual([]);
    });

    it('names an annotation whose Subtype cannot be read as one with no Subtype, beside the content-unreadable the content interpreter raises for it', () => {
      expect(render({ annotations: ['/Subtype 300 0 R/Rect[10 10 90 90]'], objects: [UNPARSABLE] }).warnings).toStrictEqual([
        { kind: 'content-unreadable', detail: 'an object cannot be read: a dictionary key must be a name' },
        noAppearance('1 annotation (no Subtype) has no normal appearance that can be drawn, and is not drawn'),
      ]);
    });

    // A Link whose BS holds arrays nested `depth` deep, in a document read with maxNesting 4: 3 deep nests 4 deep and is read, 4 deep nests 5 deep, past the limit.
    const nested = (depth: number): Spec => ({
      annotations: [`${LINK}/BS 300 0 R`],
      objects: [{ number: 300, body: `<</W 1/X ${'['.repeat(depth)}${']'.repeat(depth)}>>` }],
      maxNesting: 4,
    });

    it("ends the page when reading a Link's BS passes a limit of the document", () => {
      expect(render(nested(3)).warnings).toStrictEqual([linkWarning]);
      expect(() => render(nested(4))).toThrow(ResourceLimitError);
      expect(() => render(nested(4))).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    });

    it('gives no warning for a closed Popup', () => {
      expect(render({ annotations: ['/Subtype/Popup/Rect[10 10 90 90]/F 4/Open false'] }).warnings).toStrictEqual([]);
    });

    it.each([
      ['an empty C, which is transparent, beside a Border of width 1', '/C[]/Border[0 0 1]', []],
      ['a C of one component', '/C[0]', [linkWarning]],
      ['a C of three components', '/C[0 0 1]', [linkWarning]],
    ])('warns of a Link without an appearance by whether its border colour draws: %s', (_, entries, warnings) => {
      expect(render({ annotations: [`${LINK}${entries}`] }).warnings).toStrictEqual(warnings);
    });

    const widgetWarning = noAppearance('1 annotation (Widget) has no normal appearance that can be drawn, and is not drawn');

    it.each([
      ['no width', '/Rect[10 10 10 20]', []],
      ['no height', '/Rect[10 20 20 20]', []],
      ['an area', '/Rect[10 10 20 20]', [widgetWarning]],
    ])('warns of a widget without an appearance by whether its Rect has %s', (_, entries, warnings) => {
      expect(render({ annotations: [`${FIELD}${entries}`] }).warnings).toStrictEqual(warnings);
    });

    it('gives no warning for a widget with an empty Rect whose appearance NeedAppearances would construct, and warns of one with an area', () => {
      expect([render(widget('[10 10 20 10]')).warnings, render(widget('[10 10 20 20]')).warnings]).toStrictEqual([
        [],
        [
          {
            kind: 'annotation-not-drawn',
            detail:
              'the interactive form sets NeedAppearances, so 1 annotation (Widget) is drawn from the appearance it has, if any, rather than one constructed for its field',
            reason: 'need-appearances',
          },
        ],
      ]);
    });

    it('warns of an annotation other than a widget without an appearance whose Rect is empty', () => {
      expect(render({ annotations: ['/Subtype/Square/Rect[10 10 10 20]/F 4'] }).warnings).toStrictEqual([
        noAppearance('1 annotation (Square) has no normal appearance that can be drawn, and is not drawn'),
      ]);
    });

    const SIG_PARENT: TestObject = { number: 300, body: '<</FT/Sig/T(signatures)>>' };

    it.each([
      ['FT Sig and NoView', signature('/FT/Sig/F 36'), []],
      ['FT Sig inherited from its parent field and NoView', signature('/Parent 300 0 R/F 36', [SIG_PARENT]), []],
      ['FT Sig, visible', signature('/FT/Sig/F 4'), [widgetWarning]],
      ['FT Tx and NoView', signature('/FT/Tx/F 36'), [widgetWarning]],
      ['FT a string (Sig) rather than a name, and NoView', signature('/FT(Sig)/F 36'), [widgetWarning]],
      ['its own FT Tx under a parent field of FT Sig, and NoView', signature('/FT/Tx/Parent 300 0 R/F 36', [SIG_PARENT]), [widgetWarning]],
      [
        'an FT referring to null under a parent field of FT Sig, and NoView',
        signature('/FT 303 0 R/Parent 300 0 R/F 36', [SIG_PARENT, { number: 303, body: 'null' }]),
        [],
      ],
      ['an FT referring to no object under a parent field of FT Sig, and NoView', signature('/FT 304 0 R/Parent 300 0 R/F 36', [SIG_PARENT]), []],
      [
        'an FT referring to Tx under a parent field of FT Sig, and NoView',
        signature('/FT 303 0 R/Parent 300 0 R/F 36', [SIG_PARENT, { number: 303, body: '/Tx' }]),
        [widgetWarning],
      ],
      [
        'no FT on a Parent chain that returns to itself, and NoView',
        signature('/Parent 301 0 R/F 36', [
          { number: 301, body: '<</Parent 302 0 R>>' },
          { number: 302, body: '<</Parent 301 0 R>>' },
        ]),
        [widgetWarning],
      ],
    ])('warns of a printed widget without an appearance by whether it is an invisible signature: %s', (_, spec, warnings) => {
      expect(render(spec).warnings).toStrictEqual(warnings);
    });

    const needAppearancesWarning = {
      kind: 'annotation-not-drawn',
      detail:
        'the interactive form sets NeedAppearances, so 1 annotation (Widget) is drawn from the appearance it has, if any, rather than one constructed for its field',
      reason: 'need-appearances',
    };

    it('warns of an invisible signature widget that NeedAppearances reports, since it has an appearance', () => {
      expect(render(signature('/FT/Sig/F 36/AP<</N 200 0 R>>', [APPEARANCE], NEED_APPEARANCES)).warnings).toStrictEqual([needAppearancesWarning]);
    });

    // The appearance subdictionaries hold object 200 under the state On, which AS selects or does not.
    it.each([
      ['FT Sig and NoView, with no AP', signature('/FT/Sig/F 36', [], NEED_APPEARANCES), []],
      [
        'FT Sig and NoView, with an N whose states AS does not select',
        signature('/FT/Sig/F 36/AS/Off/AP<</N<</On 200 0 R>>>>', [APPEARANCE], NEED_APPEARANCES),
        [],
      ],
      [
        'FT Sig and NoView, with the state AS selects',
        signature('/FT/Sig/F 36/AS/On/AP<</N<</On 200 0 R>>>>', [APPEARANCE], NEED_APPEARANCES),
        [needAppearancesWarning],
      ],
      [
        'FT Sig and NoView, with an appearance but a Rect of three numbers',
        {
          ...signature('/FT/Sig/F 36/AP<</N 200 0 R>>', [APPEARANCE], NEED_APPEARANCES),
          annotations: ['/Subtype/Widget/T(sig)/Rect[10 10 90]/FT/Sig/F 36/AP<</N 200 0 R>>'],
        },
        [],
      ],
      ['FT Sig, visible, with no AP', signature('/FT/Sig/F 4', [], NEED_APPEARANCES), [needAppearancesWarning]],
      ['FT Tx and NoView, with no AP', signature('/FT/Tx/F 36', [], NEED_APPEARANCES), [needAppearancesWarning]],
    ])('warns of a widget that NeedAppearances reports by whether it is an invisible signature with no appearance to draw: %s', (_, spec, warnings) => {
      expect(render(spec).warnings).toStrictEqual(warnings);
    });
  });

  describe('one warning for each page and reason', () => {
    it('counts the annotations it reports and names each subtype once', () => {
      const page = render({
        annotations: [
          SQUARE,
          '/Subtype/Circle/Rect[10 10 90 90]/F 4',
          SQUARE,
          '/Subtype/Link/Rect[0 0 5 5]/Border[0 0 0]',
          '/Subtype/Popup/Rect[0 0 5 5]',
          WIDGET,
        ],
        catalog: '/AcroForm<</Fields[105 0 R]/NeedAppearances true>>',
        objects: [APPEARANCE],
      });
      expect(page.warnings).toStrictEqual([
        noAppearance('3 annotations (Square, Circle) have no normal appearance that can be drawn, and are not drawn'),
        {
          kind: 'annotation-not-drawn',
          detail:
            'the interactive form sets NeedAppearances, so 1 annotation (Widget) is drawn from the appearance it has, if any, rather than one constructed for its field',
          reason: 'need-appearances',
        },
      ]);
    });

    it('names eight subtypes and counts the annotations of the others, an annotation of a named subtype among them named', () => {
      expect([
        render(ofSubtypes(EIGHT)).warnings,
        render(ofSubtypes([...EIGHT, 'I'])).warnings,
        render(ofSubtypes([...EIGHT, 'I', 'I', 'J', 'A'])).warnings,
      ]).toStrictEqual([
        [noAppearance('8 annotations (A, B, C, D, E, F, G, H) have no normal appearance that can be drawn, and are not drawn')],
        [
          noAppearance(
            '9 annotations (A, B, C, D, E, F, G, H and 1 annotation of another subtype) have no normal appearance that can be drawn, and are not drawn',
          ),
        ],
        [
          noAppearance(
            '12 annotations (A, B, C, D, E, F, G, H and 3 annotations of other subtypes) have no normal appearance that can be drawn, and are not drawn',
          ),
        ],
      ]);
    });
  });

  describe('annotations the options or optional content do not show', () => {
    // An optional content group that the default configuration turns off, object 300.
    const OFF = { catalog: '/OCProperties<</OCGs[300 0 R]/D<</OFF[300 0 R]>>>>', objects: [{ number: 300, body: '<</Type/OCG/Name(off)>>' }] };

    it('gives no warning for an annotation optional content hides', () => {
      expect(render({ annotations: [`${SQUARE}/OC 300 0 R`], ...OFF }).warnings).toStrictEqual([]);
    });

    it('warns of the same annotation when optional content is ignored', () => {
      const page = render({ annotations: [`${SQUARE}/OC 300 0 R`], ...OFF, options: { optionalContent: 'ignore' } });
      expect(page.warnings).toStrictEqual([noAppearance('1 annotation (Square) has no normal appearance that can be drawn, and is not drawn')]);
    });

    it('gives no warning for an annotation that does not print when printable annotations are drawn, and none when annotations are not drawn', () => {
      const square = '/Subtype/Square/Rect[10 10 90 90]/F 0';
      expect([
        render({ annotations: [square], options: { annotations: 'printable' } }).warnings,
        render({ annotations: [SQUARE], options: { annotations: 'none' } }).warnings,
      ]).toStrictEqual([[], []]);
    });
  });
});

// Parent fields numbered from `first`, each the parent of the one before, the last holding `last` and no Parent.
const chain = (first: number, length: number, last: string): Array<TestObject> =>
  Array.from({ length }, (_, index) => ({
    number: first + index,
    body: index === length - 1 ? `<<${last}>>` : `<</Parent ${String(first + index + 1)} 0 R>>`,
  }));

describe('the field types of widgets that share parent fields', () => {
  // Parent fields 400 to 409, each the parent of the one before, 409 of FT Sig; and 500 to 504, none with an FT. Widgets 0 and 2 enter the first chain at 400 and widget 1 at 405, widget 3 the second at 500 and widget 4 at 502; each widget is NoView and has no appearance.
  const parents = [400, 405, 400, 500, 502];
  const document = textPdf({
    pages: [{ content: '', entries: `/Annots[${parents.map((_, index) => `${String(100 + index)} 0 R`).join(' ')}]` }],
    objects: [
      ...parents.map((parent, index) => ({ number: 100 + index, body: `<</Type/Annot/Subtype/Widget/Rect[10 10 90 90]/F 36/Parent ${String(parent)} 0 R>>` })),
      ...chain(400, 10, '/FT/Sig'),
      ...chain(500, 5, '/T(none)'),
    ],
  });

  // The first chain is read once, 10 parents, by widget 0, and the second, 5 parents, by widget 3; every other widget enters at a parent already read. Read from scratch for each widget they would be 10 + 5 + 10 + 5 + 3 = 33.
  it('reads each parent field once, its field type found or not, and reports only the widgets that are not invisible signatures', () => {
    const appearances = new MissingAppearances(document, 0);
    inOperation(() => {
      for (const index of parents.keys()) {
        appearances.add({ index, printable: true, hidden: false, contested: false, reason: 'no-normal-appearance', sequence: index });
      }
    });
    expect({ read: appearances.parentsRead, warnings: appearances.warnings() }).toStrictEqual({
      read: 15,
      warnings: [{ reason: 'no-normal-appearance', detail: '2 annotations (Widget) have no normal appearance that can be drawn, and are not drawn' }],
    });
  });
});

// A widget the printable mode shows, NoView with no appearance, so that its field type is looked for, with `entries` beside.
const noViewWidget = (number: number, entries: string): TestObject => ({ number, body: `<</Type/Annot/Subtype/Widget/Rect[10 10 90 90]/F 36${entries}>>` });

const missing = (index: number): MissingAppearanceEvent => ({
  index,
  printable: true,
  hidden: false,
  contested: false,
  reason: 'no-normal-appearance',
  sequence: index,
});

describe('subtypes longer than a warning quotes', () => {
  it('counts subtypes alike in their first 256 bytes as one', () => {
    const alike = 'S'.repeat(256);
    const document = textPdf({
      pages: [{ content: '', entries: '/Annots[100 0 R 101 0 R 102 0 R]' }],
      objects: [`${alike}A`, `${alike}B`, 'S'.repeat(255)].map((subtype, index) => ({ number: 100 + index, body: `<</Subtype/${subtype}>>` })),
    });
    const appearances = new MissingAppearances(document, 0);
    inOperation(() => {
      for (const index of [0, 1, 2]) {
        appearances.add(missing(index));
      }
    });
    expect(appearances.warnings()).toStrictEqual([
      {
        reason: 'no-normal-appearance',
        detail: `3 annotations (${alike}, ${'S'.repeat(255)}) have no normal appearance that can be drawn, and are not drawn`,
      },
    ]);
  });

  it('decodes no more of a Subtype for forty annotations that refer to it than for two', () => {
    const subtype = 'S'.repeat(5000);
    // How many names of more than 256 bytes are decoded while a page of `count` entries naming one annotation is drawn, and the page's warnings.
    const drawn = (count: number): { readonly long: number; readonly warnings: RenderedPage['warnings'] } => {
      const document = loadDocument(
        textPdfBytes({
          pages: [{ content: '', entries: `/Annots[${'100 0 R '.repeat(count)}]` }],
          objects: [
            { number: 100, body: '<</Type/Annot/Subtype 101 0 R/Rect[10 10 90 90]>>' },
            { number: 101, body: `/${subtype}` },
          ],
        }),
      );
      using spell = vi.spyOn(String, 'fromCharCode');
      const { warnings } = renderPage(document, 0);
      return { long: spell.mock.calls.filter(bytes => bytes.length > 256).length, warnings };
    };
    const two = drawn(2);
    const forty = drawn(40);
    expect([two.warnings, forty.warnings]).toStrictEqual([
      [noAppearance(`2 annotations (${subtype}`.slice(0, 256))],
      [noAppearance(`40 annotations (${subtype}`.slice(0, 256))],
    ]);
    expect(forty.long).toBe(two.long);
  });
});

// The processed bytes a render charges for a page of `count` entries naming one annotation whose AS and the one state of its N are the name `state`.
const stateSpent = (state: string, count: number, entries = '', catalog = ''): number => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: '', entries: `/CropBox[0 0 100 100]/Annots[${'100 0 R '.repeat(count)}]` }],
      objects: [
        { number: 100, body: `<</Type/Annot/Rect[10 10 90 90]${entries}/AS 101 0 R/AP<</N 102 0 R>>>>` },
        { number: 101, body: `/${state}` },
        { number: 102, body: `<</${state} 200 0 R>>` },
        APPEARANCE,
      ],
      catalog,
    }),
  );
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }));
  return budget.processedBytes.spent;
};

describe('an appearance state that many annotations refer to', () => {
  // The interpreter looks the state up once for each annotation, and under NeedAppearances a widget's missing appearance is looked up again to say whether it could be drawn.
  it.each([
    { annotation: 'an annotation drawn', entries: '/Subtype/Square', catalog: '', lookups: 1 },
    { annotation: 'a widget under NeedAppearances', entries: '/Subtype/Widget/FT/Tx', catalog: '/AcroForm<</NeedAppearances true>>', lookups: 2 },
  ])('charges the bytes of its name at each lookup, for $annotation', ({ entries, catalog, lookups }) => {
    const more = (length: number): number => {
      const state = 'S'.repeat(length);
      return stateSpent(state, 40, entries, catalog) - stateSpent(state, 2, entries, catalog);
    };
    expect(more(5000) - more(2)).toBe(38 * lookups * 4998);
  });
});

describe('the field types kept for parent fields', () => {
  // Widgets 0 to 1,024 each have their own parent field, objects 2,000 to 3,024, of FT Tx; widget 1,025 has the parent of widget 1,023, the 1,024th parent read, and widget 1,026 the parent of widget 1,024, the 1,025th.
  const parents = [...Array.from({ length: 1025 }, (_, index) => 2000 + index), 3023, 3024];
  const document = textPdf({
    pages: [{ content: '', entries: `/Annots[${parents.map((_, index) => `${String(100 + index)} 0 R`).join(' ')}]` }],
    objects: [
      ...parents.map((parent, index) => noViewWidget(100 + index, `/Parent ${String(parent)} 0 R`)),
      ...Array.from({ length: 1025 }, (_, index) => ({ number: 2000 + index, body: '<</FT/Tx>>' })),
    ],
  });

  it('keeps the field types of 1,024 parent fields, and reads a parent past them again for each widget that has it', () => {
    const appearances = new MissingAppearances(document, 0);
    const reads = inOperation(() =>
      parents.map((_, index) => {
        appearances.add(missing(index));
        return appearances.parentsRead;
      }),
    );
    expect(reads.slice(1023)).toStrictEqual([1024, 1025, 1025, 1026]);
  });
});

describe('the charge for a Parent chain', () => {
  // Widget 0's parent field is a direct dictionary of FT Sig, one step; widget 1's chain is three direct dictionaries with no FT, three steps; widget 2's parent is object 300, of FT Sig, whose field type is kept once read.
  const document = textPdf({
    pages: [{ content: '', entries: '/Annots[100 0 R 101 0 R 102 0 R]' }],
    objects: [
      noViewWidget(100, '/Parent<</FT/Sig>>'),
      noViewWidget(101, '/Parent<</Parent<</Parent<</T(top)>>>>>>'),
      noViewWidget(102, '/Parent 300 0 R'),
      { number: 300, body: '<</FT/Sig>>' },
    ],
  });

  // Each widget is added once to parse its objects, and the charge of adding it again is measured.
  it('charges 16 bytes for each parent field walked, and nothing for a parent whose field type is kept', () => {
    const appearances = new MissingAppearances(document, 0);
    const charges = inOperation(() =>
      [0, 1, 2].map(index => {
        appearances.add(missing(index));
        const before = currentMeter().used;
        appearances.add(missing(index));
        return currentMeter().used - before;
      }),
    );
    expect(charges).toStrictEqual([16, 48, 0]);
  });
});

describe('the field types kept for parent fields under a scaled keptStateScaleBytes', () => {
  // At keptStateScaleBytes 4,194,304, 2^25 / 8, the field types of 128 parent fields are kept (1,024 / 8). Widgets 0 to 128 each have their own parent field, objects 2,000 to 2,128; widget 129 has the parent of widget 127, the 128th parent read, and widget 130 the parent of widget 128, the 129th.
  const parents = [...Array.from({ length: 129 }, (_, index) => 2000 + index), 2127, 2128];
  const document = textPdf({
    pages: [{ content: '', entries: `/Annots[${parents.map((_, index) => `${String(100 + index)} 0 R`).join(' ')}]` }],
    objects: [
      ...parents.map((parent, index) => noViewWidget(100 + index, `/Parent ${String(parent)} 0 R`)),
      ...Array.from({ length: 129 }, (_, index) => ({ number: 2000 + index, body: '<</FT/Tx>>' })),
    ],
  });

  it('keeps the field types of the scaled count of parent fields, and reads a parent past them again for each widget that has it', () => {
    const appearances = new MissingAppearances(document, 0, 4_194_304);
    const reads = inOperation(() =>
      parents.map((_, index) => {
        appearances.add(missing(index));
        return appearances.parentsRead;
      }),
    );
    expect(reads.slice(127)).toStrictEqual([128, 129, 129, 130]);
  });
});
