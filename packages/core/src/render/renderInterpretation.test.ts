import type { LoadOptions } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { RenderedPage, RenderInterpretation, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage, renderPageInterpreted } from './renderPage.ts';

const SMALL: RenderPageOptions = { size: { kind: 'fit', width: 64, height: 64 } };

// The limits renderPage gives the content interpretation.
const LIMITS = { maxClipPaths: 8192, maxClipPathBytes: 4_718_592, maxDrawnClipSegments: 65_536, maxKeptContentBytes: 4_194_304 } as const;

const bytesOf = (page: TestPage, objects: ReadonlyArray<TestObject> = []): Uint8Array => textPdfBytes({ pages: [page], objects });

// A render of the first page, on a freshly loaded document, with renderPage's limits or with `interpretation` in their place.
const rendered = (bytes: Uint8Array, interpretation?: RenderInterpretation, options: RenderPageOptions = SMALL): RenderedPage =>
  interpretation === undefined
    ? renderPage(loadDocument(bytes), 0, options)
    : renderPageInterpreted(loadDocument(bytes), 0, options, () => undefined, interpretation);

// The reason of the ResourceLimitError a render throws, or undefined when it returns.
const refusal = (bytes: Uint8Array): string | undefined => {
  try {
    rendered(bytes);
    return undefined;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

// The pixels that are not opaque white.
const inked = ({ rgba }: RenderedPage): number => {
  let count = 0;
  for (let index = 0; index < rgba.length; index += 4) {
    if (rgba[index] !== 255 || rgba[index + 1] !== 255 || rgba[index + 2] !== 255 || rgba[index + 3] !== 255) {
      count++;
    }
  }
  return count;
};

// Eight forms, each drawing the next, each with its BBox and five clips of 1,685 rectangles, as in nested forms of clips: 69 bytes a rectangle, 4,651,152 bytes in all; and in the innermost a clip of a move and `lines` lines, past 65,536 segments, which is kept as its verbs alone, one byte each.
const nested = (lines: number): Uint8Array => {
  const clip = `${'0 0 1 1 re '.repeat(1685)}W n `;
  const objects = [110, 111, 112, 113, 114, 115, 116, 117].map(number =>
    number === 117
      ? { number, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', `${clip.repeat(5)}0 0 m ${'1 1 l '.repeat(lines)}W n`) }
      : {
          number,
          body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</G ${String(number + 1)} 0 R>>>>`, `${clip.repeat(5)}/G Do`),
        },
  );
  return bytesOf({ content: '/G Do', resources: '/XObject<</G 110 0 R>>' }, objects);
};

// A form whose decoded content is `length` bytes, drawn three times, so that its second decode is kept for the third draw when it fits.
const drawnThrice = (length: number, filter: 'none' | 'indirect'): Uint8Array => {
  const content = '0 g 0 0 1 1 re f'.padEnd(length, ' ');
  const objects: ReadonlyArray<TestObject> =
    filter === 'none'
      ? [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]', content) }]
      : [
          {
            number: 110,
            body: streamBody(
              '/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 111 0 R',
              `${Array.from(new TextEncoder().encode(content), byte => byte.toString(16).padStart(2, '0')).join('')}>`,
            ),
          },
          { number: 111, body: '/ASCIIHexDecode' },
        ];
  return bytesOf({ content: '/Fm Do '.repeat(3), resources: '/XObject<</Fm 110 0 R>>' }, objects);
};

// The bytes a render charges, with renderPage's limits or with `interpretation` in their place.
const charged = (bytes: Uint8Array, load: LoadOptions, interpretation?: RenderInterpretation): number => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  budget.run(() =>
    interpretation === undefined ? renderPage(document, 0, SMALL) : renderPageInterpreted(document, 0, SMALL, () => undefined, interpretation),
  );
  return budget.processedBytes.spent;
};

describe('warnings forwarded while the page is interpreted', () => {
  it('lists the first warning of each of the first 256 subjects after the renderer warnings they displace, and counts the rest, repeats included', () => {
    // Five images give the renderer five warnings, an unknown operator gives none, and 300 missing XObjects, each drawn twice, give 300 subjects.
    const images = [0, 1, 2, 3, 4].map(index => ({
      number: 110 + index,
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'A'),
    }));
    const draws = Array.from({ length: 300 }, (_, index) => `/X${String(index)} Do`).join(' ');
    const content = `${images.map((_, index) => `/Im${String(index)} Do`).join(' ')} ${'x '.repeat(20_000)}${draws} ${draws}`;
    const resources = `/XObject<<${images.map(({ number }, index) => `/Im${String(index)} ${String(number)} 0 R`).join('')}>>`;
    const page = rendered(bytesOf({ content, resources }, images));
    // The first 251 subjects fill the 256 kept beside the five renderer warnings, the next five displace them, and the last 44 are dropped twice each.
    expect(page.warnings).toStrictEqual([
      ...Array.from({ length: 256 }, (_, index) => ({
        kind: 'content-unreadable',
        detail: `Do at offset ${String(content.indexOf(`/X${String(index)} Do`) + `/X${String(index)} `.length)} of content stream 0: the XObject resource X${String(index)} is not defined`,
      })),
      { kind: 'warnings-truncated', detail: '93 further warnings were not kept past the first 256' },
    ]);
  });
});

describe('the bytes of the clipping paths a page keeps', () => {
  it('draws a page whose clips hold 4,718,592 bytes, and ends one whose clips hold a byte more with ResourceLimitError clip-paths', () => {
    expect(refusal(nested(67_439))).toBeUndefined();
    expect(refusal(nested(67_440))).toBe('clip-paths');
    expect(() => rendered(nested(67_440))).toThrow(ResourceLimitError);
  });

  // Each curve flattens to one segment, as it must for 65,536 of them to be drawn, so the clip holds no area and the paint inside it draws nothing; the paint after Q shows that the page goes on.
  it('draws the largest clipping path the renderer can draw, 65,536 curves each in a subpath of its own and a last move, as it draws it with no bound on the bytes', () => {
    const curves = Array.from({ length: 65_536 }, (_, index) => {
      const [x, y] = [(index % 256) * 2, Math.floor(index / 256) * 3];
      return `${String(x)} ${String(y)} m ${String(x + 0.3)} ${String(y + 0.9)} ${String(x + 0.6)} ${String(y + 1.5)} ${String(x + 1)} ${String(y + 2)} c`;
    });
    const bytes = bytesOf({ content: `q ${curves.join('\n')} 0 0 m W n 0 0 1 rg 0 0 612 792 re f Q 1 0 0 rg 0 0 300 300 re f` });
    // The clip's build holds 65,536 × (320 + 96) bytes for its flat subpaths and 131,072 crossings × 128 for its scan.
    const options = { ...SMALL, maxRenderBytes: 44_044_098 };
    const page = rendered(bytes, undefined, options);
    expect(page.warnings).toStrictEqual([]);
    expect(inked(page)).toBeGreaterThan(0);
    const { maxClipPathBytes: _, ...unbounded } = LIMITS;
    expect(page).toStrictEqual(rendered(bytes, unbounded, options));
  });
});

describe('the clipping paths a page keeps', () => {
  it('draws a page that keeps 8,192 clipping paths, and ends one that keeps 8,193 with ResourceLimitError clip-paths', () => {
    expect(refusal(bytesOf({ content: '0 0 m W n '.repeat(8192) }))).toBeUndefined();
    expect(refusal(bytesOf({ content: '0 0 m W n '.repeat(8193) }))).toBe('clip-paths');
  });
});

// A page with a clip of a move, `lines` lines zigzagging across the page and a closing line, under which it fills the page blue, and after which it fills a red square.
const zigzagClip = (lines: number): Uint8Array => {
  const zigzag = Array.from({ length: lines }, (_, index) => `${String(index % 2 === 0 ? 600 : 10)} ${String((index * 780) / lines)} l`).join(' ');
  return bytesOf({ content: `q 10 0 m ${zigzag} h W n 0 0 1 rg 0 0 612 792 re f Q 1 0 0 rg 0 0 300 300 re f` });
};

describe('a clipping path at and past the segments the renderer draws', () => {
  it('draws a clip of 65,536 segments with its points, as it draws it with no segment bound', () => {
    const bytes = zigzagClip(65_535);
    const page = rendered(bytes);
    expect(page.warnings).toStrictEqual([]);
    const { maxDrawnClipSegments: _, ...withPoints } = LIMITS;
    expect(page).toStrictEqual(rendered(bytes, withPoints));
    // The blue fill under the clip is drawn.
    expect(Array.from({ length: page.rgba.length / 4 }, (_, index) => page.rgba[index * 4 + 2] === 255 && page.rgba[index * 4] !== 255).some(Boolean)).toBe(
      true,
    );
  });

  it('refuses a clip of 65,537 segments kept as its verbs alone with the warning and pixels of the clip kept with its points', () => {
    const bytes = zigzagClip(65_536);
    const page = rendered(bytes);
    expect(page.warnings).toStrictEqual([
      {
        kind: 'paint-not-drawn',
        detail: 'paint 1 is not drawn: A path of 65537 lines, curves and closing lines exceeds 65536 segments.',
        reason: 'render-path-segments',
      },
    ]);
    expect(inked(page)).toBeGreaterThan(0);
    const { maxDrawnClipSegments: _, ...withPoints } = LIMITS;
    expect(page).toStrictEqual(rendered(bytes, withPoints));
  });
});

describe('form content kept for later draws', () => {
  const { maxKeptContentBytes: _, ...unbounded } = LIMITS;

  it('charges a form drawn past 4,194,304 kept bytes what it charges when its content is kept', () => {
    for (const length of [4_194_304, 4_194_305]) {
      const bytes = drawnThrice(length, 'none');
      expect(charged(bytes, {})).toBe(charged(bytes, {}, unbounded));
    }
  });

  it('decodes a form of more than 4,194,304 bytes again at its third draw, which parses its filter object again when the document keeps no parsed object', () => {
    const keep = { parsedObjectCacheBytes: 0 };
    const within = drawnThrice(4_194_304, 'indirect');
    expect(charged(within, keep)).toBe(charged(within, keep, unbounded));
    const past = drawnThrice(4_194_305, 'indirect');
    expect(charged(past, keep)).toBeGreaterThan(charged(past, keep, unbounded));
  });
});
