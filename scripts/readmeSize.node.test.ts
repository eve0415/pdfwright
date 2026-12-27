import { glob, stat } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

const root = path.dirname(import.meta.dirname);

// GitHub cuts a README off past 500 KiB (https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-readmes), so a longer one loses its last sections.
const RENDERED_BYTES = 500 * 1024;

it('keeps every README within the length GitHub renders', async () => {
  const readmes = await Array.fromAsync(glob(['README.md', 'packages/*/README.md'], { cwd: root }));
  expect(readmes.toSorted()).toStrictEqual(['README.md', 'packages/core/README.md', 'packages/illustrator/README.md']);
  const sizes = await Promise.all(readmes.map(async file => ({ file, size: (await stat(path.join(root, file))).size })));
  expect(
    sizes.filter(({ size }) => size > RENDERED_BYTES),
    'Move reference material into docs/ and link to it.',
  ).toStrictEqual([]);
});
