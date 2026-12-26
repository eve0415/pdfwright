import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

import { srgbProfileModule } from './generateSrgbProfile.ts';

it('writes the committed module when run again on the committed profile', async () => {
  const profile = await readFile(path.join(import.meta.dirname, '../tests/fixtures/icc/sRGB2014.icc'));
  const committed = await readFile(path.join(import.meta.dirname, '../packages/core/src/color/srgbProfileData.ts'), 'utf8');
  expect(srgbProfileModule(profile)).toBe(committed);
});
