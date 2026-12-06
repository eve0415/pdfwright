import type { DrawClip } from '../../content/interpreter.ts';
import type { RawPath } from '../../content/rawPath.ts';

import { describe, expect, it } from 'vitest';

import { PATH_CLOSE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderMemory } from '../renderMemory.ts';

import { ClipChain } from './clipChain.ts';
import { TextDrawer } from './drawText.ts';
import { pageTarget } from './pageRender.ts';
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
      const node: DrawClip = { kind: 'path', path, rule: 'nonzero', parent: undefined };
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
    const node: DrawClip = { kind: 'path', path: triangle(), rule: 'nonzero', parent: undefined };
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
