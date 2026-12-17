import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseAst } from 'rolldown/parseAst';
import { describe, expect, it } from 'vitest';

const SOURCE = path.join(path.dirname(import.meta.dirname), 'packages', 'core', 'src');

// The modules that route each typed array or ArrayBuffer whose length the input, a limit the caller can raise or a render reservation sets through `allocate` or `allocateBytes` (packages/core/src/error/allocation.ts), as #409, #410, #411, #412 and #414 converted them and as render/renderPage.ts allocates the page buffer, so that the engine's refusal is a ResourceLimitError with reason `allocation-failed` (CWE-755) rather than a bare RangeError.
// Two kinds of allocation stay outside the scan on purpose (ECMA-262 16th edition (ES2025), 6.2.9.1 and 25.1.3.1; CWE-770).
// `new TextEncoder().encode(...)` is tier D: its input is a JS string the engine already holds and its output is at most three times that string's length, while `encodeInto` into an `allocateBytes` buffer would hold three times the string up front.
// Copies made with prototype methods such as `.slice()` cannot be told from string and array methods by syntax, so the name copies in parse/parseObject.ts, content/interpreter.ts, document/place/placePage.ts and inspect/colorants/listColorants.ts go through `copiedBytes` with nothing here to keep them there.
const CONVERTED = [
  'bytes/byteWriter.ts',
  'bytes/fixedBytes.ts',
  'bytes/spanView.ts',
  'colorConvert/convertForms.ts',
  'colorConvert/convertImages.ts',
  'colorConvert/imageRows.ts',
  'colorConvert/inlineAscii85.ts',
  'colorConvert/luminosityInline.ts',
  'colorConvert/luminosityMasks.ts',
  'colorConvert/rewriteContent.ts',
  'colorConvert/sourceSpace.ts',
  'content/interpreter.ts',
  'document/appendContent.ts',
  'document/contentBuilder.ts',
  'document/encodedImage.ts',
  'document/place/copyPage.ts',
  'document/place/placePage.ts',
  'filter/cutRows.ts',
  'filter/predictor.ts',
  'filter/streamedChunks.ts',
  'flate/inflate.ts',
  'font/cff/cffSubroutines.ts',
  'font/cff/cffSubset.ts',
  'font/cmap/codeMappings.ts',
  'font/embed/embedFont.ts',
  'font/embed/fontNames.ts',
  'font/embed/writeSfnt.ts',
  'font/fontFile/fontTables.ts',
  'font/fontFile/parseOpenTypeFont.ts',
  'font/fontFile/woffFile.ts',
  'font/lineBreak/lineBreaks.ts',
  'font/writtenForm.ts',
  'icc/iccStructure.ts',
  'icc/iccTags.ts',
  'inspect/paints/walkPaints.ts',
  'jpeg/decodeJpeg.ts',
  'jpeg/jpegCoefficients.ts',
  'jpeg/jpegMetadata.ts',
  'object/cloneObject.ts',
  'object/streamBytes.ts',
  'parse/byteSource.ts',
  'parse/lexer.ts',
  'parse/parseObject.ts',
  'png/decodePng.ts',
  'render/clip.ts',
  'render/encodePng.ts',
  'render/image/drawImage.ts',
  'render/image/imageCoverage.ts',
  'render/page/clipChain.ts',
  'render/page/drawPage.ts',
  'render/page/drawPath.ts',
  'render/page/glyphUnion.ts',
  'render/page/pageRender.ts',
  'render/page/paintColour.ts',
  'render/renderPage.ts',
  'render/scan.ts',
  'render/shading/meshTriangles.ts',
  'render/transparency/frames.ts',
  'resample/boxReducer.ts',
  'resample/resampleRows.ts',
  'resample/subsampleRows.ts',
  'save/xrefWriter.ts',
  'write/savedPdf.ts',
  'xref/objectIndex.ts',
  'xref/recover.ts',
] as const;

const CONSTRUCTORS: ReadonlySet<string> = new Set([
  'ArrayBuffer',
  'BigInt64Array',
  'BigUint64Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'Int16Array',
  'Int32Array',
  'Int8Array',
  'Uint16Array',
  'Uint32Array',
  'Uint8Array',
  'Uint8ClampedArray',
]);

// Each raw allocation of a computed length the converted modules keep, by the module and the expression's text, with the number of times it occurs. Each is of a size no input or raisable limit takes past a small fixed bound: tier A a size the code fixes, tier D a count bounded by the format or by what was already parsed and charged.
const ALLOWED = {
  'colorConvert/imageRows.ts: new Float64Array(channels)': { sites: 1, why: 'D: one double for each colour channel of a sample' },
  'font/embed/embedFont.ts: new Uint16Array(Math.min(maxCodes, Math.max(count, glyphs.length * 2)))': {
    sites: 1,
    why: 'D: at most maxCodes entries, 65,535 or fewer',
  },
  'font/lineBreak/lineBreaks.ts: new Int32Array(lines.length)': { sites: 2, why: 'A: one entry for each line of a generated Unicode table' },
  'jpeg/decodeJpeg.ts: new Int8Array(state.frame.components.length * 64)': {
    sites: 1,
    why: 'D: 64 coefficients for each of at most 255 frame components (ITU-T T.81, B.2.2)',
  },
  'render/encodePng.ts: new Uint8Array(values.length * 4)': { sites: 1, why: 'A: the few fixed fields of an IHDR, gAMA or cHRM chunk' },
  'render/shading/meshTriangles.ts: new Float64Array(row * 2)': { sites: 1, why: 'A: two rows of at most MAX_PATCH_STEPS + 1 points of a patch grid' },
  'render/shading/meshTriangles.ts: new Float64Array(slot(4))': { sites: 4, why: 'A: four vertices' },
  'render/shading/meshTriangles.ts: new Float64Array(slot(count))': { sites: 1, why: 'A: the 12 or 16 control points of a patch' },
  'save/xrefWriter.ts: new Uint8Array(Math.floor(PIECE_BYTES / tagged) * tagged)': {
    sites: 1,
    why: 'A: at most PIECE_BYTES, one piece of the cross-reference stream',
  },
  'save/xrefWriter.ts: new Uint8Array(rowBytes)': {
    sites: 1,
    why: 'D: one cross-reference stream row of at most a few dozen bytes (ISO 32000-1:2008, 7.5.8.2)',
  },
} as const satisfies Record<string, { readonly sites: number; readonly why: string }>;

interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' &&
  value !== null &&
  'type' in value &&
  typeof value.type === 'string' &&
  'start' in value &&
  typeof value.start === 'number' &&
  'end' in value &&
  typeof value.end === 'number';

const identifierName = (value: unknown): string | undefined =>
  isNode(value) && value.type === 'Identifier' && 'name' in value && typeof value.name === 'string' ? value.name : undefined;

const nodeList = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

// Every node of the tree, depth first.
function* walk(value: unknown): Generator<Node> {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  if (isNode(value)) {
    yield value;
  }
  const children: ReadonlyArray<unknown> = Object.values(value);
  for (const child of children) {
    yield* walk(child);
  }
}

// A numeric literal, `X.BYTES_PER_ELEMENT`, a name in `constants`, or arithmetic over them.
const isConstant = (value: unknown, constants: ReadonlySet<string>): boolean => {
  if (!isNode(value)) {
    return false;
  }
  switch (value.type) {
    case 'Literal':
      return 'value' in value && typeof value.value === 'number';
    case 'Identifier':
      return constants.has(identifierName(value) ?? '');
    case 'BinaryExpression':
      return 'left' in value && 'right' in value && isConstant(value.left, constants) && isConstant(value.right, constants);
    case 'UnaryExpression':
      return 'argument' in value && isConstant(value.argument, constants);
    case 'MemberExpression':
      return 'computed' in value && value.computed === false && 'property' in value && identifierName(value.property) === 'BYTES_PER_ELEMENT';
    default:
      return false;
  }
};

// The names a top-level `const` of the module binds to a constant, in order, so that a constant may use those before it.
const moduleConstants = (program: unknown): ReadonlySet<string> => {
  const constants = new Set<string>();
  const statements = isNode(program) && 'body' in program ? nodeList(program.body) : [];
  for (const statement of statements) {
    const declaration = isNode(statement) && statement.type === 'ExportNamedDeclaration' && 'declaration' in statement ? statement.declaration : statement;
    if (
      !isNode(declaration) ||
      declaration.type !== 'VariableDeclaration' ||
      !('kind' in declaration) ||
      declaration.kind !== 'const' ||
      !('declarations' in declaration)
    ) {
      continue;
    }
    for (const declarator of nodeList(declaration.declarations)) {
      if (isNode(declarator) && 'id' in declarator && 'init' in declarator && isConstant(declarator.init, constants)) {
        constants.add(identifierName(declarator.id) ?? '');
      }
    }
  }
  return constants;
};

/**
 * Each `new` of a typed array or an ArrayBuffer in `source` whose length is not a constant, as its text with runs of white space made one space.
 * A typed array constructed with no argument is empty, and one constructed with two or more is a view over an existing buffer (ECMA-262 16th edition (ES2025), 23.2.5.1), so neither allocates. One argument that is not a constant is a computed length or an array to copy, and both allocate. An ArrayBuffer allocates whatever its second argument (25.1.4.1).
 */
const rawAllocations = (source: string): ReadonlyArray<string> => {
  const program = parseAst(source, { lang: 'ts' });
  const constants = moduleConstants(program);
  const found: Array<string> = [];
  for (const node of walk(program)) {
    if (node.type !== 'NewExpression' || !('callee' in node) || !('arguments' in node)) {
      continue;
    }
    const callee = identifierName(node.callee);
    const [length, ...rest] = nodeList(node.arguments);
    if (
      callee === undefined ||
      !CONSTRUCTORS.has(callee) ||
      length === undefined ||
      (callee !== 'ArrayBuffer' && rest.length > 0) ||
      isConstant(length, constants)
    ) {
      continue;
    }
    found.push(source.slice(node.start, node.end).replaceAll(/\s+/gu, ' '));
  }
  return found;
};

describe('allocation sites', () => {
  it('flags a computed length or a copy and passes a constant length, an empty array or a view', () => {
    const source = [
      'const K = 64;',
      'export const L = K * 2 + 1;',
      'let m = 8;',
      'new Uint8Array(16); new Uint8Array(); new Uint8Array(K); new Float64Array(L - 1); new Int32Array(-K);',
      'new ArrayBuffer(Float64Array.BYTES_PER_ELEMENT); new Uint8Array(buffer, 0, n); new Uint16Array(buffer, 4);',
      'allocate(Uint8Array, n, "x"); new Map(n); new Uint8Array(m);',
      'new Uint8Array(n); new Float64Array(a.length * 2); new Uint8Array(view); new ArrayBuffer(n, options); new BigInt64Array(K + n);',
      'class C { field = new Uint32Array(\n  count\n); }',
    ].join('\n');
    expect(rawAllocations(source)).toStrictEqual([
      'new Uint8Array(m)',
      'new Uint8Array(n)',
      'new Float64Array(a.length * 2)',
      'new Uint8Array(view)',
      'new ArrayBuffer(n, options)',
      'new BigInt64Array(K + n)',
      'new Uint32Array( count )',
    ]);
  });

  it('allocates a computed length only through allocate in the converted modules, beside the listed sites of a bounded size', async () => {
    const found: Array<string> = [];
    for (const file of CONVERTED) {
      found.push(...rawAllocations(await readFile(path.join(SOURCE, file), 'utf8')).map(site => `${file}: ${site}`));
    }
    const allowed = Object.entries(ALLOWED).flatMap(([site, { sites }]) => Array.from({ length: sites }, () => site));
    expect(found.toSorted()).toStrictEqual(allowed.toSorted());
  });
});
