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

// Spellings British English does not share with American, found inside an identifier or a hyphenated string; the endings are those of verbs such as normalise and recognise, and no word American English spells with them.
const BRITISH =
  /colour|honour|behaviour|neighbour|favour|labour|centre|grey|licence|defence|catalogue|artefact|judgement|(?:al|an|ar|at|er|gn|il|im|on|or|th)is(?:e|ing|ation)|alys(?:e|ing)/iu;

describe('public declarations', () => {
  it.each(surfaces)('exports from an entry of $name every type its exports name, so that a caller can name it too', ({ declarations }) => {
    // Enough for a walk that stops at the entries, or reads nothing, to fail here.
    expect(declarations.length).toBeGreaterThan(60);
    expect(declarations.filter(({ exported }) => !exported).map(({ name, namedBy }) => `${name}, named by ${namedBy}`)).toStrictEqual([]);
  });

  it.each(surfaces)('spells every name and string value of the declarations of $name as American English does', ({ declarations }) => {
    expect(['PaintColour', 'colour-space', 'normalised', 'parameters', 'otherwise', 'PaintColor'].filter(word => BRITISH.test(word))).toStrictEqual([
      'PaintColour',
      'colour-space',
      'normalised',
    ]);
    expect(declarations.flatMap(({ name, words }) => words.filter(word => BRITISH.test(word)).map(word => `${word}, in ${name}`))).toStrictEqual([]);
  });
});
