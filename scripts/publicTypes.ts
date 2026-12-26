// Walks the declarations the entries of a package export, so that a check can read every name and string value a caller meets.

import type { Node } from './sourceSyntax.ts';

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseAst } from 'rolldown/parseAst';

import { identifierName, isNode, nodeList } from './sourceSyntax.ts';

/** One declaration a caller of a package can reach. */
export interface PublicDeclaration {
  readonly name: string;
  /** The module that declares it, an absolute path. */
  readonly module: string;
  /** The declarations that name it first, the entry itself for an exported one. */
  readonly namedBy: string;
  /** Whether an entry exports it. */
  readonly exported: boolean;
  /** Its name, the names of its members and parameters, and the strings its types take, as written. */
  readonly words: ReadonlyArray<string>;
}

interface Module {
  /** The top-level declarations by name. */
  readonly declared: ReadonlyMap<string, Node>;
  /** The names imported or re-exported from other modules of the package, with the module and the name there. */
  readonly imported: ReadonlyMap<string, { readonly module: string; readonly name: string }>;
}

// The child of a node under a key: a node, the nodes of a list, or a string.
const childNode = (node: Node | undefined, key: string): Node | undefined => {
  const child: unknown = node === undefined ? undefined : Object.entries(node).find(([name]) => name === key)?.[1];
  return isNode(child) ? child : undefined;
};

const childNodes = (node: Node | undefined, key: string): ReadonlyArray<Node> => {
  const child: unknown = node === undefined ? undefined : Object.entries(node).find(([name]) => name === key)?.[1];
  return nodeList(child).filter(isNode);
};

const childText = (node: Node | undefined, key: string): string | undefined => {
  const child: unknown = node === undefined ? undefined : Object.entries(node).find(([name]) => name === key)?.[1];
  return typeof child === 'string' ? child : undefined;
};

const specifierNames = (specifier: Node): { readonly local: string; readonly source: string } | undefined => {
  const local = identifierName(childNode(specifier, 'local'));
  const source = identifierName(childNode(specifier, 'imported'));
  const exported = identifierName(childNode(specifier, 'exported'));
  // An export specifier's `local` is the name in the other module and its `exported` the name here.
  if (exported !== undefined && local !== undefined) {
    return { local: exported, source: local };
  }
  return local === undefined || source === undefined ? undefined : { local, source };
};

const readModule = async (file: string): Promise<Module> => {
  const declared = new Map<string, Node>();
  const imported = new Map<string, { readonly module: string; readonly name: string }>();
  for (const statement of parseAst(await readFile(file, 'utf8'), { lang: 'ts', sourceType: 'module' }).body) {
    const from = childText(childNode(statement, 'source'), 'value');
    if (from !== undefined) {
      for (const specifier of from.startsWith('.') ? childNodes(statement, 'specifiers') : []) {
        const names = specifierNames(specifier);
        if (names !== undefined) {
          imported.set(names.local, { module: path.join(path.dirname(file), from), name: names.source });
        }
      }
      continue;
    }
    const declaration = childNode(statement, 'declaration') ?? statement;
    for (const node of [declaration, ...childNodes(declaration, 'declarations')]) {
      const name = identifierName(childNode(node, 'id'));
      // The first of a function's overloads, which are the signatures callers see, stands for all; the walk of a function reads each.
      if (name !== undefined && !declared.has(name)) {
        declared.set(name, node);
      }
    }
  }
  return { declared, imported };
};

// What a caller does not see of a declaration: the code of a function, a private member, and the value of a constant or a default.
const hidden = (node: Node, key: string): boolean => {
  if (key === 'body') {
    return node.type === 'ArrowFunctionExpression' || node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression';
  }
  if (key === 'init') {
    return childNode(childNode(node, 'id'), 'typeAnnotation') !== undefined;
  }
  return (key === 'value' && node.type === 'PropertyDefinition') || (key === 'right' && node.type === 'AssignmentPattern');
};

const isPrivate = (node: Node): boolean => childText(node, 'accessibility') === 'private' || childNode(node, 'key')?.type === 'PrivateIdentifier';

function* visible(value: unknown): Generator<Node> {
  if (typeof value !== 'object' || value === null || (isNode(value) && isPrivate(value))) {
    return;
  }
  if (isNode(value)) {
    yield value;
  }
  for (const [key, child] of Object.entries(value)) {
    if (!isNode(value) || !hidden(value, key)) {
      yield* visible(child);
    }
  }
}

const TYPE_NAMES: ReadonlyMap<string, string> = new Map([
  ['TSTypeReference', 'typeName'],
  ['TSTypeQuery', 'exprName'],
  ['TSInterfaceHeritage', 'expression'],
  ['TSClassImplements', 'expression'],
  ['ClassDeclaration', 'superClass'],
]);

const readDeclaration = (declaration: Node): { readonly names: ReadonlySet<string>; readonly words: ReadonlyArray<string> } => {
  const names = new Set<string>();
  const own = new Set<string>();
  const words: Array<string> = [];
  for (const node of visible(declaration)) {
    if (node.type === 'TSTypeParameter' || node.type === 'TSMappedType') {
      const name = identifierName(childNode(node, 'name')) ?? identifierName(childNode(node, 'key'));
      if (name !== undefined) {
        own.add(name);
      }
    }
    const named = identifierName(childNode(node, TYPE_NAMES.get(node.type) ?? ''));
    if (named !== undefined) {
      names.add(named);
    }
    const text = identifierName(node) ?? (node.type === 'Literal' ? childText(node, 'value') : undefined);
    if (text !== undefined) {
      words.push(text);
    }
  }
  return { names: new Set([...names].filter(name => !own.has(name))), words };
};

/** Every declaration that the entry modules export or that the declarations they export name, through any number of others, each once; names of other packages and of the language are left out. */
export const publicDeclarations = async (entries: ReadonlyArray<string>): Promise<ReadonlyArray<PublicDeclaration>> => {
  const modules = new Map<string, Promise<Module>>();
  const moduleOf = async (file: string): Promise<Module> => {
    const read = modules.get(file) ?? readModule(file);
    modules.set(file, read);
    return read;
  };
  // The declaration a name stands for, followed through imports and re-exports.
  const resolve = async (file: string, name: string): Promise<{ readonly module: string; readonly name: string; readonly node: Node } | undefined> => {
    const { declared, imported } = await moduleOf(file);
    const node = declared.get(name);
    if (node !== undefined) {
      return { module: file, name, node };
    }
    const from = imported.get(name);
    return from === undefined ? undefined : resolve(from.module, from.name);
  };
  const found = new Map<string, PublicDeclaration>();
  const visit = async (file: string, name: string, namedBy: string, exported: boolean): Promise<void> => {
    const target = await resolve(file, name);
    const key = `${target?.module ?? ''} ${target?.name ?? ''}`;
    if (target === undefined || found.has(key)) {
      return;
    }
    const { names, words } = readDeclaration(target.node);
    found.set(key, { name: target.name, module: target.module, namedBy, exported, words });
    for (const reference of names) {
      await visit(target.module, reference, target.name, false);
    }
  };
  // The exported names first, so that one an exported declaration also names counts as exported.
  const roots = (await Promise.all(entries.map(async entry => [...(await moduleOf(entry)).imported.keys()].map(name => ({ entry, name }))))).flat();
  const exported = new Set<string>();
  for (const { entry, name } of roots) {
    const target = await resolve(entry, name);
    exported.add(`${target?.module ?? ''} ${target?.name ?? ''}`);
  }
  for (const { entry, name } of roots) {
    await visit(entry, name, path.basename(entry), true);
  }
  return [...found].map(([key, declaration]) => ({ ...declaration, exported: exported.has(key) }));
};
