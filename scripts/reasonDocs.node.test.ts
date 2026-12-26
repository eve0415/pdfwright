import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { expect, it } from 'vitest';

import { reExports, workspacePackages } from './packageEntries.ts';

// The error table of Illustrator's README describes this reason's checks in the order the reader makes them, not as a list.
const DESCRIBED_IN_PROSE = 'IllustratorContainerReason';

// Every entry the manifests export, so that the reasons of a new subpath are checked as soon as an exports map names it.
const entryFiles = (await workspacePackages(path.dirname(import.meta.dirname))).flatMap(({ directory, entries: list }) =>
  list.map(({ source }) => pathToFileURL(path.join(directory, source))),
);
const entries = await Promise.all(
  entryFiles.map(async entry => {
    const readme = await readFile(new URL('../README.md', entry), 'utf8');
    return reExports(await readFile(entry, 'utf8'))
      .filter(({ name, typeOnly }) => typeOnly && name.endsWith('Reason') && name !== DESCRIBED_IN_PROSE)
      .map(({ name, from }) => ({ name, source: new URL(from, entry), readme }));
  }),
);

// The reason types with sections of their own: a union that takes one whole names it rather than listing its members again.
const documented = new Set(entries.flat().map(({ name }) => name));

const declaration = (name: string, text: string): RegExpMatchArray | null => new RegExp(`^export type ${name}\\s*=\\s*([^;]+);`, 'mu').exec(text);

const terms = (union: string): Array<string> =>
  union
    .replace(/^\|/u, '')
    .split('|')
    .map(term => term.trim());

// The members of `name` its documentation lists, the documented reason types it takes whole pushed to `named` instead.
const members = async (name: string, source: URL, named: Array<string>): Promise<Array<string>> => {
  const text = await readFile(source, 'utf8');
  const union = declaration(name, text.replaceAll(/\/\*\*[\s\S]*?\*\//gu, ''))?.[1]?.trim();
  if (union === undefined) {
    const imported = new RegExp(`^import type \\{[^}]*\\b${name}\\b[^}]*\\} from '([^']+)';`, 'mu').exec(text)?.[1];
    if (imported === undefined) {
      throw new Error(`missing declaration for ${name}`);
    }
    return members(name, new URL(imported, source), named);
  }
  const exclude = /^Exclude<(\w+),\s*([^>]+)>$/u.exec(union);
  if (exclude?.[1] !== undefined && exclude[2] !== undefined) {
    const omitted = new Set(terms(exclude[2]));
    return (await members(exclude[1], source, named)).filter(member => !omitted.has(`'${member}'`));
  }
  return (
    await Promise.all(
      terms(union).map(async term => {
        const literal = /^'([\w-]+)'$/u.exec(term)?.[1];
        if (literal !== undefined) {
          return [literal];
        }
        if (!/^\w+$/u.test(term)) {
          throw new Error(`unsupported member of ${name}: ${term}`);
        }
        if (documented.has(term)) {
          named.push(term);
          return [];
        }
        return members(term, source, named);
      }),
    )
  ).flat();
};

const reasons = (list: string): Array<string> => Array.from(list.matchAll(/^- `([\w-]+)` — .+$/gmu), match => match[1] ?? '');

it.each(entries.flat())('documents $name in declaration order', async ({ name, source, readme }) => {
  const text = await readFile(source, 'utf8');
  const before = text.slice(0, declaration(name, text)?.index).trimEnd();
  const doc = before.slice(before.lastIndexOf('/**')).replaceAll(/^ \* /gmu, '');
  const heading = name === 'ResourceLimitReason' ? '## Resource limit errors' : `### \`${name}\``;
  const section = readme.split(`${heading}\n`)[1]?.split(/^#{1,6} /mu)[0] ?? '';
  const docList = doc.match(/^- `.+$/gmu) ?? [];
  const readmeList = section.match(/^- `.+$/gmu) ?? [];
  const named: Array<string> = [];
  const expected = await members(name, source, named);
  expect({ doc: reasons(doc), readme: reasons(section) }).toStrictEqual({ doc: expected, readme: expected });
  expect({ doc: named.filter(type => !doc.includes(`\`${type}\``)), readme: named.filter(type => !section.includes(`\`${type}\``)) }).toStrictEqual({
    doc: [],
    readme: [],
  });
  expect(readmeList).toStrictEqual(docList);
});
