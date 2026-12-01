import type { DocumentInternals } from '../document/documentInternals.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { InterpretControl, InterpretOptions, InterpretResult } from './interpreter.ts';

import { describe, expect, it } from 'vitest';

import { createInheritedCache } from '../document/loadedPage.ts';
import { FontCache } from '../font/loadFont.ts';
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
];

const RESOURCES = '/Font<</F1 101 0 R/T3 102 0 R>>/Pattern<</P 104 0 R>>/XObject<</F 105 0 R>>/Properties<</Off 10 0 R>>';

// Every kind of event: a selection, text whose paint draws pattern cells, a form, Type 3 glyphs, hidden content, a cover, an annotation and one without an appearance.
const CONTENT = [
  '/P BMC',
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
  fonts: new FontCache(source, undefined),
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
    expect(new Set(fresh.log.map(entry => entry.split(' ')[0]))).toStrictEqual(new Set(['select', 'paint', 'drawn', 'text', 'glyph', 'cover', 'missing']));
    expect(fresh.log.some(entry => entry.endsWith('hidden'))).toBe(true);
    expect(fresh.result.stopped).toBe(false);
    for (const position of fresh.log.keys()) {
      const stopped = logged(source, shared, position);
      expect([stopped.log, stopped.result.stopped]).toStrictEqual([fresh.log.slice(0, position + 1), true]);
      expect(logged(source, shared)).toStrictEqual(fresh);
    }
  });

  it('stops inside a TJ, skipping its later strings, the cells of the stopping paint and the annotations', () => {
    const source = document();
    const { log } = logged(source, caches(source), 1);
    expect(log).toStrictEqual(['select 0 fill', 'paint 1 text page']);
  });
});
