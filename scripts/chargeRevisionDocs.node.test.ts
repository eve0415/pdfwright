import { readFile } from 'node:fs/promises';

import { expect, it } from 'vitest';

import pinned from '../packages/core/src/chargeRevisionCharges.json';

it('lists every pinned charge in the core README', async () => {
  const readme = await readFile(new URL('../packages/core/README.md', import.meta.url), 'utf8');
  const section = readme.split(/^### /mu).find(part => part.startsWith('Charge revision\n')) ?? '';
  const documented = Array.from(section.matchAll(/^\| `([\w.]+)`\s*\|\s*[^|]+\|$/gmu), ([, key]) => key ?? '');
  const charges = [...Object.keys(pinned.charges), ...Object.keys(pinned.nodeCharges)];
  expect(documented.toSorted(), 'Update the pinned charge table in packages/core/README.md.').toStrictEqual(charges.toSorted());
});
