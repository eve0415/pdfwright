import type { DrawClip } from '../../content/interpreter.ts';
import type { RawPath } from '../../content/rawPath.ts';

import { describe, expect, it } from 'vitest';

import { PATH_CLOSE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { pageTarget } from '../../testing/pageTarget.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderMemory } from '../renderMemory.ts';
import { renderPage } from '../renderPage.ts';

import { ClipChain } from './clipChain.ts';
import { TextDrawer } from './drawText.ts';
import { RenderCharges } from './renderCharges.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

// A chain on an 8 by 6 page whose device matrix is the identity, run inside a budget over the document, since the chain charges the running operation.
const chainOf = () => {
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
  const chain = new ClipChain(
    surface,
    { rect: { left: 0, top: 0, right: 8, bottom: 6 } },
    [1, 0, 0, 1, 0, 0],
    new TextDrawer(document, undefined, () => undefined),
    () => undefined,
  );
  return {
    chain,
    memory,
    run: (use: () => void): void => {
      createBudget([loaded]).run(use);
    },
  };
};

// A triangle with legs of 4 pixels from (1, 1): not a rectangle, so its node holds a mask of its 4 by 4 box.
const triangle = (): RawPath => ({
  matrix: [1, 0, 0, 1, 0, 0],
  verbs: Uint8Array.of(PATH_MOVE, PATH_LINE, PATH_LINE, PATH_CLOSE),
  points: Float64Array.of(1, 1, 5, 1, 1, 5),
});

describe('the interpreter nodes a clip chain keeps', () => {
  it('lets a node of the current chain, and the path it keeps, be collected once nothing else holds it, while its mask stays reserved', async () => {
    const { chain, memory, run } = chainOf();
    // Only weak references to the node and its path leave this function, as when Q has restored the clip above a node the last paint was drawn under.
    const built = () => {
      const path = triangle();
      const node: DrawClip = { kind: 'path', path, rule: 'nonzero', origin: 'content', parent: undefined };
      run(() => {
        chain.clipFor(node);
      });
      return { node: new WeakRef(node), path: new WeakRef(path) };
    };
    const { node, path } = built();
    await collect();
    expect({ node: node.deref(), path: path.deref(), held: memory.usedBytes }).toStrictEqual({ node: undefined, path: undefined, held: 16 });
    chain.release();
    expect(memory.usedBytes).toBe(0);
  });

  it('drops the mask of a node that leaves the chain, while the interpreter still holds the node', async () => {
    const { chain, memory, run } = chainOf();
    const node: DrawClip = { kind: 'path', path: triangle(), rule: 'nonzero', origin: 'content', parent: undefined };
    // Only a weak reference to the mask leaves this function.
    const masked = () => {
      let coverage: WeakRef<Uint8Array> | undefined;
      run(() => {
        const clip = chain.clipFor(node);
        if (clip === 'failed' || clip.mask === undefined) {
          throw new Error('the triangle builds no mask');
        }
        coverage = new WeakRef(clip.mask.coverage);
      });
      return coverage;
    };
    const coverage = masked();
    // A paint under the root clip moves the chain off the node, as a paint after Q does while the node is kept for a later paint.
    run(() => {
      chain.clipFor(undefined);
    });
    await collect();
    expect({ node: node.kind, mask: coverage?.deref(), held: memory.usedBytes }).toStrictEqual({ node: 'path', mask: undefined, held: 0 });
  });
});

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The bytes of the heap and of ArrayBuffers in use after two collections, which only the node project can count.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  gc();
  gc();
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('process.memoryUsage is not available');
  }
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || typeof usage.heapUsed !== 'number' || !('arrayBuffers' in usage) || typeof usage.arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return usage.heapUsed + usage.arrayBuffers;
};

const GLYPHS = 100;

// A Type 0 TrueType font under Identity-H written directly in the page's resources under a name of `nameBytes` bytes, whose key holds the name in hexadecimal, shows GIDs 1 to GLYPHS, each a triangle, in a text clip; then /G, a font with no program, shows A in the same clip, so that renderPage asks fontProvider for a program while the clip is built, after it has kept the outlines of the GLYPHS glyphs; then a fill within the clip.
const directFontClipPage = (nameBytes: number): Uint8Array => {
  const program = syntheticTrueType({
    name: 'Tri',
    glyphs: [
      { advance: 500 },
      ...Array.from({ length: GLYPHS }, () => ({
        advance: 500,
        box: [0, 0, 500, 700] as const,
        contours: [
          [
            [0, 0, true],
            [500, 0, true],
            [250, 700, true],
          ] as const,
        ],
      })),
    ],
    characters: [[0x41, 1]],
  });
  const codes = `<${Array.from({ length: GLYPHS }, (_, index) => (index + 1).toString(16).padStart(4, '0')).join('')}>`;
  const name = 'A'.repeat(nameBytes);
  return textPdfBytes({
    pages: [
      {
        content: `BT 7 Tr /${name} 1 Tf ${codes} Tj /G 1 Tf (A) Tj ET 0 0 1 rg 0 0 40 30 re f`,
        resources: `/Font<</${name}<</Type/Font/Subtype/Type0/BaseFont/Tri/Encoding/Identity-H/DescendantFonts[13 0 R]>>/G 20 0 R>>`,
        mediaBox: '0 0 40 30',
      },
    ],
    objects: [
      { number: 11, body: '<</Type/FontDescriptor/FontName/Tri/Flags 4/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
      { number: 12, body: streamBody('', latin1Text(program)) },
      {
        number: 13,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Tri/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 11 0 R/CIDToGIDMap/Identity/DW 500>>',
      },
      { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
    ],
  });
};

// The most bytes the page of `directFontClipPage(nameBytes)` held, beyond what was held before renderPage, while fontProvider was asked for a program.
const heldWhileClipped = (nameBytes: number): number | undefined => {
  const loaded = loadDocument(directFontClipPage(nameBytes));
  const before = heldBytes();
  let held: number | undefined;
  renderPage(loaded, 0, {
    fontProvider: () => {
      held = Math.max(held ?? 0, heldBytes() - before);
      return undefined;
    },
  });
  return held;
};

describe('what a text clip keeps while it is built', () => {
  it('holds no copy of a long font key for each glyph whose outline it keeps', () => {
    // The first render also holds what the modules it runs set up once, so that it is left out of the comparison.
    heldWhileClipped(1);
    const short = heldWhileClipped(1);
    const long = heldWhileClipped(60_000);
    // Under a name of 60,000 bytes the font's key is 120,011 characters, so a clip that kept the key with each of the 100 outlines would hold 100 × 120,011 = 12,001,100 bytes more than under a 1-byte name; it held about 12.1 MB more that way, and about 0.1 MB more with the key kept once.
    expect(short === undefined || long === undefined ? undefined : long - short < 6_000_000).toBe(true);
  });
});
