import type { RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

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

// Renders the first page of a freshly loaded `bytes` under `options`, and then again without them.
const rendered = (options: RenderPageOptions, bytes = twoFills()): Rendered => {
  const document = loadDocument(bytes);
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

// The class, reason and holder of what a render of `bytes` under `maxHeldBytes` throws, the holder being what its detail names before "would hold"; undefined when it renders.
const refusal = (maxHeldBytes: number, bytes = twoFills()): readonly [boolean, string, string | undefined] | undefined => {
  try {
    renderPage(loadDocument(bytes), 0, { ...OPTIONS, maxHeldBytes });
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

  it('gives the same result on a document an earlier call filled the caches of, which it drops to make room', () => {
    const document = loadDocument(twoFills());
    renderPage(document, 0, OPTIONS);
    const warm = renderPage(document, 0, { ...OPTIONS, maxHeldBytes: 18_163 });
    expect([[...warm.rgba], warm.warnings]).toStrictEqual([unbounded.rgba, []]);
  });
});
