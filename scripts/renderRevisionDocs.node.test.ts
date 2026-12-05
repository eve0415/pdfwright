import { readFile } from 'node:fs/promises';

import { expect, it } from 'vitest';

import { RENDER_REVISION } from '../packages/core/src/render/renderRevision.ts';
import pinned from '../packages/core/src/render/renderRevisionHashes.json';

const section = async (): Promise<string> => {
  const guide = await readFile(new URL('../docs/rendering.md', import.meta.url), 'utf8');
  return guide.split(/^## /mu).find(part => part.startsWith('Render revisions\n')) ?? '';
};

it('lists every pinned page in the rendering guide', async () => {
  const documented = Array.from((await section()).matchAll(/^\| `(\w+)`\s*\|\s*[^|]+\|$/gmu), ([, key]) => key ?? '').filter(key => !/^\d+$/u.test(key));
  expect(documented.toSorted(), 'Update the pinned page table in docs/rendering.md.').toStrictEqual(Object.keys(pinned.hashes).toSorted());
});

it('gives every render revision up to RENDER_REVISION a row in the rendering guide', async () => {
  const documented = Array.from((await section()).matchAll(/^\| `(\d+)`\s*\|\s*[^|]+\|$/gmu), ([, revision]) => Number(revision));
  expect(documented, 'Add a row for each render revision, in order, to the table in docs/rendering.md.').toStrictEqual(
    Array.from({ length: RENDER_REVISION }, (_, index) => index + 1),
  );
});
