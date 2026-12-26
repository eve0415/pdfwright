import type { FontModel } from '../font/fontModel.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { FontSelection } from './fontSelections.ts';
import type { InterpretOptions } from './interpretOptions.ts';

import { describe, expect, it, vi } from 'vitest';

import { MAX_FONT_CACHE_BYTES } from '../font/boundedFonts.ts';
import { FontCache } from '../font/fontCache.ts';
import { fontDocument } from '../font/testing/fontDocument.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { FontSelections, MAX_HELD_FONT_BYTES } from './fontSelections.ts';
import { interpretPage as interpretPageRaw } from './interpreter.ts';

const interpretPage = inOperationOf(interpretPageRaw);

const MIB = 1024 * 1024;

// Simple fonts, objects 10 to 12, and font 20, which counts more than the cache keeps, so that loading it drops every other font with a record of it.
const FONT_OBJECTS: ReadonlyArray<TestObject> = [
  ...[10, 11, 12].map(number => ({ number, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' })),
  { number: 20, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'[]'.repeat(Math.ceil(MAX_FONT_CACHE_BYTES / 296))}]>>` },
];

// Models of fonts 10 to 12, and of font 10 read again after font 20 dropped it, from one cache.
const loaded = (): { readonly models: readonly [FontModel, FontModel, FontModel]; readonly again: FontModel } =>
  inOperation(() => {
    const cache = new FontCache(fontDocument(FONT_OBJECTS), undefined, 'least-recently-used');
    const load = (number: number): FontModel => cache.font(pdfReference(number, 0), `${String(number)}.0`);
    const models = [load(10), load(11), load(12)] as const;
    load(20);
    return { models, again: load(10) };
  });

// The selection of a model, held by `holders` state slots.
const held = (selections: FontSelections, model: FontModel, holders = 1): FontSelection => {
  const selection = selections.of(model, 0);
  for (let index = 0; index < holders; index++) {
    selections.addHolder(selection);
  }
  return selection;
};

// Which of the selections keep their models, and the bytes the reserve counts.
const kept = (selections: FontSelections, all: ReadonlyArray<FontSelection>): [ReadonlyArray<boolean>, number] => [
  all.map(selection => selection.model !== undefined),
  selections.reservedBytes,
];

describe('FontSelections', () => {
  it('keeps 16 MiB of dropped models that states hold', () => {
    expect(MAX_HELD_FONT_BYTES).toBe(16 * MIB);
  });

  it('keeps every dropped model that states hold up to the bound, and past it releases the oldest first, only as many as it must', () => {
    const { models } = loaded();
    const atBound = new FontSelections();
    const atBoundAll = models.map(model => held(atBound, model));
    atBound.dropped(models[0], 4 * MIB);
    atBound.dropped(models[1], 6 * MIB);
    atBound.dropped(models[2], 6 * MIB);
    const past = new FontSelections();
    const pastAll = models.map(model => held(past, model));
    past.dropped(models[0], 4 * MIB);
    past.dropped(models[1], 6 * MIB);
    past.dropped(models[2], 6 * MIB + 1);
    expect([kept(atBound, atBoundAll), kept(past, pastAll)]).toStrictEqual([
      [[true, true, true], 16 * MIB],
      [[false, true, true], 12 * MIB + 1],
    ]);
  });

  it('keeps a model that counts more than the bound alone, until the next model dropped', () => {
    const { models } = loaded();
    const selections = new FontSelections();
    const all = models.map(model => held(selections, model));
    const [first, second, third] = models;
    selections.dropped(first, MIB);
    selections.dropped(second, 17 * MIB);
    const alone = kept(selections, all);
    selections.dropped(third, MIB);
    expect([alone, kept(selections, all)]).toStrictEqual([
      [[false, true, true], 17 * MIB],
      [[false, false, true], MIB],
    ]);
  });

  it('releases a dropped model when the last state holding its selection stops holding it', () => {
    const { models } = loaded();
    const [model] = models;
    const selections = new FontSelections();
    const selection = held(selections, model, 2);
    selections.dropped(model, MIB);
    selections.removeHolder(selection);
    const once = kept(selections, [selection]);
    selections.removeHolder(selection);
    expect([once, kept(selections, [selection]), selection.holders]).toStrictEqual([[[true], MIB], [[false], 0], 0]);
  });

  it('keeps no dropped model that no state holds, which then takes nothing from the bound', () => {
    const { models } = loaded();
    const [first, second] = models;
    const selections = new FontSelections();
    const unheld = held(selections, first, 0);
    const holding = held(selections, second);
    selections.dropped(first, MIB);
    selections.dropped(second, 16 * MIB);
    expect(kept(selections, [unheld, holding])).toStrictEqual([[false, true], 16 * MIB]);
  });

  it('gives a released selection a new identity for the draws made in it, and keeps the old one while the model is kept', () => {
    const { models } = loaded();
    const [first, second] = models;
    const selections = new FontSelections();
    const selection = held(selections, first);
    held(selections, second);
    selections.dropped(first, 10 * MIB);
    const reserved = selection.drawnAs;
    selections.dropped(second, 10 * MIB);
    expect([reserved === first.identity, selection.drawnAs === first.identity, typeof selection.drawnAs]).toStrictEqual([true, false, 'object']);
  });

  it('takes a model read again as a released selection only when it is the same font with no selection of its own', () => {
    const { models, again } = loaded();
    const [first, second] = models;
    const released = (): [FontSelections, FontSelection] => {
      const selections = new FontSelections();
      const selection = held(selections, first);
      held(selections, second);
      selections.dropped(first, 10 * MIB);
      selections.dropped(second, 10 * MIB);
      return [selections, selection];
    };
    const [other, otherSelection] = released();
    other.rebind(otherSelection, models[2]);
    const [owned, ownedSelection] = released();
    const own = owned.of(again, 0);
    owned.rebind(ownedSelection, again);
    const [same, sameSelection] = released();
    same.rebind(sameSelection, again);
    expect([
      again === first,
      again.identity === first.identity,
      otherSelection.model,
      ownedSelection.model,
      owned.of(again, 0) === own,
      sameSelection.model === again,
      same.of(again, 0) === sameSelection,
    ]).toStrictEqual([false, true, undefined, undefined, true, true, true]);
  });
});

describe('graphics state slots holding a selection', () => {
  // Helvetica fonts A, B and C, C as the Font entry of ExtGState G; Type 3 font T, whose procedure selects B; form Fm, which saves states and ends with two still saved; form Fp, which fills with pattern P, whose cell shows text in the font of the state that drew Fp.
  const objects: ReadonlyArray<TestObject> = [
    ...[10, 11, 12].map(number => ({ number, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' })),
    {
      number: 13,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 40 0 R>>/Encoding<</Differences[65/a]>>/FirstChar 65/LastChar 65/Widths[500]>>',
    },
    { number: 40, body: streamBody('', '500 0 d0 BT /B 1 Tf (A) Tj ET') },
    { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', 'q BT /B 1 Tf (A) Tj ET q') },
    { number: 31, body: streamBody('/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10', 'BT (A) Tj ET') },
    { number: 32, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', '/Pattern cs /P scn 0 0 10 10 re f') },
  ];
  const resources = '/Font<</A 10 0 R/B 11 0 R/T 13 0 R>>/ExtGState<</G<</Font[12 0 R 1]>>>>/XObject<</Fm 30 0 R/Fp 32 0 R>>/Pattern<</P 31 0 R>>';

  // At each text paint, the holders of every selection seen so far, by its font key, in the order they were first seen.
  const holdersAtTextPaints = (content: string, options: InterpretOptions = {}): ReadonlyArray<string> => {
    const seen: Array<FontSelection> = [];
    const counts: Array<string> = [];
    interpretPage(textPdf({ pages: [{ content, resources }], objects }), 0, {
      ...options,
      paint: event => {
        const selection = event.state.font?.selection;
        if (event.kind !== 'text' || selection === undefined) {
          return;
        }
        if (!seen.includes(selection)) {
          seen.push(selection);
        }
        counts.push(seen.map(({ key, holders }) => `${key}:${String(holders)}`).join(' '));
      },
    });
    return counts;
  };

  it('counts the current state, each saved state and each stream initial state holding a selection', () => {
    const content = [
      'BT /A 1 Tf (A) Tj ET',
      'q BT (A) Tj ET',
      'BT /B 1 Tf (A) Tj ET',
      'Q BT (A) Tj ET',
      'Q BT (A) Tj ET',
      '/Fm Do BT (A) Tj ET',
      '/G gs BT (A) Tj ET',
      'BT /X 1 Tf (A) Tj ET',
      'BT /A 1 Tf (A) Tj ET',
      'q /Fp Do Q BT (A) Tj ET',
      'BT /T 1 Tf (A) Tj ET',
    ].join(' ');
    expect(holdersAtTextPaints(content)).toStrictEqual([
      '10.0:1',
      '10.0:2',
      '10.0:1 11.0:1',
      '10.0:1 11.0:0',
      '10.0:1 11.0:0',
      '10.0:2 11.0:1',
      '10.0:1 11.0:0',
      '10.0:0 11.0:0 12.0:1',
      '10.0:1 11.0:0 12.0:0',
      '10.0:4 11.0:0 12.0:0',
      '10.0:1 11.0:0 12.0:0',
      '10.0:0 11.0:0 12.0:0 13.0:1',
      '10.0:0 11.0:1 12.0:0 13.0:1',
    ]);
  });
});

describe('a handler that stops after a state stops holding its font and before it selects the next', () => {
  it.each([
    { by: 'Tf', select: 'BT /B 1 Tf ET' },
    { by: 'gs', select: '/G gs' },
  ])('stops holding the font of the state it leaves once when it stops at $by', ({ select }) => {
    const objects: ReadonlyArray<TestObject> = [
      ...[10, 11].map(number => ({ number, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' })),
      { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', select) },
    ];
    let selection: FontSelection | undefined;
    const result = interpretPage(
      textPdf({
        pages: [{ content: 'BT /A 1 Tf (A) Tj ET /Fm Do', resources: '/Font<</A 10 0 R/B 11 0 R>>/ExtGState<</G<</Font[11 0 R 1]>>>>/XObject<</Fm 30 0 R>>' }],
        objects,
      }),
      0,
      {
        paint: event => {
          selection ??= event.state.font?.selection;
        },
        fontKey: key => (key === '11.0' ? 'stop' : undefined),
      },
    );
    // The page's state still holds A when the form's run ends.
    expect([result.stopped, selection?.key, selection?.holders]).toStrictEqual([true, '10.0', 1]);
  });
});

describe('models that graphics states keep', () => {
  it.each([false, true])('detaches the drop listener from a shared cache when interpretation ends (stopped: %s)', stop => {
    const document = textPdf({
      pages: [{ content: 'BT /A 1 Tf (A) Tj ET', resources: '/Font<</A 10 0 R>>' }],
      objects: FONT_OBJECTS,
    });
    const fonts = new FontCache(document, undefined, 'least-recently-used');
    using dropped = vi.spyOn(FontSelections.prototype, 'dropped');
    const result = interpretPage(document, 0, { fonts, paint: () => (stop ? 'stop' : undefined) });
    const released: Array<string> = [];
    fonts.onDrop(model => {
      released.push(model.key);
    });
    inOperation(() => fonts.font(pdfReference(20, 0), '20.0'));
    expect([result.stopped, released, dropped.mock.calls.map(([model]) => model.key)]).toStrictEqual([stop, ['10.0'], []]);
  });

  // Twenty fonts, each counting 0.3 of what the font cache keeps, selected in turn, each in a saved state of its own or all in one state.
  const FONT_COUNT = 20;
  const pad = Math.ceil((0.3 * MAX_FONT_CACHE_BYTES) / 296);
  const fontObjects: ReadonlyArray<TestObject> = Array.from({ length: FONT_COUNT }, (_, index) => ({
    number: 100 + index,
    body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'[]'.repeat(pad)}]>>`,
  }));
  const fontResources = `/Font<<${fontObjects.map(({ number }) => `/F${String(number)} ${String(number)} 0 R`).join('')}>>`;

  // The selections that keep their models at the last text paint, out of every selection made.
  const keptAtLastPaint = (saved: boolean): number => {
    const content = fontObjects.map(({ number }) => `${saved ? 'q ' : ''}BT /F${String(number)} 1 Tf (A) Tj ET`).join(' ');
    const seen = new Set<FontSelection>();
    let kept = 0;
    interpretPage(textPdf({ pages: [{ content, resources: fontResources }], objects: fontObjects }), 0, {
      paint: event => {
        const selection = event.state.font?.selection;
        if (selection !== undefined) {
          seen.add(selection);
          kept = [...seen].filter(each => each.model !== undefined).length;
        }
      },
    });
    return kept;
  };

  it('keeps the models the cache keeps and those of at most 16 MiB the reserve keeps, however many saved states select fonts', () => {
    expect([keptAtLastPaint(true), keptAtLastPaint(false)]).toStrictEqual([6, 3]);
  });
});

describe('FontSelections with a held count', () => {
  it('takes what the reserve counts once the oldest past the bound are released, gives back what a released selection held, and everything at releaseHeld', () => {
    const { models } = loaded();
    const [first, second, third] = models;
    const taken = new HeldBytes().account('The content interpretation');
    const selections = new FontSelections(taken);
    const all = models.map(model => held(selections, model));
    const steps: Array<[number, number]> = [];
    const step = (): void => {
      steps.push([selections.reservedBytes, taken.rawBytes]);
    };
    selections.dropped(first, 4 * MIB);
    step();
    // 4 + 6 + 7 MiB pass the bound, so the first is released.
    selections.dropped(second, 6 * MIB);
    selections.dropped(third, 7 * MIB);
    step();
    selections.removeHolder(all[1]);
    step();
    selections.releaseHeld();
    step();
    expect(steps).toStrictEqual([
      [4 * MIB, 4 * MIB],
      [13 * MIB, 13 * MIB],
      [7 * MIB, 7 * MIB],
      [7 * MIB, 0],
    ]);
    expect(taken.peakBytes).toBe(13 * MIB);
  });
});

describe('FontSelections and its font cache on one held count', () => {
  it('counts a model the cache drops while a state selects it once, the cache giving it back before the reserve takes it', () => {
    const taken = new HeldBytes().account('The fonts');
    const selections = new FontSelections(taken);
    const steps = inOperation(() => {
      const cache = new FontCache(fontDocument(FONT_OBJECTS), undefined, 'least-recently-used', 'all', { kept: taken });
      const stop = cache.onDrop((model, bytes) => {
        selections.dropped(model, bytes);
      });
      const load = (number: number): FontModel => cache.font(pdfReference(number, 0), `${String(number)}.0`);
      held(selections, load(10));
      load(11);
      const before = taken.rawBytes;
      // Font 20 counts more than the cache keeps, so it drops fonts 10 and 11, keeping a record of each, and the reserve takes font 10, which a state selects.
      load(20);
      stop();
      const after = taken.rawBytes;
      cache.releaseHeld();
      return [before, after, selections.reservedBytes, taken.rawBytes];
    });
    selections.releaseHeld();
    // Fonts 10 and 11 count 4,891 bytes each, font 20 16,782,582 and a record 596. The peak is font 20 beside font 11, not yet dropped, the record of font 10 and font 10 in the reserve, once: 16,782,582 + 4,891 + 596 + 4,891.
    expect([...steps, taken.rawBytes, taken.peakBytes]).toStrictEqual([9782, 16_782_582 + 2 * 596 + 4891, 4891, 4891, 0, 16_792_960]);
  });
});
