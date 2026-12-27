import { readFile, readdir } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

const codeBlock = (readme: string, heading = '## Writing a print page'): string => {
  const section = readme.indexOf(heading);
  const opener = readme.indexOf('```ts\n', section);
  const start = opener + 6;
  const end = readme.indexOf('```', start);
  if (section === -1 || opener === -1 || end === -1) {
    throw new Error(`README code block under ${heading} is missing`);
  }
  return readme.slice(start, end);
};

const examples = [
  ['## Writing a print page', 'readmeExample.ts'],
  ['## Writing vertical text', '../../font/testing/verticalWritingExample.ts'],
  ['## Colorant names and overprint', 'colorantExample.ts'],
  ['## Page-piece data', 'pieceInfoExample.ts'],
  ['## Editing an existing file', 'editExample.ts'],
  ['## Placing chosen layers', '../../place/testing/whitePlateExample.ts'],
  ['### Paints', '../../inspect/testing/paintsOnlyWhiteExample.ts'],
  ['### Paint geometry', '../../inspect/testing/cutContourExample.ts'],
  ['### Optional content groups', '../../inspect/testing/layersPanelExample.ts'],
  ['### Checking the text of a proof', '../../inspect/testing/proofExample.ts'],
  ['## Rendering a page', '../../render/testing/renderExample.ts'],
  ['### Rendering in little memory', '../../render/testing/smallMemoryExample.ts'],
  ['### Reading from a random-access source', '../../render/testing/randomAccessExample.ts'],
  ['### Serving a remote source', '../../render/testing/remoteSourceExample.ts'],
  ['## Setting metadata', '../../metadata/testing/metadataExample.ts'],
  ['## Colour conversion and PDF/X-4 checks', '../../colorConvert/testing/printConversionExample.ts'],
  ['## Fixture PDFs for tests', '../../testing/fixtureExample.ts'],
] as const;

describe('readme example', () => {
  it.each(examples)('shows the runnable source under %s', async (heading, file) => {
    const readme = await readFile(new URL('../../../../../README.md', import.meta.url), 'utf8');
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    expect(codeBlock(readme, heading)).toBe(source);
  });

  it('covers every TypeScript code block', async () => {
    const readme = await readFile(new URL('../../../../../README.md', import.meta.url), 'utf8');
    expect([...readme.matchAll(/^```ts$/gmu)]).toHaveLength(examples.length);
  });
});

const guideExamples = [['writing.md', '## Drawing a positioned run', '../../font/testing/positionedRunExample.ts']] as const;

describe('guide examples', () => {
  const guides = new URL('../../../../../docs/', import.meta.url);

  it.each(guideExamples)('shows in %s the runnable source under %s', async (guide, heading, file) => {
    const text = await readFile(new URL(guide, guides), 'utf8');
    expect(codeBlock(text, heading)).toBe(await readFile(new URL(file, import.meta.url), 'utf8'));
  });

  it('covers every TypeScript code block', async () => {
    const files = (await readdir(guides, { recursive: true })).filter(file => file.endsWith('.md'));
    const blocks = await Promise.all(files.map(async file => [...(await readFile(new URL(file, guides), 'utf8')).matchAll(/^```ts$/gmu)].map(() => file)));
    expect(blocks.flat().toSorted()).toStrictEqual(guideExamples.map(([guide]) => guide).toSorted());
  });
});
