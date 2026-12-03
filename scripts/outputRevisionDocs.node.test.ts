import { readFile } from 'node:fs/promises';

import { expect, it } from 'vitest';

import core from '../packages/core/src/outputRevisionHashes.json';
import illustrator from '../packages/illustrator/src/outputRevisionHashes.json';

it('lists every pinned PDF in the writing guide', async () => {
  const guide = await readFile(new URL('../docs/writing.md', import.meta.url), 'utf8');
  const section = guide.split(/^## /mu).find(part => part.startsWith('Output revisions\n')) ?? '';
  const documented = Array.from(section.matchAll(/^\| `(@pdfwright\/\w+)`\s*\| `(\w+)`\s*\|\s*[^|]+\|$/gmu), ([, pkg, key]) => `${pkg ?? ''}/${key ?? ''}`);
  const pinned = [
    ...Object.keys(core.hashes).map(key => `@pdfwright/core/${key}`),
    ...Object.keys(illustrator.hashes).map(key => `@pdfwright/illustrator/${key}`),
  ];
  expect(documented.toSorted(), 'Update the pinned PDF table in docs/writing.md.').toStrictEqual(pinned.toSorted());
});
