import type { DocumentInternals } from '../document/documentInternals.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { InterpretControl, InterpretOptions, InterpretResult } from './interpretOptions.ts';

import { describe, expect, it } from 'vitest';

import { createInheritedCache } from '../document/loadedPage.ts';
import { FontCache } from '../font/fontCache.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage as interpretPageRaw } from './interpreter.ts';
import { OptionalContent } from './optionalContent.ts';

const interpretPage = inOperationOf(interpretPageRaw);

// Group Off (object 10) is off in the default configuration.
const CATALOG = '/OCProperties<</OCGs[10 0 R]/D<</OFF[10 0 R]>>>>';

const OBJECTS: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/OCG/Name(Off)>>' },
  { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[667]>>' },
  // A Type 3 font whose glyph a, a d0 glyph, fills two rectangles.
  {
    number: 102,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 103 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
  },
  { number: 103, body: streamBody('', '1000 0 d0 0 0 10 10 re f 20 0 10 10 re f') },
  // A coloured tiling pattern whose cell fills and strokes.
  {
    number: 104,
    body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '1 0 0 rg 0 0 5 5 re f 0 0 2 2 re S'),
  },
  { number: 105, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>', '0 0 1 1 re f 0 0 2 2 re f') },
  { number: 106, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 107 0 R>>>>' },
  { number: 107, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 g 0 0 10 10 re f') },
  // A printable annotation without an appearance.
  { number: 108, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4>>' },
  // A soft mask's group, which fills and shows text.
  {
    number: 109,
    body: streamBody(
      '/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Font<</F1 101 0 R>>>>',
      '0.5 g 0 0 10 10 re f BT /F1 10 Tf (A) Tj ET',
    ),
  },
];

const RESOURCES =
  '/Font<</F1 101 0 R/T3 102 0 R>>/Pattern<</P 104 0 R>>/XObject<</F 105 0 R>>/Properties<</Off 10 0 R>>/ExtGState<</M<</SMask<</S/Luminosity/G 109 0 R>>>>>>';

// Every kind of event: a selection, text whose paint draws pattern cells, a form, Type 3 glyphs, hidden content, a soft mask's group, a cover, an annotation and one without an appearance.
const CONTENT = [
  '/P BMC',
  'q /M gs 0 0 5 5 re f Q',
  '/Pattern cs /P scn BT /F1 10 Tf [(A) -100 (A)] TJ ET',
  '/F Do',
  '0 g BT /T3 10 Tf (aa) Tj ET',
  '/OC /Off BDC 0 0 1 1 re f EMC',
  '0 0 50 50 re f',
].join(' ');

const document = (): DocumentInternals =>
  textPdf({ pages: [{ content: CONTENT, resources: RESOURCES, entries: '/Annots[106 0 R 108 0 R]' }], objects: OBJECTS, catalog: CATALOG });

interface Caches {
  readonly fonts: FontCache;
  readonly inheritance: ReturnType<typeof createInheritedCache>;
  readonly optionalContent: OptionalContent;
}

const caches = (source: DocumentInternals): Caches => ({
  fonts: new FontCache(source, undefined, 'least-recently-used'),
  inheritance: createInheritedCache(),
  optionalContent: new OptionalContent(source),
});

interface Logged {
  readonly log: ReadonlyArray<string>;
  readonly result: InterpretResult;
}

// Interprets the page, logging every event, and stops at the event at position `stopAt` of the log.
const logged = (source: DocumentInternals, shared: Caches, stopAt = Number.POSITIVE_INFINITY): Logged => {
  const log: Array<string> = [];
  const note = (entry: string): InterpretControl => {
    log.push(entry);
    return log.length - 1 === stopAt ? 'stop' : undefined;
  };
  const options: InterpretOptions = {
    ...shared,
    annotations: 'printable',
    paint: event =>
      note(`paint ${String(event.sequence)} ${event.kind} ${event.context.sources.map(source => source.kind).join('/')}${event.hidden ? ' hidden' : ''}`),
    text: event => note(`text ${String(event.sequence)}`),
    select: event => note(`select ${String(event.sequence)} ${event.target}`),
    cover: event => note(`cover ${String(event.sequence)}`),
    drawn: event => note(`drawn ${String(event.paint)} ${String(event.paints)}`),
    glyph: event => note(`glyph ${String(event.text)} ${String(event.glyph)}`),
    missingAppearance: event => note(`missing ${String(event.sequence)} ${String(event.index)} ${event.reason}`),
    fontKey: key => note(`font ${key}`),
  };
  return { log, result: interpretPage(source, 0, options) };
};

describe('stopping interpretation', () => {
  it('stops at the event whose handler asks, counting the operation that made it and finishing nothing', () => {
    const source = textPdf({
      pages: [{ content: '/P BMC /F Do 0 0 3 3 re f', resources: RESOURCES, entries: '/Annots[106 0 R 108 0 R]' }],
      objects: OBJECTS,
      catalog: CATALOG,
    });
    const paints: Array<number> = [];
    const stopped = interpretPage(source, 0, {
      annotations: 'printable',
      paint: event => {
        paints.push(event.sequence);
        return 'stop';
      },
    });
    // BMC, Do and the form's re and f: the stop comes at the fourth operation; the open sequence is not reported, and no annotation is drawn.
    expect([paints, stopped]).toStrictEqual([[0], { complete: true, warnings: [], operations: 4, stopped: true }]);
    const whole = interpretPage(source, 0, { annotations: 'printable' });
    // The page's 4 operations and the form's 4, then the appearance's 3; the missing appearance and the open sequence are reported.
    expect([whole.operations, whole.stopped, whole.warnings.map(warning => warning.code)]).toStrictEqual([11, false, ['marked-content-unbalanced']]);
  });

  it('stops at any event of any handler and leaves the caches so that the page interprets again from the start', () => {
    const fresh = logged(document(), caches(document()));
    const source = document();
    const shared = caches(source);
    // A fresh document read whole gives every kind of event once at least.
    expect(new Set(fresh.log.map(entry => entry.split(' ')[0]))).toStrictEqual(
      new Set(['select', 'paint', 'drawn', 'text', 'glyph', 'cover', 'missing', 'font']),
    );
    expect([fresh.log.some(entry => entry.endsWith('hidden')), fresh.log.some(entry => entry.includes('soft-mask')), fresh.result.stopped]).toStrictEqual([
      true,
      true,
      false,
    ]);
    // A later stop has executed at least the operations of an earlier one, and no stop more than the whole page.
    const operations: Array<number> = [];
    for (const position of fresh.log.keys()) {
      const stopped = logged(source, shared, position);
      expect([stopped.log, stopped.result.stopped]).toStrictEqual([fresh.log.slice(0, position + 1), true]);
      operations.push(stopped.result.operations);
      expect(logged(source, shared)).toStrictEqual(fresh);
    }
    expect(operations).toStrictEqual(operations.toSorted((left, right) => left - right));
    expect(Math.max(...operations)).toBeLessThanOrEqual(fresh.result.operations);
  });

  it('stops inside a TJ, skipping its later strings, the cells of the stopping paint and the annotations', () => {
    const source = document();
    const fresh = logged(source, caches(source));
    const first = fresh.log.findIndex(entry => entry.endsWith(' text page'));
    const { log } = logged(source, caches(source), first);
    // The stop at the paint of the TJ's first string comes before the cell its pattern draws, that string's text event, the second string and the annotations.
    const after = fresh.log.slice(first + 1);
    // A whole run goes on with the cell's selection, fill, stroke and its drawn event, then the text event, and later the second string's paint.
    expect([
      log,
      after.slice(0, 6).map(entry => entry.split(' ')[0]),
      after.slice(0, 6).filter(entry => entry.endsWith('page/tiling-pattern')).length,
    ]).toStrictEqual([fresh.log.slice(0, first + 1), ['select', 'paint', 'paint', 'drawn', 'text', 'paint'], 2]);
    expect(after[5]).toMatch(/ text page$/u);
  });
});
