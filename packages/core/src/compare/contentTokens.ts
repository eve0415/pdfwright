import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ByteView } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LexContext, Lexer, Token } from '../parse/lexer.ts';

import { CONTENT_VALUE_LIMIT, MAX_CONTENT_OPERANDS } from '../content/contentOperations.ts';
import { InlineImageEnds, inlineImageExtent } from '../content/inlineImageData.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { byteRange } from '../object/spanView.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { DEFAULT_WALK_LIMITS, singleItemArrayRun } from '../object/valueWalk.ts';
import { currentMeter } from '../operation/operation.ts';
import { DEFAULT_MAX_TOKEN_BYTES, lexerForView } from '../parse/lexer.ts';
import { chargeLexer, parseObject } from '../parse/parseObject.ts';

const quiet = (): LexContext => ({
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  warn: (): void => {
    // Content is compared, not validated; malformed operands compare by their bytes.
  },
  names: new Map(),
});

const hex = (bytes: StreamBytes): string => {
  let text = '';
  for (const span of streamSpans(bytes)) {
    for (const byte of span) {
      text += byte.toString(16).padStart(2, '0');
    }
  }
  return text;
};

// Operands compare by value: numbers by value whether integer or real, names and strings by their decoded bytes, dictionaries regardless of key order.
export const canonical = (value: PdfDirectObject, depth = 0): string => {
  switch (value.kind) {
    case 'integer':
    case 'real': {
      return `n${String(typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator))}`;
    }
    case 'name': {
      return `/${hex(value.bytes)}`;
    }
    case 'string': {
      return `(${hex(value.bytes)})`;
    }
    case 'invalid': {
      return `?${hex(value.bytes)}`;
    }
    case 'array': {
      return depth >= DEFAULT_WALK_LIMITS.recursionDepth ? canonicalDeep(value) : `[${value.items.map(item => canonical(item, depth + 1)).join(' ')}]`;
    }
    case 'dictionary': {
      if (depth >= DEFAULT_WALK_LIMITS.recursionDepth) {
        return canonicalDeep(value);
      }
      const entries = [...value.entries.entries()].map(([key, item]) => `/${hex(key)} ${canonical(item, depth + 1)}`);
      return `<<${entries.toSorted().join(' ')}>>`;
    }
    case 'boolean': {
      return value.value ? 'true' : 'false';
    }
    case 'reference': {
      return `r${String(value.objectNumber)}.${String(value.generation)}`;
    }
    case 'null': {
      return 'null';
    }
    default: {
      return 'null';
    }
  }
};

type Container = Extract<PdfDirectObject, { kind: 'array' | 'dictionary' }>;
type ContainerStorage = Extract<Container, { kind: 'array' }>['items'] | Extract<Container, { kind: 'dictionary' }>['entries'];

type ArrayItems = Extract<Container, { kind: 'array' }>['items'];
type DictionaryEntries = Extract<Container, { kind: 'dictionary' }>['entries'];
type CanonicalFrame =
  | { kind: 'array'; storage: ArrayItems; items: ReturnType<ArrayItems['entries']>; unaryParents: number }
  | { kind: 'dictionary'; storage: DictionaryEntries; entries: Array<readonly [string, PdfDirectObject]>; index: number; unaryParents: number };

const CYCLE_MESSAGE = 'a content operand contains itself';

const canonicalDeep = (root: Container): string => {
  const active = new Set<ContainerStorage>();
  const frames: Array<CanonicalFrame> = [];
  const fragments: Array<string> = [];
  let value: PdfDirectObject = root;
  for (;;) {
    let unaryParents = 0;
    if (value.kind === 'array' && value.items.length === 1) {
      [value, unaryParents] = singleItemArrayRun(value, CYCLE_MESSAGE);
      fragments.push('['.repeat(unaryParents));
    }
    if (value.kind === 'array' || value.kind === 'dictionary') {
      const storage = value.kind === 'array' ? value.items : value.entries;
      const inside = active.size;
      active.add(storage);
      if (active.size === inside) {
        throw new InvalidArgumentError(CYCLE_MESSAGE, 'cyclic-object');
      }
      if (value.kind === 'array') {
        fragments.push('[');
        frames.push({ kind: 'array', storage: value.items, items: value.items.entries(), unaryParents });
      } else {
        // Each key is unique, so the key and its following space determine the entry's position.
        const entries = Array.from(value.entries.entries(), ([key, item]) => [`/${hex(key)} `, item] as const);
        entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
        fragments.push('<<');
        frames.push({ kind: 'dictionary', storage: value.entries, entries, index: 0, unaryParents });
      }
    } else {
      fragments.push(canonical(value));
      if (unaryParents > 0) {
        fragments.push(']'.repeat(unaryParents));
      }
    }
    for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
      if (frame.kind === 'array') {
        const next = frame.items.next();
        if (next.done !== true) {
          const [index, item] = next.value;
          if (index > 0) {
            fragments.push(' ');
          }
          // The shallow walk leaves array holes empty when it joins the items.
          if (index in frame.storage) {
            value = item;
            break;
          }
          continue;
        }
        fragments.push(']');
      } else {
        const entry = frame.entries[frame.index];
        if (entry !== undefined) {
          fragments.push(frame.index === 0 ? entry[0] : ` ${entry[0]}`);
          frame.index++;
          value = entry[1];
          break;
        }
        fragments.push('>>');
      }
      if (frame.unaryParents > 0) {
        fragments.push(']'.repeat(frame.unaryParents));
      }
      active.delete(frame.storage);
      frames.pop();
    }
    if (frames.length === 0) {
      return fragments.join('');
    }
  }
};

const operatorText = (lexer: Lexer, token: Token): string => {
  const decoder = new TextDecoder('latin1');
  return streamSpans(byteRange(lexer.source, token.start, token.end))
    .map(span => decoder.decode(span))
    .join('');
};

export interface ContentTokenReader {
  readonly bytes: ByteView;
  readonly readInlineImage?: (lexer: Lexer, parameters: ReadonlyArray<PdfDirectObject>) => { readonly start: number; readonly end: number };
}

interface PositionedOperation {
  readonly text: string;
  readonly end: number;
}

/**
 * Splits content into operations, each its operands followed by its operator, as canonical text that ignores white space, comments and number spellings; operations compare as exact text.
 * ISO 32000-1:2008, 7.8.2: "A content stream is a PDF stream object whose data consists of a sequence of instructions describing the graphical elements to be painted on a page."
 * Throws ParseError for operands that cannot be read, such as an unterminated string, and ResourceLimitError past the content reader's limits of pending operands and of values in one operand. The values and bytes lexed are charged to `meter`, also when reading fails.
 */
export const contentOperationIterator = function* (
  reader: ContentTokenReader,
  maxNesting: number,
  meter: WorkBudget,
  start = 0,
): Generator<PositionedOperation, void> {
  const lexer = lexerForView(reader.bytes, 0, start, true, quiet());
  try {
    yield* operationsFrom(lexer, maxNesting, reader.readInlineImage);
  } finally {
    chargeLexer(meter, lexer);
  }
};

const operationsFrom = function* (
  lexer: Lexer,
  maxNesting: number,
  readInlineImage: ContentTokenReader['readInlineImage'],
): Generator<PositionedOperation, void> {
  const { source: bytes } = lexer;
  let imageEnds: InlineImageEnds | undefined;
  let operands: Array<string> = [];
  let imageParameters: Array<PdfDirectObject> = [];
  for (let token = lexer.peek(); token.kind !== 'eof'; token = lexer.peek()) {
    if (token.kind === 'keyword' && token.keyword !== 'true' && token.keyword !== 'false' && token.keyword !== 'null') {
      lexer.next();
      const operator = operatorText(lexer, token);
      if (operator === 'ID') {
        const { start, end } =
          readInlineImage?.(lexer, imageParameters) ?? inlineImageExtent(lexer, imageParameters, (imageEnds ??= new InlineImageEnds(bytes)));
        operands.push(`ID${hex(byteRange(bytes, start, end))}`);
      }
      yield { text: `${operands.join(' ')} ${operator}`, end: lexer.position };
      operands = [];
      imageParameters = [];
      continue;
    }
    if (operands.length >= MAX_CONTENT_OPERANDS) {
      throw new ResourceLimitError('content-operands', `content has more than ${String(MAX_CONTENT_OPERANDS)} pending operands`);
    }
    if (token.kind === 'invalid' || token.kind === 'arrayClose' || token.kind === 'dictionaryClose') {
      lexer.next();
      operands.push(`?${hex(byteRange(bytes, token.start, token.end))}`);
    } else {
      const value = parseObject(lexer, maxNesting, CONTENT_VALUE_LIMIT);
      operands.push(canonical(value));
      imageParameters.push(value);
    }
  }
  if (operands.length > 0) {
    yield { text: operands.join(' '), end: lexer.position };
  }
};

/** Reads the operations of one content one at a time, up to its end or to where it cannot be read; resource limits propagate. */
export class OperationWalk {
  private readonly iterator: ReturnType<typeof contentOperationIterator>;
  count = 0;
  position = 0;
  /** Why reading stopped before the end of the content. */
  error: string | undefined;

  constructor(view: ContentTokenReader, maxNesting: number, start = 0) {
    this.iterator = contentOperationIterator(view, maxNesting, currentMeter(), start);
  }

  next(): string | undefined {
    try {
      const { value } = this.iterator.next();
      if (value !== undefined) {
        this.count++;
        this.position = value.end;
        return value.text;
      }
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }
      this.error = error.message;
    }
    return undefined;
  }

  close(): void {
    this.iterator.return();
  }
}

/** Whether two walks give the same operations; both are read to where they end, so that content that cannot be read is known also when an earlier operation differs. */
export const sameOperations = (a: OperationWalk, b: OperationWalk): boolean => {
  let same = true;
  try {
    for (let left = a.next(), right = b.next(); left !== undefined || right !== undefined; left = a.next(), right = b.next()) {
      same &&= left === right;
    }
  } finally {
    a.close();
    b.close();
  }
  return same;
};
