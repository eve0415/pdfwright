import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

import { correctedProfile, defaultCmykProfileModule } from './generateDefaultCmykProfile.ts';

const original = async (): Promise<Uint8Array> => readFile(path.join(import.meta.dirname, '../tests/fixtures/icc/CGATS001Compat-v2-micro.icc'));

it('writes the committed module when run again on the committed profile', async () => {
  const committed = await readFile(path.join(import.meta.dirname, '../packages/core/src/render/colour/defaultCmykProfileData.ts'), 'utf8');
  expect(defaultCmykProfileModule(await original())).toBe(committed);
});

it('changes only the desc tag size and the profile ID', async () => {
  const before = await original();
  const after = correctedProfile(before);
  const changed = [...after.keys()].filter(index => after[index] !== before[index]);
  // The desc entry's size field is bytes 140 to 143 of the tag table; 95 becomes 28, a change in the last byte. The profile ID is bytes 84 to 99.
  expect(changed.filter(index => index < 84 || index > 99)).toStrictEqual([143]);
  expect([before[143], after[143]]).toStrictEqual([95, 28]);
  expect(Buffer.from(after.subarray(84, 100)).toString('hex')).not.toBe(Buffer.from(before.subarray(84, 100)).toString('hex'));
});

it('refuses a profile other than the published one', async () => {
  const altered = Uint8Array.from(await original());
  altered[8000] = (altered[8000] ?? 0) ^ 1;
  const sha256 = createHash('sha256').update(altered).digest('hex');
  expect(() => correctedProfile(altered)).toThrow(Error);
  expect(() => correctedProfile(altered)).toThrow(expect.objectContaining({ cause: { sha256 } }));
});
