import { execFile } from 'node:child_process';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
const guides = ['README.md', 'packages/core/README.md', 'packages/illustrator/README.md', 'docs/writing.md'];

it('type-checks every TypeScript example in the READMEs and writing guide through the source package entries', async () => {
  await using directory = await mkdtempDisposable(path.join(root, '.readme-examples-'));
  const files: Array<string> = [];
  for (const guide of guides) {
    const text = await readFile(path.join(root, guide), 'utf8');
    const blocks = [...text.matchAll(/^```ts\r?\n([\s\S]*?)^```\s*$/gmu)];
    if (blocks.length === 0) {
      throw new Error(`${guide} has no TypeScript examples`);
    }
    for (const [index, block] of blocks.entries()) {
      const filename = `${guide.replaceAll('/', '-')}-${String(index + 1)}.ts`;
      const source = block[1];
      if (source === undefined) {
        throw new Error(`missing source for ${filename}`);
      }
      await writeFile(path.join(directory.path, filename), source);
      files.push(filename);
    }
  }

  // Inputs supplied by the caller in the placement, image, font, Illustrator reader and page conversion examples.
  await writeFile(
    path.join(directory.path, 'inputs.d.ts'),
    [
      'declare const sourceBytes: Uint8Array;',
      'declare const bytes: Uint8Array;',
      'declare const slices: ReadonlyArray<Uint8Array>;',
      'declare const bands: ReadonlyArray<{ readonly cmyk: Uint8Array; readonly alpha: Uint8Array }>;',
      "declare const mediaBox: import('@pdfwright/core').PdfRect;",
      'declare const pdfBytes: Uint8Array;',
      'declare const pressProfile: Uint8Array;',
    ].join('\n'),
  );
  await writeFile(
    path.join(directory.path, 'tsconfig.json'),
    JSON.stringify({
      extends: '../tsconfig.json',
      compilerOptions: { lib: ['ESNext', 'WebWorker'], noUnusedLocals: false, noUnusedParameters: false },
      files: ['inputs.d.ts', ...files],
    }),
  );
  await expect(run(path.join(root, 'node_modules/.bin/tsrs'), ['--project', directory.path, '--pretty', 'false'], { cwd: root })).resolves.toMatchObject({
    stdout: '',
    stderr: '',
  });
});
