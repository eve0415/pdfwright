import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** A node of the syntax tree `parseAst` gives a module. */
export interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

export const isNode = (value: unknown): value is Node =>
  typeof value === 'object' &&
  value !== null &&
  'type' in value &&
  typeof value.type === 'string' &&
  'start' in value &&
  typeof value.start === 'number' &&
  'end' in value &&
  typeof value.end === 'number';

export const identifierName = (value: unknown): string | undefined =>
  isNode(value) && value.type === 'Identifier' && 'name' in value && typeof value.name === 'string' ? value.name : undefined;

export const nodeList = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** Every node of the tree, depth first, but those that `enter` refuses and the nodes under them. */
export function* walk(value: unknown, enter: (node: Node) => boolean = () => true): Generator<Node> {
  if (typeof value !== 'object' || value === null) {
    return;
  }
  if (isNode(value)) {
    if (!enter(value)) {
      return;
    }
    yield value;
  }
  const children: ReadonlyArray<unknown> = Object.values(value);
  for (const child of children) {
    yield* walk(child, enter);
  }
}

/** The text of a node, with runs of white space made one space. */
export const nodeText = (source: string, node: Node): string => source.slice(node.start, node.end).replaceAll(/\s+/gu, ' ');

/** Every non-test `.ts` file under `source` that Git lists, tracked or untracked and not ignored, relative to that directory. */
export const sourceModules = async (source: string): Promise<ReadonlyArray<string>> => {
  const { stdout } = await promisify(execFile)('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], { cwd: source });
  return stdout.split('\0').filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
};
