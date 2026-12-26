import { readFile } from 'node:fs/promises';

import { expect, it } from 'vitest';

import pinned from '../packages/core/src/chargeRevisionCharges.json';

it('lists every pinned charge in the charge revision guide', async () => {
  const guide = await readFile(new URL('../docs/charge-revisions.md', import.meta.url), 'utf8');
  const section = guide.split(/^## /mu).find(part => part.startsWith('Pinned charges\n')) ?? '';
  const documented = Array.from(section.matchAll(/^\| `([\w.]+)`\s*\|\s*[^|]+\|$/gmu), ([, key]) => key ?? '');
  const charges = [...Object.keys(pinned.charges), ...Object.keys(pinned.nodeCharges)];
  expect(documented.toSorted(), 'Update the pinned charge table in docs/charge-revisions.md.').toStrictEqual(charges.toSorted());
});
