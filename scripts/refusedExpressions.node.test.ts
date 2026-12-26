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

// A type names a class without constructing one.
const TYPES: ReadonlySet<string> = new Set(['TSClassImplements', 'TSInterfaceHeritage', 'TSTypeAnnotation', 'TSTypeQuery', 'TSTypeReference']);

/** The text of a template literal without expressions, which names a property as a string literal does. */
const templateText = (value: unknown): string | undefined => {
  const [text, ...rest] = isNode(value) && 'quasis' in value ? nodeList(value.quasis) : [];
  const parts = rest.length === 0 && isNode(text) && 'value' in text ? text.value : undefined;
  return typeof parts === 'object' && parts !== null && 'cooked' in parts && typeof parts.cooked === 'string' ? parts.cooked : undefined;
};

/** The node that names TextDecoder in an expression that is the constructor: the expression itself, or the property of globalThis or any other object. */
const decoderName = (expression: unknown): Node | undefined => {
  const name = isNode(expression) && expression.type === 'MemberExpression' && 'property' in expression ? expression.property : expression;
  return isNode(name) && (identifierName(name) ?? literalOf(name) ?? templateText(name)) === 'TextDecoder' ? name : undefined;
};

/**
 * A `new TextDecoder` whose label does not show which encoding it reads: any but a string literal, and one that reads windows-1252 under a name of another encoding, as the WHATWG Encoding Standard, 4.2, maps `latin1` and `ascii`: bytes 0x80 to 0x9F come out as other characters than the code points of those values.
 * The text of a name or a token is `latin1` of object/objectValues.ts, and text that is to be read in windows-1252 says so by that label.
 */
const isUnclearDecoder = (node: Node): boolean => {
  if (node.type !== 'NewExpression' || !('callee' in node) || !('arguments' in node) || decoderName(node.callee) === undefined) {
    return false;
  }
  const [label] = nodeList(node.arguments);
  const text = literalOf(label);
  return label !== undefined && (typeof text !== 'string' || (text !== 'windows-1252' && new TextDecoder(text).encoding === 'windows-1252'));
};

// The Math functions whose result is a whole number for any finite one.
const ROUNDINGS: ReadonlySet<string> = new Set(['ceil', 'floor', 'round', 'trunc']);

// The operators that give a whole number for whole operands. A quotient of them need not be whole, and neither need a power, whose exponent can be negative.
const WHOLE_OPERATORS: ReadonlySet<unknown> = new Set(['+', '-', '*', '%']);

const isOfMath = (expression: Node): boolean => 'object' in expression && identifierName(expression.object) === 'Math';

const isRounding = (callee: unknown): boolean =>
  isNode(callee) && isOfMath(callee) && 'property' in callee && ROUNDINGS.has(identifierName(callee.property) ?? '');

/**
 * Whether an exponent reads as a whole number: a whole literal, a number that Math rounds, a variable or a property of anything but Math, or a sum, difference, product, remainder or negative of these.
 * The scan does not know the value of a variable or a property and takes it to be whole. Any other expression, such as a quotient, a power, a call or a condition, is refused rather than judged.
 */
const isWhole = (exponent: unknown): boolean => {
  if (!isNode(exponent)) {
    return false;
  }
  switch (exponent.type) {
    case 'Literal': {
      return Number.isInteger(literalOf(exponent));
    }
    case 'Identifier': {
      return true;
    }
    case 'MemberExpression': {
      return !isOfMath(exponent);
    }
    case 'CallExpression': {
      return 'callee' in exponent && isRounding(exponent.callee);
    }
    case 'UnaryExpression': {
      return 'operator' in exponent && WHOLE_OPERATORS.has(exponent.operator) && 'argument' in exponent && isWhole(exponent.argument);
    }
    case 'BinaryExpression': {
      return (
        'operator' in exponent &&
        WHOLE_OPERATORS.has(exponent.operator) &&
        'left' in exponent &&
        isWhole(exponent.left) &&
        'right' in exponent &&
        isWhole(exponent.right)
      );
    }
    default: {
      return false;
    }
  }
};

/**
 * A power that is not one of the literal 2 to a whole number: ECMA-262 leaves `**` of numbers implementation-approximated, so engines may differ in its last bits, while a whole power of two is exact, and so is a power of bigints, which a bigint literal as the base shows.
 * A square or a cube is written as a product, a power of 256 as one of 2, and a whole number raised to a count with `wholePower` of number/wholePower.ts.
 */
const isApproximatedPower = (node: Node): boolean => {
  if (!('operator' in node) || !('left' in node) || !('right' in node) || (node.operator !== '**' && node.operator !== '**=')) {
    return false;
  }
  const base = literalOf(node.left);
  return typeof base !== 'bigint' && (base !== 2 || !isWhole(node.right));
};

const refused = (source: string): ReadonlyArray<string> => {
  const nodes = Array.from(walk(parseAst(source, { lang: 'ts' }), node => !TYPES.has(node.type)));
  const called = new Set(nodes.map(node => (node.type === 'NewExpression' && 'callee' in node ? decoderName(node.callee) : undefined)));
  // A decoder made through another name could take any label, so the constructor is named only where it is called.
  const isUncalledDecoder = (node: Node): boolean => decoderName(node) === node && !called.has(node);
  return nodes.filter(node => isUnclearDecoder(node) || isUncalledDecoder(node) || isApproximatedPower(node)).map(node => nodeText(source, node));
};

it('refuses a decoder whose label names windows-1252 as another encoding or is no string literal, however it reaches the constructor', () => {
  const source = [
    "new TextDecoder('latin1'); new TextDecoder('ascii', { fatal: true }); new globalThis.TextDecoder('ISO-8859-1'); new self['TextDecoder']('latin1');",
    "new TextDecoder('windows-1252'); new TextDecoder(); new TextDecoder('utf-8'); new globalThis.TextDecoder('utf-16be'); new Other('latin1');",
    'new TextDecoder(LABEL); new TextDecoder(`utf-8`); new globalThis.TextDecoder(label, { fatal: true }); new TextDecoder(...labels);',
    "new globalThis[`TextDecoder`](LABEL); new globalThis[`TextDecoder`]('utf-8');",
    'const Decoder = TextDecoder; Reflect.construct(globalThis.TextDecoder, labels); class Latin1 extends TextDecoder {}',
    'let decoder: TextDecoder | undefined; let make: typeof globalThis.TextDecoder; interface Fatal extends TextDecoder {}',
  ].join('\n');
  expect(refused(source)).toStrictEqual([
    "new TextDecoder('latin1')",
    "new TextDecoder('ascii', { fatal: true })",
    "new globalThis.TextDecoder('ISO-8859-1')",
    "new self['TextDecoder']('latin1')",
    'new TextDecoder(LABEL)',
    'new TextDecoder(`utf-8`)',
    'new globalThis.TextDecoder(label, { fatal: true })',
    'new TextDecoder(...labels)',
    'new globalThis[`TextDecoder`](LABEL)',
    'TextDecoder',
    'TextDecoder',
    'TextDecoder',
  ]);
});

it('refuses a power of anything but 2 or a bigint literal, and one of 2 whose exponent does not read as a whole number', () => {
  const source = [
    'a ** 2; 256 ** width; 2.5 ** 2; b **= 2;',
    '(2) ** bits; 2 ** -40; 2 ** (8 * width - 1); 2 ** 1e3; 10n ** BigInt(digits); 2n ** n; a * a; b *= 2; x / 3; 0.5;',
    '2 ** 0.5; 2 ** (x / 3); 2 ** -(bits * 1.5); 2 ** Math.abs(x / 3); 2 ** (Math.floor(x) + 0.5);',
    "2 ** (x /= 3); 2 ** (2 ** -1); 2 ** Math.sqrt(x); 2 ** Math.LOG2E; 2 ** -Math['PI']; 2 ** widthOf(x); 2 ** (x > 1 ? 1 : 0.5);",
    '2 ** Math.floor(x / 3); 2 ** (Math.trunc(x * 0.5) + 1); 2 ** -Math.round(x / 3); 2 ** (scan.low - bits[1] % 14);',
  ].join('\n');
  expect(refused(source)).toStrictEqual([
    'a ** 2',
    '256 ** width',
    '2.5 ** 2',
    'b **= 2',
    '2 ** 0.5',
    '2 ** (x / 3)',
    '2 ** -(bits * 1.5)',
    '2 ** Math.abs(x / 3)',
    '2 ** (Math.floor(x) + 0.5)',
    '2 ** (x /= 3)',
    '2 ** (2 ** -1)',
    '2 ** Math.sqrt(x)',
    '2 ** Math.LOG2E',
    "2 ** -Math['PI']",
    '2 ** widthOf(x)',
    '2 ** (x > 1 ? 1 : 0.5)',
  ]);
});

it('finds in the source of the packages only the decoder of XML, whose label is the encoding its bytes show', async () => {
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
  expect(found).toStrictEqual(['metadata/xmp/xmlTokenizer.ts: new TextDecoder(encoding, { fatal: true, ignoreBOM: true })']);
});
