import type { Node } from './sourceSyntax.ts';

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseAst } from 'rolldown/parseAst';
import { expect, it } from 'vitest';

import { workspacePackages } from './packageEntries.ts';
import { identifierName, isNode, nodeList, nodeText, sourceModules, walk } from './sourceSyntax.ts';

const ROOT = path.dirname(import.meta.dirname);

const literalOf = (value: unknown): string | number | bigint | undefined =>
  isNode(value) &&
  value.type === 'Literal' &&
  'value' in value &&
  (typeof value.value === 'string' || typeof value.value === 'number' || typeof value.value === 'bigint')
    ? value.value
    : undefined;

/**
 * A `new TextDecoder` of a label that reads windows-1252 under a name of another encoding, as the WHATWG Encoding Standard, 4.2, maps `latin1` and `ascii`: bytes 0x80 to 0x9F come out as other characters than the code points of those values.
 * The text of a name or a token is `latin1` of object/objectValues.ts, and text that is to be read in windows-1252 says so by that label.
 */
const isMisnamedDecoder = (node: Node): boolean => {
  if (node.type !== 'NewExpression' || !('callee' in node) || !('arguments' in node) || identifierName(node.callee) !== 'TextDecoder') {
    return false;
  }
  const label = literalOf(nodeList(node.arguments)[0]);
  return typeof label === 'string' && label !== 'windows-1252' && new TextDecoder(label).encoding === 'windows-1252';
};

/**
 * A power whose base is not the literal 2: ECMA-262 leaves `**` of numbers implementation-approximated, so engines may differ in its last bits, while a power of two is exact, and so is a power of bigints, which a bigint literal as the base shows.
 * A square or a cube is written as a product, a power of 256 as one of 2, and a whole number raised to a count with `wholePower` of number/wholePower.ts.
 */
const isApproximatedPower = (node: Node): boolean => {
  if (!('operator' in node) || !('left' in node)) {
    return false;
  }
  const base = literalOf(node.left);
  return node.operator === '**=' || (node.operator === '**' && base !== 2 && typeof base !== 'bigint');
};

const refused = (source: string): ReadonlyArray<string> =>
  Array.from(walk(parseAst(source, { lang: 'ts' })))
    .filter(node => isMisnamedDecoder(node) || isApproximatedPower(node))
    .map(node => nodeText(source, node));

it('refuses a decoder that names windows-1252 as another encoding and a power of anything but 2 or a bigint literal', () => {
  const source = [
    "new TextDecoder('latin1'); new TextDecoder('ascii', { fatal: true }); new TextDecoder('ISO-8859-1');",
    "new TextDecoder('windows-1252'); new TextDecoder(); new TextDecoder('utf-8'); new TextDecoder('utf-16be'); new Other('latin1');",
    'a ** 2; 256 ** width; 2.5 ** 2; (2) ** bits; 2 ** -40; 10n ** BigInt(digits); 2n ** n; a * a; b **= 2; b *= 2;',
  ].join('\n');
  expect(refused(source)).toStrictEqual([
    "new TextDecoder('latin1')",
    "new TextDecoder('ascii', { fatal: true })",
    "new TextDecoder('ISO-8859-1')",
    'a ** 2',
    '256 ** width',
    '2.5 ** 2',
    'b **= 2',
  ]);
});

it('finds neither in the source of any package', async () => {
  const found: Array<string> = [];
  let modules = 0;
  for (const { directory } of await workspacePackages(ROOT)) {
    const source = path.join(directory, 'src');
    for (const module of await sourceModules(source)) {
      modules++;
      found.push(...refused(await readFile(path.join(source, module), 'utf8')).map(site => `${module}: ${site}`));
    }
  }
  expect(modules).toBeGreaterThan(0);
  expect(found).toStrictEqual([]);
});
