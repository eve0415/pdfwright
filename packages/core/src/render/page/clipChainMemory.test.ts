import type { DrawClip } from '../../content/interpreter.ts';
import type { RawPath } from '../../content/rawPath.ts';
import type { Clip } from '../clip.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { PATH_CLOSE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { drawFont } from '../../font/drawFont.ts';
import { FontCache } from '../../font/fontCache.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { pageTarget } from '../../testing/pageTarget.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderMemory } from '../renderMemory.ts';
import { renderPage } from '../renderPage.ts';

import { ClipChain } from './clipChain.ts';
import { TextDrawer } from './drawText.ts';
import { GeometryError } from './pageRender.ts';
import { RenderCharges } from './renderCharges.ts';

// An 8 by 6 page at one pixel a point, y flipped so that user space is device space, x right and y down.
const render = (content: string, maxRenderBytes: number): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content: `1 0 0 -1 0 6 cm ${content}`, entries: '/CropBox[0 0 8 6]' }] })), 0, {
    size: { kind: 'resolution', pixelsPerInch: 72 },
    maxRenderBytes,
  });

const WHITE = [255, 255, 255, 255] as const;
const RED = [255, 0, 0, 255] as const;
const BLUE = [0, 0, 255, 255] as const;

// The whole RGBA buffer of the page with each listed pixel (column, row) in its colour and the rest paper.
const pixels = (inked: ReadonlyArray<readonly [column: number, row: number, colour: ReadonlyArray<number>]>): Array<number> =>
  Array.from({ length: 8 * 6 }, (_, index) => inked.find(([column, row]) => row * 8 + column === index)?.[2] ?? WHITE).flat();

// Two diamonds of radius 3, about (4, 3) and about (3, 3): neither is a rectangle, so each clip node holds a 6 by 6 mask, a box of 36 bytes.
const DIAMOND_RIGHT = '4 0 m 7 3 l 4 6 l 1 3 l h W n';
const DIAMOND_LEFT = '3 0 m 6 3 l 3 6 l 0 3 l h W n';

// Building a node's mask holds, while the diamond is flattened, its mapped subpath, 4 points × 80 + 5 verbs × 72 = 680 bytes, and its flattened subpath, 320 + 3 points × 96 = 608; then the 608, the mask and the accumulate scan's 8 bytes a cell, 608 + 36 + 36 × 8 = 932.
// A unit square filled under a node holds the same 680 + 608 bytes while it is flattened beside the node's mask, 36 + 1,288 = 1,324 bytes, the most any paint of these pages holds at once, and 36 fewer than with the masks of both nodes.
const PEAK = 36 + 1288;

const paintNotDrawn = (sequence: number) => {
  const detail: unknown = expect.stringMatching(new RegExp(`^paint ${String(sequence)} is not drawn: `));
  return { kind: 'paint-not-drawn', detail, reason: 'max-render-bytes' };
};

describe('the masks of a clip chain that moves between sibling clips', () => {
  // Draw events: the first clip 0, the red fill 1 under it, the second clip 2, the blue fill 3 under it.
  const siblings = `1 0 0 rg q ${DIAMOND_RIGHT} 3 2 1 1 re f Q 0 0 1 rg q ${DIAMOND_LEFT} 2 3 1 1 re f Q`;

  it('draws both paints at the peak of one mask build, which holds only the node of the chain it builds', () => {
    const page = render(siblings, PEAK);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: pixels([
        [3, 2, RED],
        [2, 3, BLUE],
      ]),
      warnings: [],
    });
  });

  it('skips both paints one byte under that peak, each warned of by its draw event', () => {
    const page = render(siblings, PEAK - 1);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: pixels([]),
      warnings: [paintNotDrawn(1), paintNotDrawn(3)],
    });
  });

  it('draws a third paint under the first clip again after the second, whose node left the chain', () => {
    const page = render(`${siblings} 1 0 0 rg q ${DIAMOND_RIGHT} 4 2 1 1 re f Q`, PEAK);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: pixels([
        [3, 2, RED],
        [2, 3, BLUE],
        [4, 2, RED],
      ]),
      warnings: [],
    });
  });
});

// A chain on an 8 by 6 page whose device matrix is the identity, with the render memory its masks are reserved from.
const chainOf = (test: (chain: { readonly chain: ClipChain; readonly memory: RenderMemory; readonly root: Clip }) => void): void => {
  const loaded = loadDocument(textPdfBytes({ pages: [{ content: '' }] }));
  const document = internalsOf(loaded);
  if (document === undefined) {
    throw new Error('the document has no internals');
  }
  const memory = new RenderMemory();
  const surface = {
    target: pageTarget(new Uint8ClampedArray(8 * 6 * 4), 8, 6),
    memory,
    charges: new RenderCharges(),
    guard: { left: -1, top: -1, right: 9, bottom: 7 },
  };
  const root = { rect: { left: 0, top: 0, right: 8, bottom: 6 } };
  const chain = new ClipChain(surface, root, [1, 0, 0, 1, 0, 0], new TextDrawer(document, undefined, () => undefined), () => undefined);
  // The chain's charges are read from the running operation, so the test runs inside a budget over the document.
  createBudget([loaded]).run(() => {
    test({ chain, memory, root });
  });
};

const triangle = (size: number): RawPath => ({
  matrix: [1, 0, 0, 1, 0, 0],
  verbs: Uint8Array.of(PATH_MOVE, PATH_LINE, PATH_LINE, PATH_CLOSE),
  points: Float64Array.of(1, 1, 1 + size, 1, 1, 1 + size),
});

// A triangle whose points 1e300 map, under a matrix scaling by 1e300, to coordinates that are not finite, so that building its node throws.
const unbuildable: RawPath = {
  matrix: [1e300, 0, 0, 1e300, 0, 0],
  verbs: Uint8Array.of(PATH_MOVE, PATH_LINE, PATH_LINE, PATH_CLOSE),
  points: Float64Array.of(0, 0, 1e300, 0, 0, 1e300),
};

const pathNode = (path: RawPath, parent: DrawClip | undefined): DrawClip => ({ kind: 'path', path, rule: 'nonzero', origin: 'content', parent });

describe('the masks a clip chain reserves', () => {
  // A triangle with legs of 4 pixels holds the mask of its 4 by 4 box, one of 3 pixels a 3 by 3 box, and one of 2 pixels a 2 by 2 box, each inside the one before.
  const outer = pathNode(triangle(4), undefined);
  const middle = pathNode(triangle(3), outer);
  const inner = pathNode(triangle(2), middle);

  it('reserves each node of the chain once and keeps them while the chain stays', () => {
    chainOf(({ chain, memory }) => {
      chain.clipFor(inner);
      expect(memory.usedBytes).toBe(16 + 9 + 4);
      chain.clipFor(inner);
      expect(memory.usedBytes).toBe(16 + 9 + 4);
    });
  });

  it('returns every reservation at release, however many nodes the chain held', () => {
    chainOf(({ chain, memory, root }) => {
      chain.clipFor(inner);
      chain.release();
      expect(memory.usedBytes).toBe(0);
      expect(chain.clipFor(undefined)).toBe(root);
    });
  });

  it('builds a node again after release, reserving its mask once more', () => {
    chainOf(({ chain, memory }) => {
      const first = chain.clipFor(outer);
      chain.release();
      const second = chain.clipFor(outer);
      expect(second).toStrictEqual(first);
      expect(second).not.toBe(first);
      expect(memory.usedBytes).toBe(16);
    });
  });

  it('forgets after release that a node failed, so that it is built and fails again', () => {
    chainOf(({ chain }) => {
      const failed = pathNode(unbuildable, undefined);
      expect(() => chain.clipFor(failed)).toThrow(GeometryError);
      expect(chain.clipFor(failed)).toBe('failed');
      chain.release();
      expect(() => chain.clipFor(failed)).toThrow(GeometryError);
    });
  });

  it('keeps the masks of the ancestors when a node already built is asked for again, and returns the clip it built', () => {
    chainOf(({ chain, memory }) => {
      const built = chain.clipFor(middle);
      chain.clipFor(inner);
      expect(memory.usedBytes).toBe(16 + 9 + 4);
      // The inner node leaves the chain, and the middle node, built before, is neither built again nor reserved twice.
      expect(chain.clipFor(middle)).toBe(built);
      expect(memory.usedBytes).toBe(16 + 9);
      expect(chain.clipFor(outer)).toStrictEqual(chain.clipFor(outer));
      expect(memory.usedBytes).toBe(16);
    });
  });

  it('holds only the nodes of the chain it moves to, and none for a paint outside every clip', () => {
    chainOf(({ chain, memory }) => {
      chain.clipFor(inner);
      chain.clipFor(pathNode(triangle(1), undefined));
      expect(memory.usedBytes).toBe(1);
      chain.clipFor(undefined);
      expect(memory.usedBytes).toBe(0);
    });
  });

  it('builds and reserves again the nodes of a chain it left, when a paint asks for that chain once more', () => {
    chainOf(({ chain, memory }) => {
      const first = chain.clipFor(inner);
      chain.clipFor(pathNode(triangle(1), undefined));
      const again = chain.clipFor(inner);
      expect({ again, held: memory.usedBytes }).toStrictEqual({ again: first, held: 16 + 9 + 4 });
      expect(again).not.toBe(first);
    });
  });
});

// A node whose parents are read through a count, so that how far a walk goes is seen.
const counted = (parent: DrawClip | undefined, reads: { count: number }): DrawClip => ({
  kind: 'path',
  path: triangle(2),
  rule: 'nonzero',
  origin: 'content',
  get parent() {
    reads.count++;
    return parent;
  },
});

describe('the nodes under a failed node', () => {
  it('marks the failed node and each node below it as failed, so that none of them is walked or built again', () => {
    chainOf(({ chain, memory }) => {
      const failed = pathNode(unbuildable, undefined);
      const readsOfChild = { count: 0 };
      const child = counted(failed, readsOfChild);
      const readsOfGrandchild = { count: 0 };
      const grandchild = counted(child, readsOfGrandchild);
      expect(() => chain.clipFor(grandchild)).toThrow(GeometryError);
      expect([readsOfChild.count, readsOfGrandchild.count]).toStrictEqual([1, 1]);
      // Each is failed at once, with no parent read: the failed node, the child and the grandchild were marked when the build failed.
      expect([chain.clipFor(failed), chain.clipFor(child), chain.clipFor(grandchild)]).toStrictEqual(['failed', 'failed', 'failed']);
      expect([readsOfChild.count, readsOfGrandchild.count]).toStrictEqual([1, 1]);
      expect(memory.usedBytes).toBe(0);
    });
  });

  it('marks a node found under a failed node, so that a node below it stops at it', () => {
    chainOf(({ chain }) => {
      const failed = pathNode(unbuildable, undefined);
      expect(() => chain.clipFor(failed)).toThrow(GeometryError);
      const readsOfMiddle = { count: 0 };
      const middle = counted(failed, readsOfMiddle);
      const readsOfLeaf = { count: 0 };
      const leaf = counted(middle, readsOfLeaf);
      expect(chain.clipFor(middle)).toBe('failed');
      expect(chain.clipFor(leaf)).toBe('failed');
      expect([readsOfMiddle.count, readsOfLeaf.count]).toStrictEqual([1, 1]);
    });
  });
});

describe('the glyph outlines a text clip reserves', () => {
  // Fonts 10 and 20, simple TrueType fonts whose descriptor 11 embeds one program, whose A is a box of 500 by 700 units: its outline, 5 verbs and 4 points, is reserved at 512 bytes and its arrays, 581.
  const program = syntheticTrueType({ name: 'Box', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });
  const fontBody = '<</Type/Font/Subtype/TrueType/BaseFont/Box/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>';

  // The peak of render memory while a clip of two copies of A at the same place is built, through a TextDrawer whose outline cache keeps nothing, so that each copy's outline is read again: `fonts` names the font of each copy, `X` and `Y` two objects drawing font 10 (DrawFont) and `Z` font 20.
  const peakOf = (fonts: readonly ['X' | 'Y' | 'Z', 'X' | 'Y' | 'Z']): number => {
    const loaded = loadDocument(
      textPdfBytes({
        pages: [{ content: '' }],
        objects: [
          { number: 10, body: fontBody },
          { number: 11, body: '<</Type/FontDescriptor/FontName/Box/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
          { number: 12, body: streamBody('', latin1Text(program)) },
          { number: 20, body: fontBody },
        ],
      }),
    );
    const document = internalsOf(loaded);
    if (document === undefined) {
      throw new Error('the document has no internals');
    }
    const memory = new RenderMemory();
    const surface = {
      target: pageTarget(new Uint8ClampedArray(8 * 6 * 4), 8, 6),
      memory,
      charges: new RenderCharges(),
      guard: { left: -1, top: -1, right: 9, bottom: 7 },
    };
    // A keptStateScaleBytes of 8 leaves the outline cache 1 byte, which keeps no outline.
    const drawer = new TextDrawer(document, undefined, () => undefined, undefined, 8);
    const chain = new ClipChain(surface, { rect: { left: 0, top: 0, right: 8, bottom: 6 } }, [1, 0, 0, 1, 0, 0], drawer, () => undefined);
    createBudget([loaded]).run(() => {
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const ten = cache.font(pdfReference(10, 0), '10.0');
      const twenty = cache.font(pdfReference(20, 0), '20.0');
      const split = ten.glyphs(latin1Bytes('A'), 1, { checks: 0 });
      const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
      if (glyph === undefined) {
        throw new Error('A does not split');
      }
      const drawn = { X: drawFont(ten), Y: drawFont(ten), Z: drawFont(twenty) };
      chain.clipFor({
        kind: 'glyphs',
        glyphs: fonts.map(font => ({ font: drawn[font], glyph, matrix: [4, 0, 0, 4, 1, 1], positionKnown: true })),
        lost: false,
        parent: undefined,
      });
    });
    return memory.peakBytes;
  };

  it('reserves an outline once for a font key and glyph index read again through another object of the font, and again for another font key', () => {
    const once = peakOf(['X', 'X']);
    expect([peakOf(['X', 'Y']) - once, peakOf(['X', 'Z']) - once]).toStrictEqual([0, 581]);
  });
});
