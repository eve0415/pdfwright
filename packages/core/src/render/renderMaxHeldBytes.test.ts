import type { LoadOptions } from '../document/loadDocument.ts';
import type { RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage, renderPageInterpreted } from './renderPage.ts';

const OPTIONS: RenderPageOptions = { size: { kind: 'resolution', pixelsPerInch: 72 } };

const SEPARATION = '/ColorSpace<</S[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]>>';

// A 40 by 20 point page that fills a unit square in a Separation space, which the colour resolver keeps for the call from that paint on, and then the whole page in DeviceGray, whose drawing buffers are the most one paint of the page reserves.
const twoFills = (content = '/S cs 0.6 scn 0 0 1 1 re f 0 g 0 0 40 20 re f'): Uint8Array =>
  textPdfBytes({ pages: [{ content, resources: SEPARATION, entries: '/CropBox[0 0 40 20]' }] });

interface Rendered {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<readonly [string, string | undefined]>;
  readonly processed: number;
  // What a render of the same page without the option charges right after, which an object the first call's caches dropped raises.
  readonly later: number;
}

// Renders the first page of `bytes`, freshly loaded under `load`, under `options`, and then again without them.
const rendered = (options: RenderPageOptions, bytes = twoFills(), load: LoadOptions = {}): Rendered => {
  const document = loadDocument(bytes, load);
  const first = createBudget([document]);
  const page = first.run(() => renderPage(document, 0, { ...OPTIONS, ...options }));
  const second = createBudget([document]);
  second.run(() => renderPage(document, 0, OPTIONS));
  return {
    rgba: [...page.rgba],
    warnings: page.warnings.map(({ kind, reason }) => [kind, reason] as const),
    processed: first.processedBytes.spent,
    later: second.processedBytes.spent,
  };
};

// The class, reason and holder of what a render of `bytes`, loaded under `load`, under `maxHeldBytes` throws, the holder being what its detail names before "would hold"; undefined when it renders.
const refusal = (maxHeldBytes: number | undefined, bytes = twoFills(), load: LoadOptions = {}): readonly [boolean, string, string | undefined] | undefined => {
  try {
    renderPage(loadDocument(bytes, load), 0, maxHeldBytes === undefined ? OPTIONS : { ...OPTIONS, maxHeldBytes });
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return [error instanceof ResourceLimitError, 'reason' in error ? String(error.reason) : '', /^(.+?) would hold more than /u.exec(error.message)?.[1]];
  }
  return undefined;
};

// What refusal gives for a ResourceLimitError `max-held-bytes` naming `holder`.
const heldBy = (holder: string): readonly [boolean, string, string] => [true, 'max-held-bytes', holder];

describe('renderPage maxHeldBytes', () => {
  const unbounded = rendered({});

  it('changes nothing at the counted peak, and drops the document caches one byte below it, drawing and charging the same', () => {
    // 29,715 bytes: the call's holders at their peak with the document's caches as full as the call fills them.
    expect(rendered({ maxHeldBytes: 29_715 })).toStrictEqual(unbounded);
    const below = rendered({ maxHeldBytes: 29_714 });
    // The caches dropped the object used least recently to make room, which the next call parses and is charged for again.
    expect([below.rgba, below.warnings, below.processed]).toStrictEqual([unbounded.rgba, unbounded.warnings, unbounded.processed]);
    expect([unbounded.later, below.later]).toStrictEqual([1214, 1634]);
  });

  it('draws every paint at the peak of what the call cannot drop, and skips the paint whose buffers pass it one byte below, drawing the rest', () => {
    const first = rendered({}, twoFills('/S cs 0.6 scn 0 0 1 1 re f'));
    expect(rendered({ maxHeldBytes: 18_163 })).toMatchObject({ rgba: unbounded.rgba, warnings: [] });
    expect(rendered({ maxHeldBytes: 18_162 })).toMatchObject({ rgba: first.rgba, warnings: [['paint-not-drawn', 'max-held-bytes']] });
  });

  it('skips a paint with the reason of whichever of maxRenderBytes and maxHeldBytes refuses its buffers', () => {
    expect([rendered({ maxRenderBytes: 6000 }).warnings, rendered({ maxHeldBytes: 18_162 }).warnings]).toStrictEqual([
      [['paint-not-drawn', 'max-render-bytes']],
      [['paint-not-drawn', 'max-held-bytes']],
    ]);
  });

  it('refuses buffers past maxRenderBytes where only dropping the document caches would make room for them under maxHeldBytes', () => {
    // At 18,200 and 24,000 the ledger has less room than maxRenderBytes left until the caches drop what they keep, and more once they do.
    expect([18_200, 24_000].map(maxHeldBytes => rendered({ maxRenderBytes: 6000, maxHeldBytes }).warnings)).toStrictEqual([
      [['paint-not-drawn', 'max-render-bytes']],
      [['paint-not-drawn', 'max-render-bytes']],
    ]);
  });

  it('draws an image whose buffers it refuses as the placeholder, as maxRenderBytes does, and the image one byte above', () => {
    // A 2 by 1 image whose ASCIIHexDecode filter reserves its stage's buffers, which are most of what the call holds.
    const image = textPdfBytes({
      pages: [{ content: 'q 4 0 0 2 0 0 cm /Im Do Q', resources: '/XObject<</Im 10 0 R>>', entries: '/CropBox[0 0 4 2]' }],
      objects: [
        {
          number: 10,
          body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/ASCIIHexDecode', '00FF>'),
        },
      ],
    });
    expect([
      rendered({ maxHeldBytes: 131_764 }, image).warnings,
      rendered({ maxHeldBytes: 131_763 }, image).warnings,
      rendered({ maxRenderBytes: 1000 }, image).warnings,
    ]).toStrictEqual([[], [['image-over-limit', 'max-held-bytes']], [['image-over-limit', 'max-render-bytes']]]);
  });

  it('draws a transparency group whose buffer it refuses directly, as maxRenderBytes does, and buffers it one byte above', () => {
    // A form drawn at alpha 0.5 as a transparency group of two overlapping fills.
    const group = textPdfBytes({
      pages: [{ content: '/A gs /Fm Do', resources: '/ExtGState<</A<</ca 0.5/CA 0.5>>>>/XObject<</Fm 10 0 R>>', entries: '/CropBox[0 0 4 2]' }],
      objects: [
        { number: 10, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 4 2]/Group<</S/Transparency>>', '1 0 0 rg 0 0 2 2 re f 0 0 1 rg 1 0 2 2 re f') },
      ],
    });
    // At 3,474 the buffer is granted and the two fills inside it, which need more, are skipped; at 3,473 the buffer is refused and the fills are drawn directly.
    expect([3478, 3474, 3473].map(maxHeldBytes => rendered({ maxHeldBytes }, group).warnings)).toStrictEqual([
      [],
      [
        ['paint-not-drawn', 'max-held-bytes'],
        ['paint-not-drawn', 'max-held-bytes'],
      ],
      [['transparency-approximated', 'max-held-bytes']],
    ]);
    // The detail names the option that refused the buffer.
    expect(renderPage(loadDocument(group), 0, { ...OPTIONS, maxHeldBytes: 3473 }).warnings.map(({ detail }) => detail)).toStrictEqual([
      expect.stringMatching(/since its buffer would pass maxHeldBytes$/u),
    ]);
  });

  it('ends the page when the colour resolver, which a paint reaches, would pass it, rather than skipping that paint', () => {
    expect(refusal(10_354)).toStrictEqual(heldBy('The colour resolver'));
    // One byte more admits the resolver's kept space, and the operands that follow are refused instead.
    expect(refusal(10_355)).toStrictEqual(heldBy('The content interpretation'));
  });

  it('renders at the peak of what the call holds outside its paints, skipping both paints, and ends the page one byte below it', () => {
    expect(rendered({ maxHeldBytes: 10_739 }).warnings).toStrictEqual([
      ['paint-not-drawn', 'max-held-bytes'],
      ['paint-not-drawn', 'max-held-bytes'],
    ]);
    expect(refusal(10_738)).toStrictEqual(heldBy('The content interpretation'));
  });

  it('renders at the peak a shown string sets with its own arrays, and ends the page one byte below it', () => {
    // A 4 by 2 point page that shows seven glyphs of Helvetica in one string, whose slots, 16 bytes a byte, and text matrices, 49 bytes a glyph and 256 for the two arrays, set the peak of what the call cannot drop.
    const shown = textPdfBytes({
      pages: [{ content: 'BT /F 1 Tf (abcdefg) Tj ET', resources: '/Font<</F 120 0 R>>', entries: '/CropBox[0 0 4 2]' }],
      objects: [{ number: 120, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    });
    expect([refusal(12_548, shown), refusal(12_547, shown)]).toStrictEqual([undefined, heldBy('The content interpretation')]);
  });

  it('refuses at 0 before anything is drawn, naming the first holder and the call, and bounds nothing at the largest safe integer', () => {
    expect(refusal(0)).toStrictEqual(heldBy('The cross-reference index'));
    expect(() => renderPage(loadDocument(twoFills()), 0, { ...OPTIONS, maxHeldBytes: 0 })).toThrow(/ renderPage /u);
    expect(rendered({ maxHeldBytes: Number.MAX_SAFE_INTEGER })).toStrictEqual(unbounded);
  });

  it('takes the smaller of its own bound and the document cap LoadOptions.maxHeldBytes sets, refusing one byte below the peak of what the call cannot drop under either', () => {
    // 10,739 bytes: the peak of what the call holds outside its paints, as above.
    const skipped = [
      ['paint-not-drawn', 'max-held-bytes'],
      ['paint-not-drawn', 'max-held-bytes'],
    ];
    expect([refusal(10_739, twoFills(), { maxHeldBytes: 10_738 }), refusal(10_738, twoFills(), { maxHeldBytes: 10_739 })]).toStrictEqual([
      heldBy('The content interpretation'),
      heldBy('The content interpretation'),
    ]);
    expect(rendered({ maxHeldBytes: 10_739 }, twoFills(), { maxHeldBytes: 10_739 }).warnings).toStrictEqual(skipped);
    // The cap alone bounds a call that sets no bound of its own.
    expect([rendered({}, twoFills(), { maxHeldBytes: 10_739 }).warnings, refusal(undefined, twoFills(), { maxHeldBytes: 10_738 })]).toStrictEqual([
      skipped,
      heldBy('The content interpretation'),
    ]);
  });

  it('gives the same result on a document an earlier call filled the caches of, which it drops to make room', () => {
    const document = loadDocument(twoFills());
    renderPage(document, 0, OPTIONS);
    const warm = renderPage(document, 0, { ...OPTIONS, maxHeldBytes: 18_163 });
    expect([[...warm.rgba], warm.warnings]).toStrictEqual([unbounded.rgba, []]);
  });
});

// A 2 by 2 point page that fills a unit square in a Separation space whose tint transform is a sampled function of `size` samples of 8 bits (ISO 32000-1:2008, 7.10.2) over `length` bytes of data, 20,000 by default, each the low byte of its index, hex-encoded, so that decoding it makes a buffer of its own and its decoded data is most of what the colour resolver holds.
const sampledTint = (size: number, length = 20_000): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/CS0 cs 0.3 scn 0 0 1 1 re f', resources: '/ColorSpace<</CS0 101 0 R>>', entries: '/CropBox[0 0 2 2]' }],
    objects: [
      { number: 101, body: '[/Separation/Spot/DeviceGray 102 0 R]' },
      {
        number: 102,
        body: streamBody(
          `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(size)}]/BitsPerSample 8/Filter/ASCIIHexDecode`,
          `${Array.from({ length }, (_, at) => (at % 256).toString(16).padStart(2, '0')).join('')}>`,
        ),
      },
    ],
  });
const sampled = sampledTint(20_000);
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

// The peak of the call's ledger, what it holds once the call returns, the colour resolver's peak and what it holds then, before its multiplier, and the warnings' kinds and reasons, for a render of `bytes` under `options` through a ledger whose bound counts every holder.
const counted = (
  bytes: Uint8Array,
  options: RenderPageOptions = {},
): readonly [number, number, readonly [number, number] | undefined, ReadonlyArray<readonly [string, string | undefined]>] => {
  const held = new HeldBytes({ maxBytes: Number.MAX_SAFE_INTEGER, reason: 'max-held-bytes', call: 'renderPage' });
  const page = renderPageInterpreted(loadDocument(bytes, UNCACHED), 0, { ...OPTIONS, ...options }, () => undefined, undefined, held);
  const resolver = held.accounts.find(({ holder }) => holder === 'The colour resolver');
  return [
    held.peakBytes,
    held.usedBytes,
    resolver === undefined ? undefined : [resolver.peakBytes, resolver.rawBytes],
    page.warnings.map(({ kind, reason }) => [kind, reason] as const),
  ];
};

// The class, reason and holder of what a render of `sampled` under `maxHeldBytes` throws, as `refusal` gives them, with the processed bytes the call charged.
const chargedRefusal = (maxHeldBytes: number): { readonly refusal: readonly [boolean, string, string | undefined] | undefined; readonly processed: number } => {
  const document = loadDocument(sampled, UNCACHED);
  const budget = createBudget([document]);
  try {
    budget.run(() => renderPage(document, 0, { ...OPTIONS, maxHeldBytes }));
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

describe('renderPage maxHeldBytes over a stream the colour resolver decodes', () => {
  it('takes the stream as its decoder writes it, rendering at the peak the decode sets and ending the page one byte below it', () => {
    // The colour resolver peaks at 52,768 bytes as the decoder copies the samples out: the decoder's buffer of 32,768 bytes, grown from 256 by doubling, beside the 20,000 bytes of the samples, which stay taken until the space is kept. At the resolver's multiple of 1.21 that counts 63,850 bytes, beside the 1,648 of the cross-reference index and the 16 of the page buffer.
    expect(counted(sampled)).toStrictEqual([65_514, 0, [52_768, 0], []]);
    expect([refusal(65_514, sampled, UNCACHED), refusal(65_513, sampled, UNCACHED)]).toStrictEqual([undefined, heldBy('The colour resolver')]);
  });

  it('gives back the decoded stream right before the kept spaces take their count of the space, which includes it', () => {
    // With 32,000 samples the decode peaks at 64,768 bytes, its buffer of 32,768 beside the samples, and the kept spaces then count the space at 37,858, the samples among them, so that counting the samples a second time beside that count would reach 69,858.
    expect(counted(sampledTint(32_000, 32_000))).toStrictEqual([80_034, 0, [64_768, 0], []]);
  });

  it('refuses the stream before its decoder has written all of it', () => {
    // At 61,137 bytes, one short of the 1,664 taken before the stream and the 59,474 its decoder's 49,152 bytes count at 1.21 as its buffer grows to 32,768 bytes beside the 16,384 it replaces, the 3,616 bytes of the samples past the 16,384 it wrote are neither written nor charged; at 65,513 the stream is refused only as its samples are copied out of a buffer holding all of them.
    const early = chargedRefusal(61_137);
    const late = chargedRefusal(65_513);
    expect([early.refusal, late.refusal, late.processed - early.processed]).toStrictEqual([heldBy('The colour resolver'), heldBy('The colour resolver'), 3616]);
  });

  it('gives back what the decode took when the space it was decoded for is refused, or its tint transform cannot be built from it', () => {
    // Under a keptStateScaleBytes of 32,768 the space may count 16,384 bytes, which its 20,000 bytes of samples pass once decoded; with one sample more than the data holds, the transform cannot be built (ISO 32000-1:2008, 7.10.2). Each decode peaks as it does for the space kept, and nothing stays taken once the call returns.
    expect([counted(sampled, { keptStateScaleBytes: 32_768 }), counted(sampledTint(20_001))]).toStrictEqual([
      [65_514, 0, [52_768, 0], [['colour-space-unreadable', 'color-space-bytes']]],
      [65_514, 0, [52_768, 0], [['colour-space-unreadable', undefined]]],
    ]);
  });
});

describe('renderPage maxHeldBytes inside another bounded call on the document', () => {
  // A 4 by 2 point page showing one glyph of a font with no program, so that fontProvider is asked for it while the call holds 11,257 bytes, and a 100 by 100 point page with no content, whose page buffer, 40,000 bytes, is all its render holds of its own beside the 2,896 bytes the document's holders count: its cross-reference index of 101 object numbers and the one warning it kept at load. With no parsed object kept between reads, the document's caches count nothing, so no reservation is made room for by dropping them.
  const bytes = textPdfBytes({
    pages: [
      { content: 'BT 1 1 Td /F 1 Tf (A) Tj ET', resources: '/Font<</F 100 0 R>>', entries: '/CropBox[0 0 4 2]' },
      { content: '', entries: '/CropBox[0 0 100 100]' },
    ],
    objects: [{ number: 100, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' }],
  });
  const load = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;
  // 11,257 bytes the outer call holds when fontProvider is asked, plus the 40,000 the inner call holds of its own at its peak, recorded from each call: more than the outer call's own peak of 12,491 bytes, and less than the sum with the document's holders counted again.
  const together = 11_257 + 40_000;

  it('counts the inner call in the outer ledger, the document holders once', () => {
    const document = loadDocument(bytes, load);
    const held = new HeldBytes({ maxBytes: together, reason: 'max-held-bytes', call: 'renderPage' });
    const fontProvider = (): undefined => {
      renderPage(document, 1, { ...OPTIONS, maxHeldBytes: Number.MAX_SAFE_INTEGER });
      return undefined;
    };
    renderPageInterpreted(document, 0, { ...OPTIONS, fontProvider }, () => undefined, undefined, held);
    expect([held.peakBytes, held.usedBytes]).toStrictEqual([together, 0]);
  });

  type Settings = readonly [RenderPageOptions, RenderPageOptions, LoadOptions];
  // Where the outer bound is set, as the outer call's options, the inner call's and the document's for a bound of `bound`.
  const placements: ReadonlyArray<readonly [string, (bound: number) => Settings]> = [
    ['on the outer call, the inner call bounded too', bound => [{ maxHeldBytes: bound }, { maxHeldBytes: Number.MAX_SAFE_INTEGER }, load]],
    ['on the outer call alone', bound => [{ maxHeldBytes: bound }, {}, load]],
    ['as the document cap, which bounds both calls', bound => [{}, {}, { ...load, maxHeldBytes: bound }]],
  ];
  const nested = ([outer, inner, loadOptions]: Settings): ReturnType<typeof renderPage> => {
    const document = loadDocument(bytes, loadOptions);
    const fontProvider = (): undefined => {
      renderPage(document, 1, { ...OPTIONS, ...inner });
      return undefined;
    };
    return renderPage(document, 0, { ...OPTIONS, ...outer, fontProvider });
  };

  it.each(placements)(
    'renders when the two calls together reach the outer bound set %s, and refuses one byte below it, naming the inner page buffer',
    (_, place) => {
      expect(nested(place(together)).warnings.map(({ kind }) => kind)).toStrictEqual(['font-not-drawn']);
      expect(() => nested(place(together - 1))).toThrow(ResourceLimitError);
      expect(() => nested(place(together - 1))).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
      expect(() => nested(place(together - 1))).toThrow(/^The page buffer would hold /u);
    },
  );
});
