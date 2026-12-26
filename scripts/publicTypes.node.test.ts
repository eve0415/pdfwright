import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { workspacePackages } from './packageEntries.ts';
import { publicDeclarations } from './publicTypes.ts';

const packages = await workspacePackages(path.dirname(import.meta.dirname));

const surfaces = await Promise.all(
  packages.map(async ({ name, directory, entries }) => ({
    name,
    declarations: await publicDeclarations(entries.map(({ source }) => path.join(directory, source))),
  })),
);

describe('public declarations', () => {
  it.each(surfaces)('exports from an entry of $name every type its exports name, so that a caller can name it too', ({ declarations }) => {
    // Enough for a walk that stops at the entries, or reads nothing, to fail here.
    expect(declarations.length).toBeGreaterThan(60);
    expect(declarations.filter(({ exported }) => !exported).map(({ name, namedBy }) => `${name}, named by ${namedBy}`)).toStrictEqual([]);
  });
});
