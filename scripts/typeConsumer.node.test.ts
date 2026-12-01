import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { typeCheckFailures, typeConsumer } from './typeConsumer.ts';

const EXPORTED = [
  { name: 'run', from: './run.ts', typeOnly: false },
  { name: 'Shape', from: './shape.ts', typeOnly: true },
];

// The failing checkers, by name, for a consumer of an installed package `probe` whose declarations are `declarations`.
const failingCheckers = async (declarations: string): Promise<Array<string>> => {
  await using root = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-type-consumer-'));
  const installed = path.join(root.path, 'node_modules', 'probe');
  await mkdir(installed, { recursive: true });
  await writeFile(
    path.join(installed, 'package.json'),
    JSON.stringify({ name: 'probe', type: 'module', exports: { '.': { types: './index.d.ts', default: './index.js' } } }),
  );
  await writeFile(path.join(installed, 'index.d.ts'), declarations);
  await writeFile(path.join(installed, 'index.js'), 'export const run = () => 1;\n');
  await writeFile(path.join(root.path, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
  await writeFile(path.join(root.path, 'consumer.ts'), typeConsumer('probe', EXPORTED));
  return (await typeCheckFailures(root.path, ['consumer.ts'])).map(failure => failure.slice(0, failure.indexOf(':')));
};

const CHECKERS = ['deno check', 'TypeScript with node16 resolution', 'TypeScript with bundler resolution'];

describe('type consumer', () => {
  it('imports types as types and uses values in a value position', () => {
    expect(typeConsumer('probe', EXPORTED)).toBe(
      "import type { Shape } from 'probe';\nimport { run } from 'probe';\nexport const values = [run];\nexport type Types = [Shape];\n",
    );
  });

  it('passes declarations that declare each value as a value', async () => {
    await expect(failingCheckers('export declare const run: () => number;\nexport interface Shape {\n  readonly side: number;\n}\n')).resolves.toStrictEqual(
      [],
    );
  }, 60_000);

  it.each([
    ['a value declared as a type alone', 'type run = string;\nexport type { run };\nexport interface Shape {\n  readonly side: number;\n}\n'],
    ['a missing type', 'export declare const run: () => number;\n'],
    ['a missing value', 'export interface Shape {\n  readonly side: number;\n}\n'],
  ])(
    'fails every checker on %s',
    async (_, declarations) => {
      await expect(failingCheckers(declarations)).resolves.toStrictEqual(CHECKERS);
    },
    60_000,
  );
});
