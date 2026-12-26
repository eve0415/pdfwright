import type { LoadOptions } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { PagePaint, PaintWalk, WalkPaintsOptions } from './walkPaints.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { buildPdf, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { extractText } from '../text/extractText.ts';

import { walkPaints, walkPaintsHeld } from './walkPaints.ts';

// A bound no page here comes near, so that the ledger refuses nothing and its holders take through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'walkPaints' } as const;
// With no parsed object kept between reads, the document's caches count nothing, so a reservation is never made room for by dropping them, and the counted peak is where the call refuses.
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

// A Helvetica glyph and a fill in a Separation space whose tint transform is an indirect Type 2 function (ISO 32000-1:2008, 8.6.6.4), then `annotations` annotations without an appearance, each an indirect object read after the content, so that the numbers of the objects read grow last.
const annotated = (annotations: number): Uint8Array => {
  const numbers = Array.from({ length: annotations }, (_, at) => 110 + at);
  const objects: Array<TestObject> = [
    { number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    { number: 101, body: '[/Separation/Spot/DeviceCMYK 102 0 R]' },
    { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0.5 0 0]/N 1>>' },
    ...numbers.map(number => ({ number, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4>>' })),
  ];
  return textPdfBytes({
    pages: [
      {
        content: 'BT /F1 10 Tf 1 1 Td (a) Tj ET /CS0 cs 0.3 scn 0 0 10 10 re f',
        resources: '/Font<</F1 100 0 R>>/ColorSpace<</CS0 101 0 R>>',
        entries: `/Annots[${numbers.map(number => `${String(number)} 0 R`).join(' ')}]`,
      },
    ],
    objects,
  });
};

// A fill in a Separation space whose tint transform is a sampled function of `size` samples of 8 bits (ISO 32000-1:2008, 7.10.2) over 20,000 bytes of data, each the low byte of its index, hex-encoded, so that decoding it makes a buffer of its own and its decoded data is most of what the transform holds.
const sampledTint = (size: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/CS0 cs 0.3 scn 0 0 10 10 re f', resources: '/ColorSpace<</CS0 101 0 R>>' }],
    objects: [
      { number: 101, body: '[/Separation/Spot/DeviceGray 102 0 R]' },
      {
        number: 102,
        body: streamBody(
          `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(size)}]/BitsPerSample 8/Filter/ASCIIHexDecode`,
          `${Array.from({ length: 20_000 }, (_, at) => (at % 256).toString(16).padStart(2, '0')).join('')}>`,
        ),
      },
    ],
  });

const sampled = sampledTint(20_000);
// One sample more than the data holds, so that the transform cannot be built once its data is decoded, its stream holding fewer samples than its Size asks for (ISO 32000-1:2008, 7.10.2), and its colour is unresolved.
const truncated = sampledTint(20_001);

// One empty form drawn in `states` distinct fill colours, so that with `forms: 'once-per-state'` each draw keeps a key of its state and a description of its colour, the key after the draw has run, and the run of an empty form holds nothing that could pass the key.
const drawn = (states: number): Uint8Array =>
  textPdfBytes({
    pages: [
      {
        content: Array.from({ length: states }, (_, at) => `${String((at + 1) / 1000)} g /Fm Do`).join(' '),
        resources: '/XObject<</Fm 100 0 R>>',
      },
    ],
    objects: [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '') }],
  });

// A page that fills in 6 Indexed spaces, S0 to S5, each a member of an object stream of its own beside a string of 100,000 bytes, so that each stream is decoded again to read how its space is written, with `dictionary` added to the dictionary of the first stream. Each counts 100,491 bytes: its 100,043 of data, 64 for each of its two members and 320 for the stream. The one read last is still held for the operation, and is not decoded again.
const packedWith = (dictionary: string): Uint8Array =>
  buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources<</ColorSpace<<${[0, 1, 2, 3, 4, 5].map(at => `/S${String(at)} 1${String(at)} 0 R`).join('')}>>>>>>`,
        },
        { number: 4, body: streamBody('', [0, 1, 2, 3, 4, 5].map(at => `/S${String(at)} cs 0 0 1 1 re f`).join(' ')) },
      ],
      objectStreams: [0, 1, 2, 3, 4, 5].map(at => ({
        number: 20 + at,
        encoding: 'flate',
        ...(at === 0 ? { dictionary } : null),
        members: [
          { number: 10 + at, body: `[/Indexed/DeviceGray 0<${String(at)}0>]` },
          { number: 30 + at, body: `(${'a'.repeat(100_000)})` },
        ],
      })),
    },
  ]).bytes;
const packed = packedWith('');
// The bytes of data of one of those streams, and what its decoder takes at its peak, as it copies the data out of a buffer that grew to 131,072 bytes by doubling.
const PACKED_DATA = 100_043;
const PACKED_DECODE = 131_072 + PACKED_DATA;

// A page whose font and colour space are missing from its resources, so that the walk warns.
const damaged = textPdfBytes({ pages: [{ content: 'BT /F2 10 Tf 1 1 Td (a) Tj ET /Missing cs 0.5 scn 0 0 1 1 re f', resources: '/Font<</F2 999 0 R>>' }] });

interface Walked {
  readonly paints: ReadonlyArray<PagePaint>;
  readonly walk: PaintWalk;
  readonly processed: number;
}

// What walking the first page of `bytes`, freshly loaded under `load`, visits, returns and charges, under `options` and with `held` as the call's ledger when one is given.
const walked = (bytes: Uint8Array, options: WalkPaintsOptions = {}, held?: HeldBytes, load: LoadOptions = UNCACHED): Walked => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  const paints: Array<PagePaint> = [];
  const visit = (paint: PagePaint): undefined => {
    paints.push(paint);
  };
  const walk = budget.run(() => (held === undefined ? walkPaints(document, 0, visit, options) : walkPaintsHeld(document, 0, visit, options, held)));
  return { paints, walk, processed: budget.processedBytes.spent };
};

// Each holder's peak and what it still takes after the call, under a ledger with a bound no reservation reaches, with the ledger's peak, after checking that the call visits, returns and charges what one without a ledger does and gives everything back.
const holders = (
  bytes: Uint8Array,
  options: WalkPaintsOptions = {},
): { readonly peak: number; readonly holders: Record<string, readonly [number, number]> } => {
  const held = new HeldBytes(LARGE);
  expect(walked(bytes, options, held)).toStrictEqual(walked(bytes, options));
  expect(held.usedBytes).toBe(0);
  return {
    peak: held.peakBytes,
    holders: Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes] as const])),
  };
};

// What the document holds on every page here: none of its caches keep anything, its cross-reference index counts 16 bytes for each object number and it kept no warning or edit.
const documentHolders = (objectNumbers: number): Record<string, readonly [number, number]> => ({
  'The parsed-object caches': [0, 0],
  'The cross-reference index': [16 * objectNumbers, 0],
  'The document warnings': [0, 0],
  'The edited objects': [0, 0],
  'The endstream index': [0, 0],
  'The table of shared resources': [0, 0],
});

// The class, reason and holder of what walking the first page of `bytes`, loaded under `load`, under `options` throws, the holder being what its detail names before "would hold"; undefined when it returns. `visit` runs at each paint with the document.
const refusal = (
  bytes: Uint8Array,
  options: WalkPaintsOptions,
  load: LoadOptions = UNCACHED,
  visit: (document: ReturnType<typeof loadDocument>) => void = () => undefined,
): readonly [boolean, string, string | undefined] | undefined => {
  const document = loadDocument(bytes, load);
  try {
    walkPaints(
      document,
      0,
      () => {
        visit(document);
        return undefined;
      },
      options,
    );
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return [error instanceof ResourceLimitError, 'reason' in error ? String(error.reason) : '', /^(.+?) would hold more than /u.exec(error.message)?.[1]];
  }
  return undefined;
};

// Extracts the text of the first page of `document`, under no bound of its own.
const extract = (document: ReturnType<typeof loadDocument>): void => {
  extractText(document, 0);
};

const heldBy = (holder: string): readonly [boolean, string, string] => [true, 'max-held-bytes', holder];

// What walking the first page of `bytes`, loaded with no parsed object kept, or under `load`, under `maxHeldBytes` throws, as `refusal` gives it, with the processed bytes the call charged.
const chargedRefusal = (
  bytes: Uint8Array,
  maxHeldBytes: number,
  load: LoadOptions = UNCACHED,
): { readonly refusal: readonly [boolean, string, string | undefined] | undefined; readonly processed: number } => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  try {
    budget.run(() => walkPaints(document, 0, () => undefined, { maxHeldBytes }));
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return {
      refusal: [error instanceof ResourceLimitError, 'reason' in error ? String(error.reason) : '', /^(.+?) would hold more than /u.exec(error.message)?.[1]],
      processed: budget.processedBytes.spent,
    };
  }
  return { refusal: undefined, processed: budget.processedBytes.spent };
};

// The holders every page here has, as the call makes them, with what the document holds of `objectNumbers` object numbers; the font cache, tint transforms, form states and objects read vary between pages.
const pageHolders = (
  objectNumbers: number,
  varying: {
    readonly fonts: number;
    readonly tints: number;
    readonly forms: number;
    readonly read: number;
    readonly interpretation: number;
    readonly content: number;
  },
): Record<string, readonly [number, number]> => ({
  ...documentHolders(objectNumbers),
  'The font metrics lookups': [0, 0],
  'The font cache': [varying.fonts, 0],
  'The font programs': [0, 0],
  'The optional content': [0, 0],
  'The tint transforms': [varying.tints, 0],
  'The object streams read again': [0, 0],
  'The objects read': [varying.read, 0],
  'The content interpretation': [varying.interpretation, 0],
  'The clipping paths': [0, 0],
  'The kept content': [varying.content, 0],
  'The dropped fonts kept': [0, 0],
  'The form states': [varying.forms, 0],
});

describe('walkPaints under a held-bytes ledger with a bound', () => {
  it('counts the number of each object read, so that pages of 20 and 50 annotations differ by 30 numbers', () => {
    expect([holders(annotated(20), { annotations: 'all' }), holders(annotated(50), { annotations: 'all' })]).toStrictEqual([
      {
        peak: 21_786,
        // 80 bytes for each of the 27 objects read: the catalog, the page tree, the page, its content, the font, the colour space, its function and the 20 annotations. The tint transform is the 10,263 bytes it counts as holding, and 640 and 16 for each of the 13 numbers of its one evaluation.
        holders: pageHolders(130, { fonts: 5595, tints: 11_111, forms: 0, read: 2160, interpretation: 434, content: 0 }),
      },
      {
        peak: 24_666,
        holders: pageHolders(160, { fonts: 5595, tints: 11_111, forms: 0, read: 4560, interpretation: 434, content: 0 }),
      },
    ]);
  });

  it('counts the keys of the form states and the descriptions they share, so that 10 and 30 states differ', () => {
    expect([holders(drawn(10), { forms: 'once-per-state' }), holders(drawn(30), { forms: 'once-per-state' })]).toStrictEqual([
      {
        peak: 8798,
        holders: pageHolders(101, { fonts: 0, tints: 0, forms: 5932, read: 400, interpretation: 338, content: 512 }),
      },
      {
        // The 20 states more add 10,556 bytes: for each, a key and the description of its fill colour, each at 144 bytes and two a code unit.
        peak: 19_354,
        holders: pageHolders(101, { fonts: 0, tints: 0, forms: 16_488, read: 400, interpretation: 338, content: 512 }),
      },
    ]);
  });

  it('gives everything back when a holder refuses, whichever refuses', () => {
    // The objects read, the tint transforms, among them one whose decoder is refused, and the form states, at bounds that refuse each.
    for (const [bytes, options, maxBytes] of [
      [annotated(20), { annotations: 'all' }, 21_785],
      [annotated(20), { annotations: 'all' }, 20_185],
      [sampled, {}, 51_279],
      [drawn(10), { forms: 'once-per-state' }, 8797],
    ] as const) {
      const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'walkPaints' });
      expect(() => walked(bytes, options, held)).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
      expect([held.usedBytes, held.accounts.filter(({ rawBytes }) => rawBytes > 0)]).toStrictEqual([0, []]);
    }
  });

  it('takes nothing without a bound', () => {
    const held = new HeldBytes();
    walked(annotated(20), { annotations: 'all' }, held);
    expect([held.accounts, held.usedBytes]).toStrictEqual([[], 0]);
  });
});

describe('walkPaints maxHeldBytes', () => {
  it('walks at the counted peak and refuses one byte below it where the objects read set the peak', () => {
    expect(walked(annotated(20), { annotations: 'all', maxHeldBytes: 21_786 })).toStrictEqual(walked(annotated(20), { annotations: 'all' }));
    expect(walked(annotated(50), { annotations: 'all', maxHeldBytes: 24_666 })).toStrictEqual(walked(annotated(50), { annotations: 'all' }));
    expect(() => walkPaints(loadDocument(annotated(20), UNCACHED), 0, () => undefined, { annotations: 'all', maxHeldBytes: 21_785 })).toThrow(
      ResourceLimitError,
    );
    expect([
      refusal(annotated(20), { annotations: 'all', maxHeldBytes: 21_785 }),
      refusal(annotated(50), { annotations: 'all', maxHeldBytes: 24_665 }),
    ]).toStrictEqual([heldBy('The objects read'), heldBy('The objects read')]);
  });

  it('walks at the counted peak and refuses one byte below it where the form states set the peak', () => {
    expect(walked(drawn(10), { forms: 'once-per-state', maxHeldBytes: 8798 })).toStrictEqual(walked(drawn(10), { forms: 'once-per-state' }));
    expect(walked(drawn(30), { forms: 'once-per-state', maxHeldBytes: 19_354 })).toStrictEqual(walked(drawn(30), { forms: 'once-per-state' }));
    expect([
      refusal(drawn(10), { forms: 'once-per-state', maxHeldBytes: 8797 }),
      refusal(drawn(30), { forms: 'once-per-state', maxHeldBytes: 19_353 }),
    ]).toStrictEqual([heldBy('The form states'), heldBy('The form states')]);
  });

  it('ends the call when a tint transform is refused, rather than reading its colour as unresolved', () => {
    expect([refusal(annotated(20), { maxHeldBytes: 9379 }), refusal(annotated(20), { maxHeldBytes: 20_185 })]).toStrictEqual([
      heldBy('The tint transforms'),
      heldBy('The tint transforms'),
    ]);
  });

  it('takes a sampled tint transform as its decoder writes it, walking at the peak the decode sets and refusing the transform one byte below it', () => {
    // The 2,128 bytes taken before the transform, and its 52,768 bytes at their peak as its decoder copies its samples out: the decoder's buffer of 32,768 bytes, grown from 256 by doubling, beside the 20,000 bytes of the samples, which stay taken until the transform, which counts them, is taken in their place.
    const counted = holders(sampled);
    expect([counted.peak, counted.holders['The tint transforms']]).toStrictEqual([54_896, [52_768, 0]]);
    expect(walked(sampled, { maxHeldBytes: 54_896 })).toStrictEqual(walked(sampled));
    expect(refusal(sampled, { maxHeldBytes: 54_895 })).toStrictEqual(heldBy('The tint transforms'));
  });

  it('gives back what a tint transform decoded when the transform cannot be built from it', () => {
    // The samples at their peak as their decoder copies them out, as for the transform built from them, with nothing taken once the build fails, which `holders` checks, and nothing kept for the transform.
    const counted = holders(truncated);
    expect([counted.peak, counted.holders['The tint transforms']]).toStrictEqual([54_896, [52_768, 0]]);
  });

  it('refuses a sampled tint transform before its decoder has written all of it', () => {
    // At 51,279 bytes, one short of the 2,128 taken before the transform and the 49,152 its decoder takes growing its buffer to 32,768 bytes beside the 16,384 it replaces, the 3,616 bytes of the samples past the 16,384 it wrote are neither written nor charged; at 54,895 the transform is refused only as its samples are copied out of a buffer holding all of them.
    const early = chargedRefusal(sampled, 51_279);
    const late = chargedRefusal(sampled, 54_895);
    expect([early.refusal, late.refusal, late.processed - early.processed]).toStrictEqual([heldBy('The tint transforms'), heldBy('The tint transforms'), 3616]);
  });

  it('counts the object streams it reads again to check how objects are written, dropping those read before for another', () => {
    const load = { ...UNCACHED, maxPinnedObjectStreamBytes: 0 };
    const again = (maxBytes: number): readonly [number, number] | undefined => {
      const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'walkPaints' });
      expect(walked(packed, {}, held, load).walk).toStrictEqual(walked(packed, {}, undefined, load).walk);
      const count = held.accounts.find(({ holder }) => holder === 'The object streams read again');
      return count === undefined ? undefined : [count.peakBytes, count.rawBytes];
    };
    // Beside what each of the four streams read before counts, or one or none of them where the bound has no room for more with the 1,872 bytes other holders take.
    expect([again(2 ** 40), again(340_000), again(1872 + PACKED_DECODE)]).toStrictEqual([
      [4 * 100_491 + PACKED_DECODE, 0],
      [100_491 + PACKED_DECODE, 0],
      [PACKED_DECODE, 0],
    ]);
  });

  it('refuses an object stream it reads again before its decoder has written all of it', () => {
    const load = { ...UNCACHED, maxPinnedObjectStreamBytes: 0 };
    // One byte short of the buffer of 131,072 bytes beside the 65,536 it replaces, the data is written and charged up to the run of 258 bytes that would pass 65,536; one byte short of the peak, the stream is refused only as its data is copied out.
    const early = chargedRefusal(packed, 1872 + 131_072 + 65_536 - 1, load);
    const late = chargedRefusal(packed, 1872 + PACKED_DECODE - 1, load);
    const refused = heldBy('The object streams read again');
    expect([early.refusal, late.refusal, late.processed - early.processed]).toStrictEqual([refused, refused, PACKED_DATA - 65_316]);
  });

  it('gives back what it took for an object stream it cannot read again', () => {
    // The first stream declares three members and its header gives two.
    const damagedStream = packedWith('/N 3');
    const load = { ...UNCACHED, maxPinnedObjectStreamBytes: 0 };
    const held = new HeldBytes(LARGE);
    expect(walked(damagedStream, {}, held, load)).toStrictEqual(walked(damagedStream, {}, undefined, load));
    const count = held.accounts.find(({ holder }) => holder === 'The object streams read again');
    // Of the five streams decoded again, the first keeps nothing.
    expect([held.usedBytes, count?.peakBytes, count?.rawBytes]).toStrictEqual([0, 3 * 100_491 + PACKED_DECODE, 0]);
  });

  it('counts the object stream it decodes to read how the function of a tint transform is written', () => {
    const tint: Uint8Array = buildPdf([
      {
        xref: 'stream',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R/Resources<</ColorSpace<</S 5 0 R>>>>>>' },
          { number: 4, body: streamBody('', '/S cs 0.3 scn 0 0 1 1 re f') },
          { number: 5, body: '[/Separation/Spot/DeviceCMYK 10 0 R]' },
        ],
        objectStreams: [
          {
            number: 20,
            encoding: 'flate',
            members: [
              { number: 10, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0.5 0 0]/N 1>>' },
              { number: 30, body: `(${'a'.repeat(100_000)})` },
            ],
          },
        ],
      },
    ]).bytes;
    // The 100,077 bytes of the stream's data, as its decoder copies them out of a buffer of 131,072 bytes.
    expect(holders(tint).holders['The object streams read again']).toStrictEqual([131_072 + 100_077, 0]);
  });

  it('takes the smaller of its own bound and the document cap LoadOptions.maxHeldBytes sets', () => {
    const options = { annotations: 'all' } as const;
    expect([
      refusal(annotated(20), { ...options, maxHeldBytes: 21_786 }, { ...UNCACHED, maxHeldBytes: 21_785 }),
      refusal(annotated(20), { ...options, maxHeldBytes: 21_785 }, { ...UNCACHED, maxHeldBytes: 21_786 }),
      refusal(annotated(20), { ...options, maxHeldBytes: 21_786 }, { ...UNCACHED, maxHeldBytes: 21_786 }),
      // The cap alone bounds a call that sets no bound of its own.
      refusal(annotated(20), options, { ...UNCACHED, maxHeldBytes: 21_786 }),
      refusal(annotated(20), options, { ...UNCACHED, maxHeldBytes: 21_785 }),
    ]).toStrictEqual([heldBy('The objects read'), heldBy('The objects read'), undefined, undefined, heldBy('The objects read')]);
  });

  it('counts what a call made from visit holds in the bound of the walk', () => {
    // The walk alone fits its peak; text extracted at each paint, under no bound of its own, holds a font cache, glyph records and boxes of its own beside it, which the bound of the walk refuses, starting with the font cache of the extraction.
    expect([
      refusal(annotated(20), { annotations: 'all', maxHeldBytes: 21_786 }),
      refusal(annotated(20), { annotations: 'all', maxHeldBytes: 21_786 }, UNCACHED, extract),
      refusal(annotated(20), { annotations: 'all' }, UNCACHED, extract),
    ]).toStrictEqual([undefined, heldBy('The font cache'), undefined]);
  });

  it('changes nothing at the largest safe integer, the warnings included', () => {
    for (const [bytes, options] of [
      [annotated(50), { annotations: 'all' }],
      [drawn(30), { forms: 'once-per-state' }],
      [damaged, {}],
    ] as const) {
      expect(walked(bytes, { ...options, maxHeldBytes: Number.MAX_SAFE_INTEGER }, undefined, {})).toStrictEqual(walked(bytes, options, undefined, {}));
    }
    expect(walked(damaged, {}, undefined, {}).walk.warnings.map(({ code }) => code)).toStrictEqual([
      'resource-missing',
      'resource-missing',
      'resource-missing',
      'renderers-differ',
      'renderers-differ',
    ]);
  });

  it('refuses a bound that is not a non-negative safe integer, naming it, and reads null as absent', () => {
    for (const maxHeldBytes of [-1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => walkPaints(loadDocument(annotated(20)), 0, () => undefined, { maxHeldBytes })).toThrow(InvalidArgumentError);
      expect(() => walkPaints(loadDocument(annotated(20)), 0, () => undefined, { maxHeldBytes })).toThrow(/maxHeldBytes/u);
    }
    // A null bound leaves the document cap alone to bound the call, walking at the peak and refusing one byte below it.
    // @ts-expect-error -- a caller without type checking can pass null.
    const nulled: WalkPaintsOptions = { annotations: 'all', maxHeldBytes: null };
    expect([
      refusal(annotated(20), nulled, { ...UNCACHED, maxHeldBytes: 21_786 }),
      refusal(annotated(20), nulled, { ...UNCACHED, maxHeldBytes: 21_785 }),
    ]).toStrictEqual([undefined, heldBy('The objects read')]);
  });
});
