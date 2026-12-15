import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarningKind } from './page/renderWarnings.ts';
import type { RenderMemory } from './renderMemory.ts';
import type { RenderedPage, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { rawIccProfileBytes } from '../testing/iccProfileBytes.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { MAX_RENDER_WARNINGS } from './page/renderWarnings.ts';
import { renderPage, renderPageObserved } from './renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

type Ink = readonly [column: number, row: number, red: number, green: number, blue: number, alpha: number];

// Every pixel that is not opaque white, in reading order: the whole output of a page that is mostly paper.
const ink = (page: RenderedPage): Array<Ink> => {
  const found: Array<Ink> = [];
  for (let index = 0; index < page.width * page.height; index++) {
    const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray(index * 4, index * 4 + 4);
    if (red !== 255 || green !== 255 || blue !== 255 || alpha !== 255) {
      found.push([index % page.width, Math.floor(index / page.width), red, green, blue, alpha]);
    }
  }
  return found;
};

interface PageSource {
  readonly content: string;
  readonly cropBox: string;
  readonly mediaBox?: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
}

const bytesOf = ({ content, cropBox, mediaBox = '0 0 600 800', resources, objects }: PageSource): Uint8Array =>
  textPdfBytes({
    pages: [
      resources === undefined ? { content, mediaBox, entries: `/CropBox[${cropBox}]` } : { content, mediaBox, entries: `/CropBox[${cropBox}]`, resources },
    ],
    objects: objects ?? [],
  });

// One call on a freshly loaded document, so that no cache of an earlier call changes what it reads and charges, with the render memory it reserved with.
const observed = (source: PageSource, options: RenderPageOptions, memories: Array<RenderMemory> = []): RenderedPage =>
  renderPageObserved(loadDocument(bytesOf(source)), 0, { size: PPI_72, ...options }, memory => {
    memories.push(memory);
  });

// The bytes a call processes with no cap of its own, read from a budget that runs it.
const processedBytes = (source: PageSource): number => {
  const document = loadDocument(bytesOf(source));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

const RED = [255, 0, 0, 255] as const;
const GREEN = [0, 255, 0, 255] as const;
const BLUE = [0, 0, 255, 255] as const;
const BLACK = [0, 0, 0, 255] as const;
// An image that is not decoded is drawn as a placeholder in sRGB 128 128 128.
const GREY = [128, 128, 128, 255] as const;

const at = (column: number, row: number, colour: readonly [number, number, number, number]): Ink => [column, row, ...colour];

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

// An RGB profile of the 132 bytes of a header and a tag count, whose count field reads `count`: ICC.1:2022, 7.3.1 gives each tag a 12-byte record after the count, so no count above 0 fits.
const tagCountProfile = (count: number): TestObject => {
  const bytes = rawIccProfileBytes({ profileClass: 'mntr', colorSpace: 'RGB ', pcs: 'XYZ ', length: 132, tags: [] });
  new DataView(bytes.buffer).setUint32(128, count);
  return { number: 100, body: streamBody('/N 3/Filter/ASCIIHexDecode', `${hex(bytes)}>`) };
};

// A warning as a test expects it: the detail of a warning built from an error's message is matched by the part the renderer writes.
interface ExpectedWarning {
  readonly kind: RenderWarningKind;
  readonly detail: unknown;
  readonly reason?: string;
}

// The detail of a paint-not-drawn warning names the paint's draw event sequence; the rest is the message of the error that skipped it.
const paintNotDrawn = (sequence: number, reason?: string): ExpectedWarning => {
  const detail: unknown = expect.stringMatching(new RegExp(`^paint ${String(sequence)} is not drawn: `));
  return reason === undefined ? { kind: 'paint-not-drawn', detail } : { kind: 'paint-not-drawn', detail, reason };
};

// The detail of warnings-truncated starts with the count of warnings dropped.
const truncated = (dropped: number): ExpectedWarning => {
  const detail: unknown = expect.stringMatching(new RegExp(`^${String(dropped)} `));
  return { kind: 'warnings-truncated', detail };
};

// The warning of image XObject `name`, drawn as the grey placeholder because its JPXDecode filter is not decoded.
const placeholder = (name: string): ExpectedWarning => ({ kind: 'image-not-drawn', detail: `image ${name} is not drawn: its JPXDecode filter is not decoded` });

// The colour warning of a profile whose tag records run past its end, carrying the parser's reason.
const tableDetail: unknown = expect.stringContaining('tag table');
const TAG_TABLE_UNUSABLE: ExpectedWarning = { kind: 'icc-profile-unusable', detail: tableDetail, reason: 'tag-table-out-of-bounds' };

// The interpreter never reads the data of an image, so this is not a JPEG 2000 codestream.
const imageObject = (number: number): TestObject => ({
  number,
  body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray/Filter/JPXDecode', 'a'),
});

// A page whose ICCBased space has a profile of `count` tags, filling one pixel with 1 0 0 in it.
const profilePage = (count: number): PageSource => ({
  content: '/P cs 1 0 0 sc 0 0 1 1 re f',
  cropBox: '0 0 2 1',
  resources: '/ColorSpace<</P[/ICCBased 100 0 R]>>',
  objects: [tagCountProfile(count)],
});

const nestedStates = (depth: number): PageSource => ({ content: `1 0 0 rg 0 0 1 1 re f ${'q '.repeat(depth)}`, cropBox: '0 0 2 1' });

// Paints skipped under a maxRenderBytes of 0, which no coverage buffer fits, each warned of under its own draw event sequence.
const skippedPaints = (count: number): RenderedPage => observed({ content: '0 0 1 1 re f '.repeat(count), cropBox: '0 0 2 1' }, { maxRenderBytes: 0 });
const notDrawn = (count: number): Array<ExpectedWarning> => Array.from({ length: count }, (_, sequence) => paintNotDrawn(sequence, 'max-render-bytes'));

// A device x of 1e300 under a scale of 1e20 is past the largest double, so the paint's device coordinates are not finite.
const NOT_FINITE = `q 1${'0'.repeat(20)}. 0 0 1 0 0 cm 0 0 m 1${'0'.repeat(300)}. 0 l 0 1 l h f Q`;

// The records a rectangle fill such as `0 0 1 1 re f` holds: while it is flattened, its subpath mapped to device space, 80 bytes for each of its 4 points and 72 for each of its 5 verbs, 680, and its flattened subpath, 320 bytes and 96 for each of its 3 points, 608; once flattened, the 608 alone, beside its coverage buffer and the scan's scratch.
const RECT_FLATTENING = 680 + 608;
const RECT_FLAT = 608;

// The pixels a 1-point stroke from corner to corner of a 200 by 200 page darkens at 72 pixels per inch, recorded from a render at the default limits.
const INK_ACROSS = 598;
// The pixels a 1-point stroke from corner to corner of a 2048 by 1024 page darkens at 72 pixels per inch, recorded from a render at the default limits.
const INK_SPANNING = 6140;

// The triangle (1, 1), (5, 1), (1, 5) in user space, which on an 8 by 6 page at 72 pixels per inch is (1, 5), (5, 5), (1, 1) in device space: not a rectangle, so its clip node holds a mask.
const TRIANGLE_CLIP = '1 1 m 5 1 l 1 5 l h W n';

// The same page with the paint replaced by n, which paints nothing: every byte the interpreter charges for reading the two pages is the same, so the difference is what the paint charged.
const paintCharge = (path: string, paint: string): number => {
  const page = (operator: string): PageSource => ({ content: `${path} ${operator} Q 0 0 1 1 re f`, cropBox: '0 0 10 10' });
  return processedBytes(page(paint)) - processedBytes(page('n'));
};

// A stroke of the rectangle x 0 to 10, y 5 to 6 under a dash array of 65,537 entries in a graphics state parameter dictionary, or the same path ended by `operator`.
const longDash = (operator: string): PageSource => ({
  content: `q /D0 gs 1 w 0 5 10 1 re ${operator} Q 0 0 1 1 re f`,
  cropBox: '0 0 10 10',
  resources: '/ExtGState<</D0 100 0 R>>',
  objects: [{ number: 100, body: `<</D[[${' 1'.repeat(65_537)}] 0]>>` }],
});

describe('renderPage limits', () => {
  describe('what ends the page', () => {
    it('throws max-processed-bytes one byte below what the page processes, and draws the page at exactly that many', () => {
      const source = { content: '1 0 0 rg 0 0 1 1 re f 0 0 1 rg 1 0 1 1 re f', cropBox: '0 0 2 1' };
      const spent = processedBytes(source);
      const memories: Array<RenderMemory> = [];
      expect(ink(observed(source, { maxProcessedBytes: spent }, memories))).toStrictEqual([at(0, 0, RED), at(1, 0, BLUE)]);
      expect(() => observed(source, { maxProcessedBytes: spent - 1 }, memories)).toThrow(ResourceLimitError);
      expect(() => observed(source, { maxProcessedBytes: spent - 1 }, memories)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0, 0]);
    });

    it('throws max-render-pixels for a page one pixel past maxPixels and draws a page of exactly maxPixels', () => {
      // An 8 by 6 page at 72 pixels per inch is 48 pixels.
      const source = { content: '1 0 0 rg 0 0 1 1 re f', cropBox: '0 0 8 6' };
      expect(ink(observed(source, { maxPixels: 48 }))).toStrictEqual([at(0, 5, RED)]);
      expect(() => observed(source, { maxPixels: 47 })).toThrow(ResourceLimitError);
      expect(() => observed(source, { maxPixels: 47 })).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    });

    it('throws graphics-state-depth at the 65th nested q and draws the page at 64', () => {
      const drawn = observed(nestedStates(64), {});
      expect([ink(drawn), drawn.warnings]).toStrictEqual([[at(0, 0, RED)], []]);
      expect(() => observed(nestedStates(65), {})).toThrow(ResourceLimitError);
      expect(() => observed(nestedStates(65), {})).toThrow(expect.objectContaining({ reason: 'graphics-state-depth' }));
    });

    it('throws icc-tags for an ICCBased profile of 8,193 tags, where a damaged profile of 8,192 falls back with a warning', () => {
      // 8,192 tags is within the parser's limit, but their records do not fit in 132 bytes: that is damage, so the space falls back to DeviceRGB (ISO 32000-1:2008, 8.6.5.5) and 1 0 0 is red.
      const damaged = observed(profilePage(8192), {});
      expect([ink(damaged), damaged.warnings]).toStrictEqual([[at(0, 0, RED)], [TAG_TABLE_UNUSABLE]]);
      // 8,193 tags passes the limit, which the colour resolver lets out rather than falling back.
      expect(() => observed(profilePage(8193), {})).toThrow(ResourceLimitError);
      expect(() => observed(profilePage(8193), {})).toThrow(expect.objectContaining({ reason: 'icc-tags' }));
    });
  });

  describe('what skips one object', () => {
    it("skips a fill whose buffers pass maxRenderBytes and draws a smaller fill on the same page, and draws both at exactly the larger fill's bytes", () => {
      // The blue fill covers the 10 by 8 page: its flat records, an 80-byte coverage buffer and the accumulate scan's 8 bytes per cell of its 10 by 8 box, 608 + 80 + 640 = 1,328 bytes at once, more than the 1,288 it holds while it is flattened.
      // The red fill covers one pixel: the 1,288 bytes it holds while it is flattened are more than 608 + 1 + 8 once it is.
      const source = { content: '0 0 1 rg 0 0 10 8 re f 1 0 0 rg 1 0 1 1 re f', cropBox: '0 0 10 8' };
      expect(RECT_FLATTENING).toBe(1288);
      const memories: Array<RenderMemory> = [];
      const whole = observed(source, { maxRenderBytes: RECT_FLAT + 80 + 640 }, memories);
      // The red pixel is device column 1 of the bottom row, 7 × 10 + 1 in reading order.
      expect([ink(whole), whole.warnings]).toStrictEqual([
        Array.from({ length: 80 }, (_, index) => at(index % 10, Math.floor(index / 10), index === 71 ? RED : BLUE)),
        [],
      ]);
      const skipped = observed(source, { maxRenderBytes: RECT_FLAT + 80 + 640 - 1 }, memories);
      expect([ink(skipped), skipped.warnings]).toStrictEqual([[at(1, 7, RED)], [paintNotDrawn(0, 'max-render-bytes')]]);
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0]);
    });

    it('skips every paint under a clip whose mask does not fit, with one warning, and draws the paints outside it', () => {
      // Draw events: the green fill 0, the clip 1, the red fill 2, the blue fill 3 and the black fill 4, on a 24 by 18 page.
      // The triangle (1, 1), (17, 1), (1, 17) in user space is (1, 17), (17, 17), (1, 1) in device space; its mask covers its device box, x 1 to 17 and y 1 to 17: 256 bytes, held while its node is in the chain.
      // While it is flattened it holds its mapped subpath, 3 points × 80 + 4 verbs × 72 = 528 bytes, and its flattened subpath, 320 + 2 points × 96 = 512; then the 512, the mask and the accumulate scan's 256 × 8 = 2,048 bytes of scratch, so 512 + 256 + 2,048 = 2,816 bytes at once.
      // Under it the red and blue fills each need 256 + 1,288 = 1,544 bytes; outside it the green and black fills need 1,288.
      const source = {
        content: '0 1 0 rg 22 0 2 1 re f q 1 1 m 17 1 l 1 17 l h W n 1 0 0 rg 1 1 1 2 re f 0 0 1 rg 3 1 1 1 re f Q 0 0 0 rg 23 17 1 1 re f',
        cropBox: '0 0 24 18',
      };
      const memories: Array<RenderMemory> = [];
      const whole = observed(source, { maxRenderBytes: 512 + 256 + 2048 }, memories);
      // The red fill is device x 1 to 2 and y 15 to 17, the blue x 3 to 4 and y 16 to 17, both inside the triangle, whose hypotenuse is the device line y = x.
      expect([ink(whole), whole.warnings]).toStrictEqual([
        [at(23, 0, BLACK), at(1, 15, RED), at(1, 16, RED), at(3, 16, BLUE), at(22, 17, GREEN), at(23, 17, GREEN)],
        [],
      ]);
      // One byte under, the mask's 256 bytes are reserved and the scan's 2,048 refused, so the mask is released, the red fill is skipped with the warning and the blue fill under the same node is skipped without one.
      const skipped = observed(source, { maxRenderBytes: 512 + 256 + 2048 - 1 }, memories);
      expect([ink(skipped), skipped.warnings]).toStrictEqual([
        [at(23, 0, BLACK), at(22, 17, GREEN), at(23, 17, GREEN)],
        [paintNotDrawn(2, 'max-render-bytes')],
      ]);
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0]);
    });

    it('skips a fill and stroke whose stroke passes maxRenderBytes whole, leaving no fill behind, and draws both at exactly the bytes they hold together', () => {
      // Draw events: the B paint 0 and the green fill 1.
      // The blue fill of B covers device x 2 to 6 and y 1 to 5: a 16-byte coverage buffer, held while the stroke is built and scanned, since fill and stroke are composited once as one object.
      // The red stroke, 2 wide with mitred corners, is built from the flattened rectangle, 608 bytes, and the lines of its four sides, 320 bytes each, while it makes its outline of two contours, each of four points at 96 bytes and a contour record of 320, 704: together 16 + 608 + 1,280 + 1,408 = 3,312 bytes, the paint's peak.
      // Its outline is then scanned with only the fill's coverage beside it, over x 1 to 7 and y 0 to 6 in the overlapping mode: 16 + 1,408 + a 36-byte coverage buffer, 8 bytes per column of its 6 columns, 1,036 to order crossings and 128 for each of the 4 vertical edges, 3,056; the green fill needs 1,288.
      const source = { content: '0 0 1 rg 1 0 0 RG 2 w 2 1 4 4 re B 0 1 0 rg 7 5 1 1 re f', cropBox: '0 0 8 6' };
      const memories: Array<RenderMemory> = [];
      const whole = observed(source, { maxRenderBytes: 3312 }, memories);
      const stroke = [0, 1, 2, 3, 4, 5].flatMap(row =>
        [1, 2, 3, 4, 5, 6].map(column => at(column, row, row >= 2 && row <= 3 && column >= 3 && column <= 4 ? BLUE : RED)),
      );
      expect([ink(whole), whole.warnings]).toStrictEqual([[...stroke.slice(0, 6), at(7, 0, GREEN), ...stroke.slice(6)], []]);
      // One byte under, the stroke's buffers are refused while the fill's coverage is held: neither part is written, and the paint is warned of as not drawn.
      const skipped = observed(source, { maxRenderBytes: 3311 }, memories);
      expect([ink(skipped), skipped.warnings]).toStrictEqual([[at(7, 0, GREEN)], [paintNotDrawn(0, 'max-render-bytes')]]);
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0]);
    });

    it('draws a stroke across a page of more than 16,384 pixels with one row of scan scratch, and skips it one byte under', () => {
      // The stroke's box is the 200 by 200 page. Its scan holds its coverage, 40,000 bytes, beside the 1,984 bytes of its outline's records, and scans the box one row at a time: 200 eight-byte cells and 128 bytes for each of the outline's six edges, 2,368, so 44,352 bytes at once, where integrating the whole box would take 320,000 bytes of scratch.
      const source = { content: '1 w 0 0 m 200 200 l S', cropBox: '0 0 200 200' };
      const memories: Array<RenderMemory> = [];
      const unbounded = observed(source, {}, memories);
      expect([ink(unbounded).length, unbounded.warnings]).toStrictEqual([INK_ACROSS, []]);
      const whole = observed(source, { maxRenderBytes: 44_352 }, memories);
      expect([whole.rgba, whole.warnings]).toStrictEqual([unbounded.rgba, []]);
      const skipped = observed(source, { maxRenderBytes: 44_351 }, memories);
      expect([ink(skipped), skipped.warnings]).toStrictEqual([[], [paintNotDrawn(0, 'max-render-bytes')]]);
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0, 0]);
    });

    it('draws a page-spanning stroke under seven page-spanning clip masks with every limit at its default', () => {
      // The page is 2048 by 1024 pixels, the default maxPixels, and the default maxRenderBytes is 16 bytes for each of them. The seven nested masks hold 7 bytes a pixel and the stroke's coverage 1 more, so integrating the stroke's box at 8 bytes a cell would pass that limit with the records of the paths; the row scan holds one row of cells and its edges.
      const clips = '0 0 m 2048 0 l 2048 1024 l 0.5 1024 l h W n '.repeat(7);
      const box = { cropBox: '0 0 2048 1024', mediaBox: '0 0 2048 1024' };
      const memories: Array<RenderMemory> = [];
      const bare = ink(observed({ content: '1 w 0 0 m 2048 1024 l S', ...box }, {}, memories));
      expect(bare.length).toBe(INK_SPANNING);
      const clipped = observed({ content: `${clips}1 w 0 0 m 2048 1024 l S`, ...box }, {}, memories);
      expect([ink(clipped), clipped.warnings]).toStrictEqual([bare, []]);
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0]);
    });

    it('skips a fill whose device coordinates are not finite, with a warning without a reason, and draws the fills around it', () => {
      const page = observed({ content: `1 0 0 rg 0 0 1 1 re f ${NOT_FINITE} 0 0 1 rg 1 0 1 1 re f`, cropBox: '0 0 2 1' }, {});
      expect([ink(page), page.warnings]).toStrictEqual([[at(0, 0, RED), at(1, 0, BLUE)], [paintNotDrawn(1)]]);
    });
  });

  describe('charges for work a limit ends', () => {
    // A curve 3e8 pixels across, closed, flattens past 65,536 segments: the closure and 65,536 segments of the curve are emitted and the next one throws, 65,537 × 16 bytes. The 1,025 lines after it take the path past 1,024 segments, which the coverage mode test decides without a step.
    it('charges a fill the segments flattening emitted before it passed the segment limit', () => {
      const curve = `q 300000000 0 0 300000000 0 0 cm 0 0 m 0.25 0.5 0.75 0.5 1 0 c${' 1 0 l'.repeat(1025)} h`;
      expect(paintCharge(curve, 'f')).toBe(65_537 * 16);
    });

    // The rectangle x 0 to 1e6, y 5 to 6 flattens to three lines and a closure; the dash [0.001] reads its one entry and takes 65,537 steps along the first side before the step limit throws: (4 + 1 + 65,537) × 16 bytes.
    it('charges a stroke the segments and dash steps it took before it passed the dash step limit', () => {
      expect(paintCharge('q [0.001] 0 d 1 w 0 5 1000000 1 re', 'S')).toBe((4 + 1 + 65_537) * 16);
    });

    // A graphics state parameter dictionary's dash array, an object of its own, can hold more entries than an operand array: one of 65,537 is refused before a step is taken, after the rectangle's four segments are flattened and every entry is read, (4 + 65,537) × 16 bytes.
    it('charges a stroke the entries of a dash array past the dash step limit', () => {
      expect(processedBytes(longDash('S')) - processedBytes(longDash('n'))).toBe((4 + 65_537) * 16);
    });

    // The triangle lies beyond the page's bottom left corner, where the guard band projects every point to one and flattening emits nothing; the coverage mode test still takes three steps in one sweep of three pieces, a byte each.
    it('charges the coverage mode test of a fill wholly off the page', () => {
      expect(paintCharge('q -100 -100 m -90 -100 l -95 -90 l', 'f')).toBe(6);
    });
  });

  describe('warnings through the page', () => {
    it('keeps one warning per kind and subject: an image drawn twice warns once, a second image warns again', () => {
      const page = observed(
        {
          content: 'q /A Do Q q 1 0 0 1 1 0 cm /A Do Q q 1 0 0 1 2 0 cm /B Do Q',
          cropBox: '0 0 4 1',
          resources: '/XObject<</A 100 0 R/B 101 0 R>>',
          objects: [imageObject(100), imageObject(101)],
        },
        {},
      );
      expect([ink(page), page.warnings]).toStrictEqual([
        [at(0, 0, GREY), at(1, 0, GREY), at(2, 0, GREY)],
        [placeholder('/A (100 0 R)'), placeholder('/B (101 0 R)')],
      ]);
    });

    it('keeps 256 distinct warnings in order with no warnings-truncated warning', () => {
      expect(MAX_RENDER_WARNINGS).toBe(256);
      const page = skippedPaints(256);
      expect([ink(page), page.warnings]).toStrictEqual([[], notDrawn(256)]);
    });

    it('keeps the first 256 of 257 distinct warnings and adds warnings-truncated counting the one dropped', () => {
      expect(skippedPaints(257).warnings).toStrictEqual([...notDrawn(256), truncated(1)]);
    });

    it('counts three dropped warnings past the first 256', () => {
      expect(skippedPaints(259).warnings).toStrictEqual([...notDrawn(256), truncated(3)]);
    });

    it("forwards a colour warning's reason and a skipped paint's reason, and gives a warning without one no reason", () => {
      // Under 1,288 bytes the red fill of one pixel fits, as it holds that much only while it is flattened, and so does the image's placeholder, while the blue fill of 88 pixels needs 608 + 88 + 88 × 8 = 1,400 once it is flattened.
      const page = observed(
        {
          content: '/P cs 1 0 0 sc 0 0 1 1 re f 0 0 1 rg 1 0 88 1 re f q 1 0 0 1 89 0 cm /A Do Q',
          cropBox: '0 0 90 1',
          resources: '/ColorSpace<</P[/ICCBased 100 0 R]>>/XObject<</A 101 0 R>>',
          objects: [tagCountProfile(8192), imageObject(101)],
        },
        { maxRenderBytes: RECT_FLATTENING },
      );
      expect([ink(page), page.warnings]).toStrictEqual([
        [at(0, 0, RED), at(89, 0, GREY)],
        [TAG_TABLE_UNUSABLE, paintNotDrawn(1, 'max-render-bytes'), placeholder('/A (101 0 R)')],
      ]);
    });
  });

  describe('the render byte gauge', () => {
    // Draw events: the green fill 0, the clip 1, the red fill 2 and the blue fill 3; the content ends with the clip's node still in the chain.
    // The green fill, before the clip, is device x 6 to 8 and y 5 to 6: 1,288 bytes while it is flattened, more than its flat records, its 2-byte coverage buffer and the accumulate scan's 8 bytes per cell of its 2 by 1 box once it is.
    // The clip's mask covers the triangle's device box, x 1 to 5 and y 1 to 5: 16 bytes, held from its build to the end of the call.
    // Building it holds 528 bytes of mapped records and 512 of flat ones while it is flattened, then the 512, the mask and the accumulate scan's 8 bytes per cell of that 4 by 4 box, 512 + 16 + 128 = 656 bytes.
    // The red path is the rectangle x 1 to 2, y 3 to 5 in device space twice, two contours that overlap, so it is scanned in overlapping mode; flattened, its two rectangles hold 2 × 608 = 1,216 bytes.
    // Its band is its pixel box within the mask's box, 1 by 2, so its coverage buffer is 2 bytes, and the overlapping scan reserves 8 bytes per column of its 1-column box, 1,036 bytes to order crossings and 128 for each of its 4 vertical edges, 1,556.
    // While it is drawn the mask, its flat records, its coverage and the scan's scratch are held at once: 16 + 1,216 + 2 + 1,556 = 2,790 bytes, the page's peak, more than the 16 + 2 × 1,288 it holds while it is flattened.
    // The blue fill, x 3 to 4 and y 4 to 5, holds 16 + 1,288 bytes.
    const PEAK = 2790;
    const source = { content: `0 1 0 rg 6 0 2 1 re f q ${TRIANGLE_CLIP} 1 0 0 rg 1 1 1 2 re 1 1 1 2 re f 0 0 1 rg 3 1 1 1 re f`, cropBox: '0 0 8 6' };

    it('draws the page whole at exactly its peak bytes, and skips only the paint that reaches the peak one byte under', () => {
      const memories: Array<RenderMemory> = [];
      const whole = observed(source, { maxRenderBytes: PEAK }, memories);
      expect([ink(whole), whole.warnings]).toStrictEqual([[at(1, 3, RED), at(1, 4, RED), at(3, 4, BLUE), at(6, 5, GREEN), at(7, 5, GREEN)], []]);
      const skipped = observed(source, { maxRenderBytes: PEAK - 1 }, memories);
      expect([ink(skipped), skipped.warnings]).toStrictEqual([[at(3, 4, BLUE), at(6, 5, GREEN), at(7, 5, GREEN)], [paintNotDrawn(2, 'max-render-bytes')]]);
      // The mask's node is still in the chain when the content ends, so only the release at the end of the call returns its 16 bytes.
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0]);
    });

    it('releases a held clip mask when the processed-bytes meter ends the call mid-page', () => {
      // A text show in a font with no program asks fontProvider for one while its paint is drawn under the clip, where the mask's 16 bytes are the only ones held.
      const resources = '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
      const head = `q ${TRIANGLE_CLIP} 1 0 0 rg 1 1 1 1 re f BT /F1 1 Tf 2 2 Td (A) Tj ET `;
      const throughText = { content: head, cropBox: '0 0 8 6', resources };
      const whole = { content: `${head}${'1 1 1 1 re f '.repeat(40)}`, cropBox: '0 0 8 6', resources };
      // A cap halfway between what the page processes up to the end of the text and what it processes whole falls among the 40 fills after the text, all under the clip.
      const cap = Math.floor((processedBytes(throughText) + processedBytes(whole)) / 2);
      const memories: Array<RenderMemory> = [];
      const heldAtText: Array<number> = [];
      const fontProvider = (): undefined => {
        heldAtText.push(memories.at(-1)?.usedBytes ?? -1);
        return undefined;
      };
      const call = (): RenderedPage => observed(whole, { maxProcessedBytes: cap, fontProvider }, memories);
      expect(call).toThrow(ResourceLimitError);
      expect(call).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
      // Each call reached the text with the mask held, and threw after it with nothing left reserved.
      expect(heldAtText).toStrictEqual([16, 16]);
      expect(memories.map(memory => memory.usedBytes)).toStrictEqual([0, 0]);
    });
  });
});
