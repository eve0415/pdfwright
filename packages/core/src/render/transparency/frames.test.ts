import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { ColourMode, NamedColorants } from '../colour/renderColour.ts';
import type { CoverageMask, Raster } from '../composite.ts';
import type { Bounds } from '../path.ts';
import type { RenderedPage } from '../renderPage.ts';
import type { FrameEntry, FrameParts } from './frames.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { operationBudgets, withBudgets } from '../../operation/operation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { compositeBand, compositeColours, compositeKnockout } from '../composite.ts';
import { RenderCharges } from '../page/renderCharges.ts';
import { RenderMemory } from '../renderMemory.ts';
import { renderPageObserved } from '../renderPage.ts';

import { alphaByte, clampAlpha, DISCARD, FILL_HEADROOM_BYTES, FILL_RECORD_BYTES, FRAME_CHARGE_BYTES, Frames, BUFFER_RECORD_BYTES } from './frames.ts';
import { SoftMasks } from './softMasks.ts';

type Pixel = readonly [red: number, green: number, blue: number, alpha: number];

const WIDTH = 4;
const HEIGHT = 3;
const PAGE: Bounds = { left: 0, top: 0, right: WIDTH, bottom: HEIGHT };

const WHITE: Pixel = [255, 255, 255, 255];
const CLEAR: Pixel = [0, 0, 0, 0];
const RED: Pixel = [255, 0, 0, 255];
const BLUE: Pixel = [0, 0, 255, 255];

// The whole RGBA buffer of a grid `width` pixels wide and `height` tall with each listed pixel (column, row) in its colour and the rest `paper`.
const grid = (width: number, height: number, inked: ReadonlyArray<readonly [column: number, row: number, colour: Pixel]>, paper: Pixel): Array<number> =>
  Array.from({ length: width * height }, (_, index) => inked.find(([column, row]) => row * width + column === index)?.[2] ?? paper).flat();

// The page's buffer with the listed pixels inked over paper.
const pixels = (inked: ReadonlyArray<readonly [column: number, row: number, colour: Pixel]>, paper: Pixel = WHITE): Array<number> =>
  grid(WIDTH, HEIGHT, inked, paper);

// Full coverage over `band`.
const solid = ({ left, top, right, bottom }: Bounds): Uint8Array => new Uint8Array((right - left) * (bottom - top)).fill(255);

const UNLIMITED = Number.MAX_SAFE_INTEGER;

interface SceneOptions {
  readonly paper?: Pixel;
  readonly maxRenderBytes?: number;
  readonly maxProcessedBytes?: number;
  readonly mode?: ColourMode;
  readonly paintColorants?: NamedColorants;
}

// A page of WIDTH by HEIGHT pixels in `paper`, its frames and the operation budgets the frames charge.
const sceneOf = ({ paper = WHITE, maxRenderBytes, maxProcessedBytes = UNLIMITED, mode = 'page', paintColorants = 'left-out' }: SceneOptions = {}) => {
  const rgba = Uint8ClampedArray.from(pixels([], paper));
  const memory = new RenderMemory({ maxRenderBytes });
  const colours = { mode, paintColorants } satisfies FrameParts['colours'];
  const budgets = operationBudgets({ maxProcessedBytes, maxImageBytes: UNLIMITED });
  const frames = new Frames({
    rgba,
    width: WIDTH,
    height: HEIGHT,
    memory,
    charges: new RenderCharges(),
    colours,
    masks: new SoftMasks(memory),
    pageBox: { left: 0, top: 0, right: WIDTH, bottom: HEIGHT },
    warn: () => undefined,
  });
  const run = <T>(work: () => T): T => withBudgets(budgets, work);
  return {
    rgba,
    memory,
    colours,
    frames,
    run,
    // The processed bytes charged so far.
    charged: (): number => budgets.meter.used,
    // Pushes each entry in order.
    enter: (...entries: ReadonlyArray<FrameEntry>): void => {
      for (const entry of entries) {
        frames.push(entry);
      }
    },
    // Pushes a group's buffer over `box` composited back at `alpha`.
    begin: (box: Bounds, alpha: number): void => {
      frames.push(run(() => frames.groupEntry(box, alpha)));
    },
    end: (): void => {
      run(() => {
        frames.pop();
      });
    },
    // Composites `colour` through full coverage over `band`.
    paint: (band: Bounds, colour: Pixel): void => {
      run(() => {
        frames.target.composite(band, solid(band), colour);
      });
    },
    page: (): Array<number> => [...rgba],
    buffer: (): Array<number> => [...frames.frame.raster.rgba],
  };
};

// Records what `read` returns each time `note` is called.
const watch = <T>(read: () => T) => {
  const seen: Array<T> = [];
  return {
    note: () => {
      seen.push(read());
    },
    seen,
  };
};

// A copy of the page's buffer as a raster to composite into.
const onPage = (rgba: Uint8ClampedArray): Raster => ({ rgba, box: boxOf(WIDTH, rgba.length / 4 / WIDTH) });

// A box at the page's origin `width` by `height` pixels.
const boxOf = (width: number, height: number): Bounds => ({ left: 0, top: 0, right: width, bottom: height });

describe('constants', () => {
  it('names the bytes a buffered frame reserves and charges and the headroom its box leaves free', () => {
    expect({ BUFFER_RECORD_BYTES, FRAME_CHARGE_BYTES, FILL_HEADROOM_BYTES, FILL_RECORD_BYTES }).toStrictEqual({
      BUFFER_RECORD_BYTES: 1024,
      FRAME_CHARGE_BYTES: 256,
      FILL_HEADROOM_BYTES: 9,
      FILL_RECORD_BYTES: 1288,
    });
  });
});

describe('alpha constants', () => {
  it('clamps an alpha to 0 to 1 and takes one that is not a number as 0', () => {
    expect([1.5, -0.5, Number.NaN, 0.3, 0, 1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map(clampAlpha)).toStrictEqual([1, 0, 0, 0.3, 0, 1, 1, 0]);
  });

  // 0.001 × 255 = 0.255, 0.26 × 255 = 66.3 and 0.25 × 255 = 63.75 round to 0, 66 and 64, where rounding up would give 1, 67 and 64 and rounding down 0, 66 and 63.
  it('rounds a clamped alpha to a byte', () => {
    expect([0.3, 1.5, -1, Number.NaN, 0.5, 1, 0, 0.001, 0.26, 0.25].map(alphaByte)).toStrictEqual([77, 255, 0, 0, 128, 255, 0, 0, 66, 64]);
  });
});

describe('the alpha folded into paints', () => {
  it('is 1 on the page', () => {
    const { frames } = sceneOf();
    expect({ folded: frames.folded, depth: frames.depth, kind: frames.frame.kind }).toStrictEqual({ folded: 1, depth: 0, kind: 'page' });
  });

  it('multiplies the alphas of nested direct groups outermost first and restores each on pop', () => {
    const { frames } = sceneOf();
    const { note, seen } = watch(() => frames.folded);
    note();
    frames.push({ kind: 'direct', alpha: 0.5 });
    note();
    frames.push({ kind: 'direct', alpha: 0.4 });
    note();
    frames.pop();
    note();
    frames.pop();
    note();
    expect(seen).toStrictEqual([1, 0.5, 0.2, 0.5, 1]);
  });

  it('multiplies three alphas as ((1 × a) × b) × c', () => {
    const scene = sceneOf();
    const { frames } = scene;
    scene.enter({ kind: 'direct', alpha: 0.1 }, { kind: 'direct', alpha: 0.2 }, { kind: 'direct', alpha: 0.3 });
    expect(frames.folded).toBe(0.006000000000000001);
  });

  it('restarts at 1 inside a buffer and returns to the folded alpha outside it when the buffer is popped', () => {
    const scene = sceneOf();
    const { frames } = scene;
    const { note, seen } = watch(() => frames.folded);
    frames.push({ kind: 'direct', alpha: 0.5 });
    scene.begin(PAGE, 255);
    note();
    frames.push({ kind: 'direct', alpha: 0.4 });
    note();
    frames.pop();
    note();
    scene.end();
    note();
    frames.pop();
    note();
    expect(seen).toStrictEqual([1, 0.4, 1, 0.5, 1]);
  });

  it('keeps the innermost buffer as the frame under direct groups', () => {
    const scene = sceneOf();
    const { frames } = scene;
    scene.begin(PAGE, 255);
    const group = frames.frame;
    frames.push({ kind: 'direct', alpha: 0.5 });
    expect({ same: frames.frame === group, kind: group.kind, depth: frames.depth }).toStrictEqual({ same: true, kind: 'group', depth: 2 });
  });
});

describe('discarded content', () => {
  it('is discarding while a discard entry is held and counts nested ones', () => {
    const { frames } = sceneOf();
    const { note, seen } = watch(() => frames.discarding);
    note();
    frames.push(DISCARD);
    note();
    frames.push(DISCARD);
    note();
    frames.pop();
    note();
    frames.pop();
    note();
    expect(seen).toStrictEqual([false, true, true, true, false]);
  });

  it('stays discarding while a direct group inside it is popped', () => {
    const scene = sceneOf();
    const { frames } = scene;
    scene.enter(DISCARD, { kind: 'direct', alpha: 0.5 });
    frames.pop();
    expect(frames.discarding).toBe(true);
    frames.pop();
    expect(frames.discarding).toBe(false);
  });

  it('does not change the folded alpha', () => {
    const scene = sceneOf();
    const { frames } = scene;
    scene.enter({ kind: 'direct', alpha: 0.5 }, DISCARD);
    const inside = frames.folded;
    frames.pop();
    expect({ inside, after: frames.folded }).toStrictEqual({ inside: 0.5, after: 0.5 });
  });
});

describe('painting on the page', () => {
  const paper = pixels([
    [1, 1, [10, 20, 30, 200]],
    [2, 1, [100, 50, 0, 128]],
  ]);

  it('composites a band into the page as compositeBand does and charges nothing', () => {
    const scene = sceneOf();
    scene.rgba.set(paper);
    const expected = Uint8ClampedArray.from(scene.rgba);
    const band = { left: 1, top: 1, right: 3, bottom: 2 };
    const coverage = Uint8Array.of(255, 128);
    scene.run(() => {
      scene.frames.target.composite(band, coverage, [255, 0, 0, 100]);
    });
    compositeBand(onPage(expected), band, coverage, [255, 0, 0, 100]);
    expect(scene.page()).not.toStrictEqual(paper);
    expect({ page: scene.page(), charged: scene.charged(), dirty: scene.frames.frame.dirty }).toStrictEqual({
      page: [...expected],
      charged: 0,
      dirty: undefined,
    });
  });

  it('writes the bytes a red band at 100 of 255 gives over each backdrop', () => {
    const scene = sceneOf();
    scene.rgba.set(paper);
    const band = { left: 1, top: 1, right: 3, bottom: 2 };
    scene.run(() => {
      scene.frames.target.composite(band, solid(band), [255, 0, 0, 100]);
    });
    expect(scene.page()).toStrictEqual(
      pixels([
        [1, 1, [121, 11, 16, 222]],
        [2, 1, [187, 22, 0, 178]],
      ]),
    );
  });

  it('composites a fill and a stroke as compositeKnockout does and charges nothing', () => {
    const scene = sceneOf();
    scene.rgba.set(paper);
    const expected = Uint8ClampedArray.from(scene.rgba);
    const fill = { band: { left: 0, top: 1, right: 3, bottom: 2 }, coverage: Uint8Array.of(255, 200, 100), colour: [255, 0, 0, 180] as const };
    const stroke = { band: { left: 1, top: 1, right: 4, bottom: 2 }, coverage: Uint8Array.of(90, 255, 30), colour: [0, 0, 255, 220] as const };
    scene.run(() => {
      scene.frames.target.knockout(fill, stroke);
    });
    compositeKnockout(onPage(expected), fill, stroke);
    expect(scene.page()).not.toStrictEqual(paper);
    expect({ page: scene.page(), charged: scene.charged(), dirty: scene.frames.frame.dirty }).toStrictEqual({
      page: [...expected],
      charged: 0,
      dirty: undefined,
    });
  });

  it('composites per-pixel colours as compositeColours does and charges nothing', () => {
    const scene = sceneOf();
    scene.rgba.set(paper);
    const expected = Uint8ClampedArray.from(scene.rgba);
    const band = { left: 1, top: 1, right: 4, bottom: 2 };
    const coverage = Uint8Array.of(255, 128, 255);
    const colours = Uint8Array.of(10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 64);
    scene.run(() => {
      scene.frames.target.compositeColours(band, coverage, colours, 200);
    });
    compositeColours(onPage(expected), band, coverage, colours, 200);
    expect(scene.page()).not.toStrictEqual(paper);
    expect({ page: scene.page(), charged: scene.charged(), dirty: scene.frames.frame.dirty }).toStrictEqual({
      page: [...expected],
      charged: 0,
      dirty: undefined,
    });
  });

  it('keeps the page as the frame under a direct group and a discard entry', () => {
    const scene = sceneOf();
    scene.enter({ kind: 'direct', alpha: 0.5 }, DISCARD);
    scene.paint({ left: 0, top: 0, right: 1, bottom: 1 }, RED);
    expect({ page: scene.page(), kind: scene.frames.frame.kind, box: scene.frames.box, target: scene.frames.target.box }).toStrictEqual({
      page: pixels([[0, 0, RED]]),
      kind: 'page',
      box: PAGE,
      target: PAGE,
    });
  });

  it('multiplies each pixel by the paint mask, cuts the band to a mask that is 0 outside its box and charges the pixels it composites', () => {
    const scene = sceneOf();
    const mask: CoverageMask = { bytes: Uint8Array.of(255, 128, 0, 255), box: { left: 0, top: 0, right: 2, bottom: 2 }, outside: 0 };
    scene.frames.paintMask = mask;
    scene.paint({ left: 0, top: 0, right: 3, bottom: 2 }, RED);
    expect({ page: scene.page(), charged: scene.charged(), dirty: scene.frames.frame.dirty }).toStrictEqual({
      page: pixels([
        [0, 0, RED],
        [1, 0, [255, 127, 127, 255]],
        [1, 1, RED],
      ]),
      charged: 1,
      dirty: { left: 0, top: 0, right: 2, bottom: 2 },
    });
  });

  it('leaves the pixels outside the box of a mask that is 255 outside it to the paint', () => {
    const scene = sceneOf();
    scene.frames.paintMask = { bytes: Uint8Array.of(0), box: { left: 0, top: 0, right: 1, bottom: 1 }, outside: 255 };
    scene.paint({ left: 0, top: 0, right: 4, bottom: 1 }, RED);
    expect({ page: scene.page(), charged: scene.charged() }).toStrictEqual({
      page: pixels([
        [1, 0, RED],
        [2, 0, RED],
        [3, 0, RED],
      ]),
      charged: 1,
    });
  });
});

describe('painting in a group buffer', () => {
  const BOX: Bounds = { left: 1, top: 1, right: 3, bottom: 3 };

  it('writes inside the box only, leaves the page until the group ends and then composites its dirty area at the group alpha', () => {
    const scene = sceneOf();
    scene.begin(BOX, 77);
    scene.paint({ left: 0, top: 0, right: 4, bottom: 2 }, RED);
    const during = { page: scene.page(), buffer: scene.buffer(), dirty: scene.frames.frame.dirty, box: scene.frames.box, target: scene.frames.target.box };
    scene.end();
    expect({ during, after: scene.page(), kind: scene.frames.frame.kind, box: scene.frames.target.box }).toStrictEqual({
      during: {
        page: pixels([]),
        buffer: grid(
          2,
          2,
          [
            [0, 0, RED],
            [1, 0, RED],
          ],
          CLEAR,
        ),
        dirty: { left: 1, top: 1, right: 3, bottom: 2 },
        box: BOX,
        target: BOX,
      },
      after: pixels([
        [1, 1, [255, 178, 178, 255]],
        [2, 1, [255, 178, 178, 255]],
      ]),
      kind: 'page',
      box: PAGE,
    });
  });

  it('gives the later colour at the group alpha where two opaque fills overlap, not a darker one', () => {
    const scene = sceneOf();
    scene.begin(BOX, 77);
    scene.paint({ left: 1, top: 1, right: 3, bottom: 2 }, RED);
    scene.paint({ left: 2, top: 1, right: 4, bottom: 2 }, BLUE);
    scene.end();
    expect(scene.page()).toStrictEqual(
      pixels([
        [1, 1, [255, 178, 178, 255]],
        [2, 1, [178, 178, 255, 255]],
      ]),
    );
  });

  it('gives a group over a transparent page its alpha as the pixel alpha', () => {
    const scene = sceneOf({ paper: CLEAR });
    scene.begin(BOX, 77);
    scene.paint({ left: 1, top: 1, right: 2, bottom: 2 }, RED);
    scene.end();
    expect(scene.page()).toStrictEqual(pixels([[1, 1, [255, 0, 0, 77]]], CLEAR));
  });

  it('composites the union of the areas written, not the first or the last', () => {
    const scene = sceneOf();
    scene.begin(PAGE, 255);
    scene.paint({ left: 0, top: 0, right: 1, bottom: 1 }, RED);
    scene.paint({ left: 3, top: 2, right: 4, bottom: 3 }, BLUE);
    const dirty = scene.frames.frame.dirty;
    scene.end();
    expect({ dirty, page: scene.page() }).toStrictEqual({
      dirty: PAGE,
      page: pixels([
        [0, 0, RED],
        [3, 2, BLUE],
      ]),
    });
  });

  it('composites nothing and charges nothing at the end of a group that was never written', () => {
    const scene = sceneOf();
    scene.begin(BOX, 255);
    const before = scene.charged();
    scene.end();
    expect({ page: scene.page(), added: scene.charged() - before, used: scene.memory.usedBytes }).toStrictEqual({ page: pixels([]), added: 0, used: 0 });
  });

  // The outer group is composited back at 128 and the inner at 77, and blue is painted in the outer group only, so that taking one group's alpha for the other's gives other bytes.
  // The opaque red of the inner buffer goes onto the transparent outer buffer at 77, (255, 0, 0, 77), and that onto white at 128: a source alpha of 128 × 77 / 255 = 38.65 of 255, green and blue 255 × (255 − 38.65) / 255 = 216.35, so 216.
  // The opaque blue of the outer buffer goes onto white at 128: red and green 255 × (255 − 128) / 255 = 127, where 77 would give 178.
  it('composites a group inside another onto the outer buffer, and the outer onto the page when it ends', () => {
    const scene = sceneOf();
    scene.begin(PAGE, 128);
    const outer = scene.frames.frame;
    scene.paint({ left: 0, top: 0, right: 1, bottom: 1 }, BLUE);
    scene.begin(BOX, 77);
    scene.paint({ left: 1, top: 1, right: 3, bottom: 2 }, RED);
    scene.end();
    const middle = { page: scene.page(), outer: [...outer.raster.rgba], dirty: outer.dirty, current: scene.frames.frame === outer };
    scene.end();
    expect({ middle, page: scene.page() }).toStrictEqual({
      middle: {
        page: pixels([]),
        outer: pixels(
          [
            [0, 0, BLUE],
            [1, 1, [255, 0, 0, 77]],
            [2, 1, [255, 0, 0, 77]],
          ],
          CLEAR,
        ),
        dirty: { left: 0, top: 0, right: 3, bottom: 2 },
        current: true,
      },
      page: pixels([
        [0, 0, [127, 127, 255, 255]],
        [1, 1, [255, 216, 216, 255]],
        [2, 1, [255, 216, 216, 255]],
      ]),
    });
  });

  it('does not composite the part of an inner group that lies outside the outer box, and charges nothing for it', () => {
    const scene = sceneOf();
    scene.begin(BOX, 255);
    scene.begin(PAGE, 255);
    scene.paint({ left: 0, top: 0, right: 1, bottom: 1 }, RED);
    const before = scene.charged();
    scene.end();
    const outer = scene.frames.frame.dirty;
    scene.end();
    expect({ page: scene.page(), added: scene.charged() - before, outer }).toStrictEqual({ page: pixels([]), added: 0, outer: undefined });
  });

  it('composites a fill and a stroke into the buffer as one object over the union of their bands', () => {
    const scene = sceneOf();
    scene.begin(PAGE, 255);
    const fill = { band: { left: 0, top: 0, right: 2, bottom: 1 }, coverage: Uint8Array.of(255, 255), colour: RED };
    const stroke = { band: { left: 1, top: 0, right: 3, bottom: 1 }, coverage: Uint8Array.of(255, 255), colour: BLUE };
    scene.run(() => {
      scene.frames.target.knockout(fill, stroke);
    });
    const during = { page: scene.page(), buffer: scene.buffer(), dirty: scene.frames.frame.dirty };
    scene.end();
    expect({ during, after: scene.page() }).toStrictEqual({
      during: {
        page: pixels([]),
        buffer: grid(
          4,
          3,
          [
            [0, 0, RED],
            [1, 0, BLUE],
            [2, 0, BLUE],
          ],
          CLEAR,
        ),
        dirty: { left: 0, top: 0, right: 3, bottom: 1 },
      },
      after: pixels([
        [0, 0, RED],
        [1, 0, BLUE],
        [2, 0, BLUE],
      ]),
    });
  });

  it('composites per-pixel colours into the buffer at their own alpha', () => {
    const scene = sceneOf();
    scene.begin(PAGE, 255);
    const band = { left: 1, top: 1, right: 3, bottom: 2 };
    scene.run(() => {
      scene.frames.target.compositeColours(band, solid(band), Uint8Array.of(10, 20, 30, 255, 40, 50, 60, 128), 255);
    });
    expect({ buffer: scene.buffer(), dirty: scene.frames.frame.dirty }).toStrictEqual({
      buffer: grid(
        4,
        3,
        [
          [1, 1, [10, 20, 30, 255]],
          [2, 1, [40, 50, 60, 128]],
        ],
        CLEAR,
      ),
      dirty: band,
    });
  });
});

describe('processed bytes charged', () => {
  it('charges the pixels of a group box at one byte for each 4 when the group is begun', () => {
    const scene = sceneOf();
    const { note, seen } = watch(() => scene.charged());
    scene.begin(boxOf(4, 3), 255);
    note();
    scene.begin(boxOf(2, 2), 255);
    note();
    expect(seen).toStrictEqual([3, 4]);
  });

  it('carries the remainder of a charge to the next one', () => {
    const scene = sceneOf();
    const { note, seen } = watch(() => scene.charged());
    scene.begin(boxOf(3, 1), 255);
    note();
    scene.begin(boxOf(3, 1), 255);
    note();
    expect(seen).toStrictEqual([0, 1]);
  });

  it('charges the pixels of the dirty area when a group ends, with the remainder carried through', () => {
    const scene = sceneOf();
    const { note, seen } = watch(() => scene.charged());
    scene.begin(boxOf(4, 3), 255);
    note();
    scene.paint({ left: 0, top: 0, right: 2, bottom: 2 }, RED);
    note();
    scene.end();
    note();
    scene.begin(boxOf(3, 1), 255);
    scene.paint(boxOf(3, 1), RED);
    note();
    scene.end();
    note();
    expect(seen).toStrictEqual([3, 3, 4, 4, 5]);
  });

  it('charges the whole box at the end of a group written at two corners', () => {
    const scene = sceneOf();
    scene.begin(PAGE, 255);
    scene.paint({ left: 0, top: 0, right: 1, bottom: 1 }, RED);
    scene.paint({ left: 3, top: 2, right: 4, bottom: 3 }, BLUE);
    const begun = scene.charged();
    scene.end();
    expect({ begun, ended: scene.charged() }).toStrictEqual({ begun: 3, ended: 6 });
  });

  it('charges nothing for a direct group or a discard entry', () => {
    const scene = sceneOf();
    scene.enter({ kind: 'direct', alpha: 0.5 }, DISCARD);
    scene.paint(boxOf(4, 3), RED);
    scene.end();
    scene.end();
    expect(scene.charged()).toBe(0);
  });

  it('charges only the begin of a group an outer group clips away entirely', () => {
    const scene = sceneOf();
    scene.begin({ left: 1, top: 1, right: 3, bottom: 3 }, 255);
    scene.begin(PAGE, 255);
    scene.paint({ left: 0, top: 0, right: 1, bottom: 1 }, RED);
    scene.end();
    scene.end();
    expect(scene.charged()).toBe(4);
  });
});

// Begins a group over the whole page composited back at 255 through `mask`, paints red over the whole of it and ends it: the page, the processed bytes the end charged, and the page's dirty area.
const throughMask = (mask: CoverageMask) => {
  const scene = sceneOf();
  scene.enter(scene.run(() => scene.frames.groupEntry(PAGE, 255, mask)));
  scene.paint(PAGE, RED);
  const before = scene.charged();
  scene.end();
  return { page: scene.page(), added: scene.charged() - before, dirty: scene.frames.frame.dirty };
};

describe('compositing a group back through its soft mask', () => {
  // The group's 12 pixels are charged 3 bytes when it begins, with nothing left over. The end composites the 1 pixel of the mask's box and charges it a quarter byte as composited and a quarter byte as intersected with the mask, half a byte, which is carried rather than charged; the whole box would be charged 12 + 12 pixels, 6 bytes.
  it('composites only the box of a mask that is 0 outside it, and charges only its pixels', () => {
    expect(throughMask({ bytes: Uint8Array.of(255), box: boxOf(1, 1), outside: 0 })).toStrictEqual({
      page: pixels([[0, 0, RED]]),
      added: 0,
      dirty: boxOf(1, 1),
    });
  });

  // The end composites the 4 pixels of the mask's box and charges 1 byte for compositing them and 1 for intersecting them with the mask. Red composited at the mask's value m over white has green and blue 255 × (255 − m) / 255 = 255 − m.
  it('charges the pixels of the mask box once as composited and once as intersected with the mask', () => {
    expect(throughMask({ bytes: Uint8Array.of(255, 128, 0, 200), box: boxOf(2, 2), outside: 0 })).toStrictEqual({
      page: pixels([
        [0, 0, RED],
        [1, 0, [255, 127, 127, 255]],
        [1, 1, [255, 55, 55, 255]],
      ]),
      added: 2,
      dirty: boxOf(2, 2),
    });
  });
});

describe('render memory', () => {
  const BOX: Bounds = { left: 1, top: 1, right: 3, bottom: 3 };
  const RESERVED = 4 * 4 + 1024;
  // Four bytes a pixel and the record reserved, and nine bytes a pixel and 1,288 for a rectangle's records free beside them.
  const NEEDED = RESERVED + 9 * 4 + 1288;

  it('reserves four bytes a pixel and the record of a group when it is begun and gives them back when it ends', () => {
    const scene = sceneOf();
    scene.begin(BOX, 255);
    const held = scene.memory.usedBytes;
    scene.end();
    expect({ held, after: scene.memory.usedBytes }).toStrictEqual({ held: RESERVED, after: 0 });
  });

  it('describes the entry it grants as a transparent group buffer over the box', () => {
    const scene = sceneOf();
    const entry = scene.run(() => scene.frames.groupEntry(BOX, 77));
    expect(entry).toStrictEqual({
      kind: 'buffer',
      frame: {
        kind: 'group',
        raster: { rgba: new Uint8ClampedArray(16), box: BOX },
        dirty: undefined,
        alpha: 77,
        blendMode: 'Normal',
        isolated: false,
        groupAlpha: undefined,
        backdropRefused: false,
        reserved: 1040,
        colourMode: 'page',
        colorants: 'left-out',
        mask: undefined,
        build: undefined,
      },
    });
  });

  it('grants a group at exactly 13 bytes a pixel, its record and the records of a rectangle fill beyond what is used', () => {
    const scene = sceneOf({ maxRenderBytes: NEEDED });
    scene.begin(BOX, 255);
    expect(scene.memory.usedBytes).toBe(RESERVED);
  });

  it('refuses a group one byte under that with max-render-bytes and reserves nothing', () => {
    const scene = sceneOf({ maxRenderBytes: NEEDED - 1 });
    const refuse = (): void => {
      scene.run(() => scene.frames.groupEntry(BOX, 255));
    };
    expect(refuse).toThrow(ResourceLimitError);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect({ used: scene.memory.usedBytes, depth: scene.frames.depth, charged: scene.charged() }).toStrictEqual({ used: 0, depth: 0, charged: 0 });
  });

  it('counts what other groups hold when it decides, granting at the limit and refusing one byte under', () => {
    const granted = sceneOf({ maxRenderBytes: RESERVED + NEEDED });
    granted.begin(BOX, 255);
    granted.begin(BOX, 255);
    const refused = sceneOf({ maxRenderBytes: RESERVED + NEEDED - 1 });
    refused.begin(BOX, 255);
    const refuse = (): void => {
      refused.run(() => refused.frames.groupEntry(BOX, 255));
    };
    expect(refuse).toThrow(ResourceLimitError);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect({ granted: granted.memory.usedBytes, refused: refused.memory.usedBytes }).toStrictEqual({ granted: 2 * RESERVED, refused: RESERVED });
  });

  it('gives back the reservation of each group as it ends', () => {
    const scene = sceneOf();
    scene.begin(BOX, 255);
    scene.begin(PAGE, 255);
    const held = scene.memory.usedBytes;
    scene.end();
    const inner = scene.memory.usedBytes;
    scene.end();
    expect({ held, inner, outer: scene.memory.usedBytes }).toStrictEqual({ held: RESERVED + 4 * 12 + 1024, inner: RESERVED, outer: 0 });
  });

  it('throws ResourceLimitError allocation-failed with the bytes of a granted buffer the engine cannot allocate, and gives back its reservation', () => {
    // 2^49 pixels: their buffer of 2^51 bytes fits a render memory with no bound, while every engine refuses to allocate it, and the bytes the grant weighs stay below 2^53.
    const huge: Bounds = { left: 0, top: 0, right: 2 ** 24, bottom: 2 ** 25 };
    const scene = sceneOf({ maxRenderBytes: UNLIMITED });
    let refusal: unknown;
    try {
      scene.run(() => scene.frames.groupEntry(huge, 255));
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'allocation-failed', length: 2 ** 51 });
    expect({ used: scene.memory.usedBytes, depth: scene.frames.depth }).toStrictEqual({ used: 0, depth: 0 });
  });

  it('gives back the reservation when charging the pixels throws', () => {
    const scene = sceneOf({ maxProcessedBytes: 0 });
    const refuse = (): void => {
      scene.run(() => scene.frames.groupEntry(BOX, 255));
    };
    expect(refuse).toThrow(ResourceLimitError);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(scene.memory.usedBytes).toBe(0);
  });

  it('gives back the reservation of the group alpha alone when charging the pixels of taking in the backdrop throws', () => {
    // The group is charged one byte as it begins, and a blended paint then has it take in its backdrop, whose 4 pixels pass the budget of one byte after its group alpha is reserved.
    const scene = sceneOf({ maxProcessedBytes: 1 });
    scene.begin(BOX, 128);
    scene.frames.paintBlend = 'Multiply';
    expect(() => {
      scene.paint(BOX, RED);
    }).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    const afterPaint = scene.memory.usedBytes;
    scene.frames.release();
    expect([afterPaint, scene.memory.usedBytes]).toStrictEqual([RESERVED, 0]);
  });

  it('gives back the reservation when charging the pixels of compositing the group back throws', () => {
    // The group's box is 4 pixels, one byte at a quarter byte a pixel, charged once when it is begun and once when it is composited back.
    const scene = sceneOf({ maxProcessedBytes: 1 });
    scene.begin(BOX, 128);
    scene.paint(BOX, RED);
    const held = scene.memory.usedBytes;
    expect(scene.end).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect({ held, used: scene.memory.usedBytes, depth: scene.frames.depth, page: scene.page() }).toStrictEqual({
      held: RESERVED,
      used: 0,
      depth: 0,
      page: pixels([]),
    });
  });
});

describe('release', () => {
  it('pops every entry without compositing, gives back every reservation and resets what the frames track', () => {
    const scene = sceneOf({ mode: 'device-luminosity' });
    const { frames } = scene;
    scene.begin(PAGE, 255);
    scene.enter({ kind: 'direct', alpha: 0.5 }, DISCARD);
    scene.begin({ left: 1, top: 1, right: 3, bottom: 3 }, 255);
    frames.paintMask = { bytes: Uint8Array.of(255), box: { left: 0, top: 0, right: 1, bottom: 1 }, outside: 255 };
    scene.paint({ left: 1, top: 1, right: 3, bottom: 3 }, RED);
    const held = { used: scene.memory.usedBytes, depth: frames.depth, discarding: frames.discarding };
    scene.colours.mode = 'page';
    frames.release();
    expect({
      held,
      page: scene.page(),
      used: scene.memory.usedBytes,
      depth: frames.depth,
      discarding: frames.discarding,
      folded: frames.folded,
      paintMask: frames.paintMask,
      kind: frames.frame.kind,
      mode: scene.colours.mode,
    }).toStrictEqual({
      held: { used: 4 * 12 + 1024 + 4 * 4 + 1024, depth: 4, discarding: true },
      page: pixels([]),
      used: 0,
      depth: 0,
      discarding: false,
      folded: 1,
      paintMask: undefined,
      kind: 'page',
      mode: 'device-luminosity',
    });
  });

  it('does nothing on a page with nothing pushed', () => {
    const scene = sceneOf();
    scene.frames.release();
    expect({ page: scene.page(), used: scene.memory.usedBytes, depth: scene.frames.depth }).toStrictEqual({ page: pixels([]), used: 0, depth: 0 });
  });
});

describe('colour mode', () => {
  it('gives a group the mode of the frame it is begun in, which the page took when it was made', () => {
    const scene = sceneOf({ mode: 'device-luminosity' });
    scene.colours.mode = 'page';
    const entry = scene.run(() => scene.frames.groupEntry(PAGE, 255));
    expect(entry.kind === 'buffer' ? entry.frame.colourMode : undefined).toBe('device-luminosity');
  });

  it('sets the mode of a pushed group and restores the enclosing frame mode when it is popped', () => {
    const scene = sceneOf({ mode: 'device-luminosity' });
    scene.colours.mode = 'page';
    scene.begin(PAGE, 255);
    const pushed = scene.colours.mode;
    scene.colours.mode = 'page';
    scene.end();
    expect({ pushed, popped: scene.colours.mode }).toStrictEqual({ pushed: 'device-luminosity', popped: 'device-luminosity' });
  });

  it('restores the page mode when the frames are released', () => {
    const scene = sceneOf({ mode: 'device-luminosity' });
    scene.begin(PAGE, 255);
    scene.begin(PAGE, 255);
    scene.colours.mode = 'page';
    scene.frames.release();
    expect(scene.colours.mode).toBe('device-luminosity');
  });
});

describe('paint colorants', () => {
  it('gives a group the paint colorants of the frame it is begun in, which the page took when it was made', () => {
    const scene = sceneOf({ paintColorants: 'drawn' });
    scene.colours.paintColorants = 'left-out';
    const entry = scene.run(() => scene.frames.groupEntry(PAGE, 255));
    expect(entry.kind === 'buffer' ? entry.frame.colorants : undefined).toBe('drawn');
  });

  it('sets the paint colorants of a pushed group and restores those of the enclosing frame when it is popped', () => {
    const scene = sceneOf({ paintColorants: 'drawn' });
    scene.colours.paintColorants = 'left-out';
    scene.begin(PAGE, 255);
    const pushed = scene.colours.paintColorants;
    scene.colours.paintColorants = 'left-out';
    scene.end();
    expect({ pushed, popped: scene.colours.paintColorants }).toStrictEqual({ pushed: 'drawn', popped: 'drawn' });
  });

  it.each([
    ['drawn', 'left-out'],
    ['left-out', 'drawn'],
  ] as const)("restores the page's paint colorants, %s, when the frames are released with %s set", (page, set) => {
    const scene = sceneOf({ paintColorants: page });
    scene.begin(PAGE, 255);
    scene.begin(PAGE, 255);
    scene.colours.paintColorants = set;
    scene.frames.release();
    expect(scene.colours.paintColorants).toBe(page);
  });
});

describe('pop with nothing pushed', () => {
  it('does nothing and does not throw', () => {
    const scene = sceneOf({ mode: 'device-luminosity' });
    expect(() => {
      scene.frames.pop();
    }).not.toThrow();
    expect({
      page: scene.page(),
      depth: scene.frames.depth,
      discarding: scene.frames.discarding,
      used: scene.memory.usedBytes,
      charged: scene.charged(),
      mode: scene.colours.mode,
    }).toStrictEqual({ page: pixels([]), depth: 0, discarding: false, used: 0, charged: 0, mode: 'device-luminosity' });
  });

  it('does not pop below the page after the entries pushed have been popped', () => {
    const scene = sceneOf();
    scene.frames.push(DISCARD);
    scene.frames.pop();
    scene.frames.pop();
    scene.frames.pop();
    expect({ depth: scene.frames.depth, discarding: scene.frames.discarding }).toStrictEqual({ depth: 0, discarding: false });
  });
});

// A form XObject over `box`.
const form = (number: number, dictionary: string, content: string, box: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${box}]${dictionary}`, content),
});

// A row of runs, each a count of pixels in one colour.
const across = (...runs: ReadonlyArray<readonly [count: number, pixel: ReadonlyArray<number>]>): Array<number> =>
  runs.flatMap(([count, pixel]) => Array.from({ length: count }, () => pixel).flat());
const rowsOf = (page: RenderedPage): Array<Array<number>> =>
  Array.from({ length: page.height }, (_, index) => Array.from(page.rgba.subarray(index * page.width * 4, (index + 1) * page.width * 4)));

const drawnDirectly = (detail: string) => ({
  kind: 'transparency-approximated',
  detail: `the transparency group 100 0 R is drawn directly at the folded alpha, since its buffer would pass maxRenderBytes${detail}`,
  reason: 'max-render-bytes',
});

interface Spec {
  readonly content: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<TestObject>;
  readonly mediaBox: string;
}

// A page 50 by 20 pixels with a group over the whole of it, drawn after /Third gs, holding red over columns 0 to 29 and then blue over columns 20 to 49, both opaque, and then a green pixel at the top left drawn outside the group at alpha 1.
// The group's box is 50 × 20 = 1,000 pixels, so its frame is granted at 13 × 1,000 + 1,024 + 1,288 = 15,312 bytes: 4 × 1,000 + 1,024 = 5,024 reserved, and 9 × 1,000 + 1,288 = 10,288 kept free beside them, which holds a rectangle filled over the whole box, its coverage byte and the 8 bytes a cell its scan reserves for each pixel and the 1,288 bytes of its path's records.
const pair = (group: string, before = '', fills = '1 0 0 rg 0 0 30 20 re f 0 0 1 rg 20 0 30 20 re f'): Spec => ({
  content: `q ${before}/Third gs /Fm Do Q 0 1 0 rg 0 19 1 1 re f`,
  resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Third<</ca 0.3>>/Mul<</BM/Multiply>>>>',
  objects: [form(100, group, fills, '0 0 50 20')],
  mediaBox: '0 0 50 20',
});

// Renders page 0 and gives the pages' render memories, read after the call, which is also after it throws.
const rendered = (spec: Spec, options: Parameters<typeof renderPageObserved>[2]) => {
  const { content, resources, objects, mediaBox } = spec;
  const document = loadDocument(textPdfBytes({ pages: [{ content, resources, mediaBox }], objects }));
  const memories: Array<RenderMemory> = [];
  const render = (): RenderedPage =>
    renderPageObserved(document, 0, options, memory => {
      memories.push(memory);
    });
  return { render, held: (): Array<number> => memories.map(memory => memory.usedBytes) };
};

describe('limits', () => {
  const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
  const GROUP = '/Group<</S/Transparency>>';
  const KNOCKOUT = '/Group<</S/Transparency/K true>>';

  const GREEN = [0, 255, 0, 255];
  // Red over white at 77 of 255 (round(0.3 × 255)) is (255, 178, 178), and blue over white (178, 178, 255).
  const RED_OVER = [255, 178, 178, 255];
  const BLUE_OVER = [178, 178, 255, 255];
  // Blue at 77 of 255 over (255, 178, 178): red 255 × 178 / 255 = 178, green 178 × 178 / 255 = 124.25 and blue (255 × 77 + 178 × 178) / 255 = 201.25.
  const BOTH_OVER = [178, 124, 201, 255];

  // The group composited as one unit: the blue, drawn last, replaces the red in columns 20 to 29.
  const UNIT_ROW = across([20, RED_OVER], [30, BLUE_OVER]);
  const UNIT_TOP_ROW = across([1, GREEN], [19, RED_OVER], [30, BLUE_OVER]);
  // The group drawn directly: each rectangle at 0.3 over what is below it, so columns 20 to 29 hold blue over red over white.
  const DIRECT_ROW = across([20, RED_OVER], [10, BOTH_OVER], [20, BLUE_OVER]);
  const DIRECT_TOP_ROW = across([1, GREEN], [19, RED_OVER], [10, BOTH_OVER], [20, BLUE_OVER]);

  it('composites a group as a unit with the least maxRenderBytes that grants its frame, 13 bytes a pixel of its box, 1,024 for its record and 1,288 for the records of a fill, and warns of nothing', () => {
    const scene = rendered(pair(GROUP), { size: PPI_72, maxRenderBytes: 15_312 });
    const page = scene.render();
    expect({ rows: rowsOf(page), warnings: page.warnings, held: scene.held() }).toStrictEqual({
      rows: [UNIT_TOP_ROW, ...Array.from({ length: 19 }, () => UNIT_ROW)],
      warnings: [],
      held: [0],
    });
  });

  it('draws a group directly at one byte less, each paint at the folded alpha, with one warning, draws on after it and gives back what it held', () => {
    const scene = rendered(pair(GROUP), { size: PPI_72, maxRenderBytes: 15_311 });
    const page = scene.render();
    expect({ rows: rowsOf(page), warnings: page.warnings, held: scene.held() }).toStrictEqual({
      rows: [DIRECT_TOP_ROW, ...Array.from({ length: 19 }, () => DIRECT_ROW)],
      warnings: [drawnDirectly('')],
      held: [0],
    });
  });

  it('fills a rectangle over the whole box of a group granted at the least maxRenderBytes, so that the fill is not refused for its records', () => {
    const scene = rendered(pair(GROUP, '', '1 0 0 rg 0 0 50 20 re f'), { size: PPI_72, maxRenderBytes: 15_312 });
    const page = scene.render();
    expect({ rows: rowsOf(page), warnings: page.warnings, held: scene.held() }).toStrictEqual({
      rows: [across([1, GREEN], [49, RED_OVER]), ...Array.from({ length: 19 }, () => across([50, RED_OVER]))],
      warnings: [],
      held: [0],
    });
  });

  it.each([
    ['knockout', KNOCKOUT, '', ', as a non-knockout group'],
    ['the blend mode Multiply', GROUP, '/Mul gs ', ', under Normal in place of the blend mode Multiply'],
    ['knockout and the blend mode Multiply', KNOCKOUT, '/Mul gs ', ', as a non-knockout group, under Normal in place of the blend mode Multiply'],
    ['isolation, which nothing blended inside it shows', '/Group<</S/Transparency/I true>>', '', ''],
  ])('names %s of a group it draws directly in the warning, as it names it of a group composited as a unit', (_name, group, before, items) => {
    const scene = rendered(pair(group, before), { size: PPI_72, maxRenderBytes: 15_311 });
    const page = scene.render();
    expect(page.warnings).toStrictEqual([drawnDirectly(items)]);
    expect(scene.held()).toStrictEqual([0]);
  });

  it('says a group it draws directly is unmasked only when the group has a soft mask', () => {
    // S /Foo is neither Alpha nor Luminosity, so the mask fails as it begins and draws nothing, and the group under it at 0.3 still asks for a buffer, which one byte less refuses.
    const spec = pair(GROUP, '/Bad gs ');
    const scene = rendered(
      {
        ...spec,
        resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Third<</ca 0.3>>/Bad<</SMask<</S/Foo/G 101 0 R>>>>>>',
        objects: [...spec.objects, form(101, '/Group<</S/Transparency/CS/DeviceGray>>', '0.5 g 0 0 50 20 re f', '0 0 50 20')],
      },
      { size: PPI_72, maxRenderBytes: 15_311 },
    );
    const page = scene.render();
    expect({ rows: rowsOf(page), warnings: page.warnings, held: scene.held() }).toStrictEqual({
      rows: [DIRECT_TOP_ROW, ...Array.from({ length: 19 }, () => DIRECT_ROW)],
      warnings: [
        {
          kind: 'transparency-approximated',
          detail: 'a soft mask is not applied, and the paints under the mask whose group is 101 0 R are drawn unmasked',
          reason: 'soft-mask-subtype',
        },
        {
          kind: 'transparency-approximated',
          detail: 'the transparency group 100 0 R is drawn directly at the folded alpha, unmasked, since its buffer would pass maxRenderBytes',
          reason: 'max-render-bytes',
        },
      ],
      held: [0],
    });
  });

  // A page of 595.5 by 842 points, about A4, is 1,191 by 1,684 pixels at 144 pixels an inch, 2,005,644 pixels, over which each group of the page below has a box: the form boxes lie beyond the page, so that the page is the group's box.
  // The outer group reserves 4 × 2,005,644 + 1,024 = 8,023,600 bytes, and is granted with 9 × 2,005,644 + 1,288 = 18,052,084 more free beside them, 26,075,684 of the 33,554,432 bytes allowed.
  // The inner group would need 26,075,684 free beside the 8,023,600 the outer holds, 34,099,284 in all, which are not.
  it('draws the inner of two nested full-page groups, at ca 0.3 in one at ca 0.5, directly into the buffer of the outer, which the default maxRenderBytes grants', () => {
    const box = '-1 -1 600 850';
    const scene = rendered(
      {
        content: '/Half gs /Outer Do',
        resources: '/XObject<</Outer 100 0 R>>/ExtGState<</Half<</ca 0.5>>>>',
        objects: [
          form(100, `${GROUP}/Resources<</XObject<</Inner 101 0 R>>/ExtGState<</Third<</ca 0.3>>>>>>`, 'q /Third gs /Inner Do Q 0 0 1 rg 0 0 1 1 re f', box),
          form(101, GROUP, '1 0 0 rg -1 -1 600 850 re f', box),
        ],
        mediaBox: '0 0 595.5 842',
      },
      { size: { kind: 'resolution', pixelsPerInch: 144 } },
    );
    const page = scene.render();
    // The inner fill goes into the outer buffer at round(0.3 × 255) = 77 of 255, (255, 0, 0, 77). The outer buffer is composited at round(0.5 × 255) = 128 over opaque white: the source alpha is 128 × 77 / 255 = 38.65 of 255, green and blue 255 × (255 − 38.65) / 255 = 216.35, and so 216, where the inner at the outer's 128 would give 191 and the two alphas folded before rounding, round(0.15 × 255) = 38, would give 217.
    const red = [255, 216, 216, 255];
    // The blue square of 1 point, drawn in the outer group only and opaque there, covers columns 0 and 1 of rows 1,682 and 1,683, and is composited at 128 over white: red and green 255 × (255 − 128) / 255 = 127, where 77 would give 178.
    const blue = [127, 127, 255, 255];
    const expected = (index: number): number | undefined => {
      const at = Math.floor(index / 4);
      return (at % 1191 < 2 && at >= 1682 * 1191 ? blue : red)[index % 4];
    };
    const rows = rowsOf(page);
    const wrong = page.rgba.reduce((count, value, index) => (value === expected(index) ? count : count + 1), 0);
    expect({
      size: [page.width, page.height],
      first: rows[0],
      middle: rows[842],
      last: rows[1683],
      wrong,
      warnings: page.warnings,
      held: scene.held(),
    }).toStrictEqual({
      size: [1191, 1684],
      first: Array.from({ length: 1191 }, () => red).flat(),
      middle: Array.from({ length: 1191 }, () => red).flat(),
      last: [...blue, ...blue, ...Array.from({ length: 1189 }, () => red).flat()],
      wrong: 0,
      warnings: [
        {
          kind: 'transparency-approximated',
          detail: 'the transparency group 101 0 R is drawn directly at the folded alpha, since its buffer would pass maxRenderBytes',
          reason: 'max-render-bytes',
        },
      ],
      held: [0],
    });
  });

  // A page of 20 by 12 pixels with one group at ca 0.5 painting red over 10 by 6 of them. The page charges 3,844 bytes in all, and compositing the group back charges the last 15 of them, a quarter byte for each of its 60 painted pixels, so that maxProcessedBytes 3,829 to 3,843 ends the page inside that charge.
  const painted: Spec = {
    content: '/Half gs /Fm Do',
    resources: '/XObject<</Fm 100 0 R>>/ExtGState<</Half<</ca 0.5>>>>',
    objects: [form(100, GROUP, '1 0 0 rg 2 2 10 6 re f', '0 0 20 12')],
    mediaBox: '0 0 20 12',
  };

  // A document charges what it reads once, so each call renders a document of its own.
  it.each([3829, 3843])('gives back the buffer of a group when maxProcessedBytes %i ends the page as it is composited back', limit => {
    const scene = rendered(painted, { size: PPI_72, maxProcessedBytes: limit });
    expect(scene.render).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
    expect(scene.held()).toStrictEqual([0]);
  });

  it('draws that page at maxProcessedBytes 3,844, the least that composites the group back', () => {
    const scene = rendered(painted, { size: PPI_72, maxProcessedBytes: 3844 });
    const page = scene.render();
    // The fill 2 2 10 6 re covers columns 2 to 11 and, the y axis flipped on a page 12 pixels tall, rows 12 − 8 = 4 to 12 − 2 − 1 = 9. Its red, opaque in the group's buffer, is composited onto white at round(0.5 × 255) = 128: green and blue 255 × (255 − 128) / 255 = 127.
    const blank = across([20, WHITE]);
    const inside = across([2, WHITE], [10, [255, 127, 127, 255]], [8, WHITE]);
    expect({ rows: rowsOf(page), warnings: page.warnings, held: scene.held() }).toStrictEqual({
      rows: [...Array.from({ length: 4 }, () => blank), ...Array.from({ length: 6 }, () => inside), ...Array.from({ length: 2 }, () => blank)],
      warnings: [],
      held: [0],
    });
  });

  // A page of 2 by 1 pixels that draws `count` forms, each a transparency group at ca 254 / 255, each drawing the next, the last drawing red over both pixels.
  const chain = (count: number): Spec => {
    return {
      content: '/A gs /Next Do',
      resources: '/XObject<</Next 100 0 R>>/ExtGState<</A<</ca 0.996078431372549>>>>',
      objects: Array.from({ length: count }, (_, index) =>
        index === count - 1
          ? form(100 + index, GROUP, '1 0 0 rg 0 0 2 1 re f', '0 0 2 1')
          : form(
              100 + index,
              `${GROUP}/Resources<</XObject<</Next ${String(101 + index)} 0 R>>/ExtGState<</A<</ca 0.996078431372549>>>>>>`,
              '/A gs /Next Do',
              '0 0 2 1',
            ),
      ),
      mediaBox: '0 0 2 1',
    };
  };

  // ISO 32000-1:2008, 11.3.6: the red fill is opaque in the innermost buffer, alpha 255. Each of the 64 groups composites its buffer at 254 over the buffer below, which is transparent, so that its alpha is round(254 × a / 255) from the alpha a of the buffer: 255 gives 254, 254 gives 253, and each step takes one more away, to 255 - 64 = 191 on the page.
  it('draws the deepest chain of 64 groups at ca 254 / 255 the content nesting allows, each composite rounded to a byte', () => {
    const scene = rendered(chain(64), { size: PPI_72, background: 'transparent' });
    const page = scene.render();
    expect({ pixels: [...page.rgba], warnings: page.warnings, held: scene.held() }).toStrictEqual({
      pixels: [255, 0, 0, 191, 255, 0, 0, 191],
      warnings: [],
      held: [0],
    });
  });

  it('ends the page with ResourceLimitError content-stream-depth one group deeper, giving back every buffer', () => {
    const scene = rendered(chain(65), { size: PPI_72, background: 'transparent' });
    expect(scene.render).toThrow(ResourceLimitError);
    expect(scene.render).toThrow(expect.objectContaining({ reason: 'content-stream-depth' }));
    expect(scene.held()).toStrictEqual([0, 0]);
  });
});
