import type { SpaceComponents } from '../content/inlineImageData.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ByteView } from '../object/spanView.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { LexContext, Lexer, Token } from '../parse/lexer.ts';

import { compareBytes } from '../bytes/compareBytes.ts';
import { hexText } from '../bytes/hexText.ts';
import { CONTENT_VALUE_LIMIT, MAX_CONTENT_OPERANDS } from '../content/contentOperations.ts';
import { InlineImageEnds, inlineImageExtent } from '../content/inlineImageData.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { byteRange } from '../object/spanView.ts';
import { sameStreamBytes, streamSpans } from '../object/streamBytes.ts';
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

// The longest string, name, token or image data that an operation's text spells; a longer one is kept as its bytes.
const MAX_SPELLED_BYTES = 64;

// Bytes in the text of an operation: two hexadecimal digits each, or their number after a sign that no digit is, with the bytes themselves added to `long`.
const spelled = (bytes: MemoryStreamBytes, long: Array<MemoryStreamBytes>): string => {
  if (bytes.byteLength > MAX_SPELLED_BYTES) {
    long.push(bytes);
    return `#${String(bytes.byteLength)}`;
  }
  return streamSpans(bytes).map(hexText).join('');
};

const sortedEntries = (entries: DictionaryEntries): Array<[Uint8Array, PdfDirectObject]> =>
  Array.from(entries.entries()).sort(([left], [right]) => compareBytes(left, right));

/**
 * The text of an operand, equal for operands that compare by value: numbers by value whether integer or real, names and strings by their decoded bytes, dictionaries regardless of key order.
 * Bytes too long to spell are added to `long` in the order the text names them, so that two operands are equal when their texts and those bytes are.
 */
export const canonical = (value: PdfDirectObject, long: Array<MemoryStreamBytes> = [], depth = 0): string => {
  switch (value.kind) {
    case 'integer':
    case 'real': {
      return `n${String(typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator))}`;
    }
    case 'name': {
      return `/${spelled(value.bytes, long)}`;
    }
    case 'string': {
      return `(${spelled(value.bytes, long)})`;
    }
    case 'invalid': {
      return `?${spelled(value.bytes, long)}`;
    }
    case 'array': {
      return depth >= DEFAULT_WALK_LIMITS.recursionDepth
        ? canonicalDeep(value, long)
        : `[${value.items.map(item => canonical(item, long, depth + 1)).join(' ')}]`;
    }
    case 'dictionary': {
      if (depth >= DEFAULT_WALK_LIMITS.recursionDepth) {
        return canonicalDeep(value, long);
      }
      return `<<${sortedEntries(value.entries)
        .map(([key, item]) => `/${spelled(key, long)} ${canonical(item, long, depth + 1)}`)
        .join(' ')}>>`;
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
  | { kind: 'dictionary'; storage: DictionaryEntries; entries: ReturnType<typeof sortedEntries>; index: number; unaryParents: number };

const CYCLE_MESSAGE = 'a content operand contains itself';

const canonicalDeep = (root: Container, long: Array<MemoryStreamBytes>): string => {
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
        fragments.push('<<');
        frames.push({ kind: 'dictionary', storage: value.entries, entries: sortedEntries(value.entries), index: 0, unaryParents });
      }
    } else {
      fragments.push(canonical(value, long));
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
          fragments.push(`${frame.index === 0 ? '' : ' '}/${spelled(entry[0], long)} `);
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
  /** The number of components of the space an inline image names in the resources of the content; not asked with `readInlineImage`. */
  readonly components?: SpaceComponents | undefined;
  readonly readInlineImage?: (lexer: Lexer, parameters: ReadonlyArray<PdfDirectObject>) => { readonly start: number; readonly end: number };
}

/** An operation: the canonical text of its operands and image data, the bytes that text gives only the lengths of, and its operator. */
interface PositionedOperation {
  readonly operands: string;
  readonly long: ReadonlyArray<MemoryStreamBytes>;
  /** Absent for operands at the end of the content that no operator follows; kept apart from their text, since an operator may be spelled like an operand's. */
  readonly operator: string | undefined;
  /** Where the content after it starts. */
  readonly end: number;
}

/**
 * Splits content into operations, each its operands followed by its operator, as canonical text that ignores white space, comments and number spellings, with the strings, names, tokens and image data too long to spell beside it as bytes.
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
    yield* operationsFrom(lexer, maxNesting, reader);
  } finally {
    chargeLexer(meter, lexer);
  }
};

const operationsFrom = function* (lexer: Lexer, maxNesting: number, { components, readInlineImage }: ContentTokenReader): Generator<PositionedOperation, void> {
  const { source: bytes } = lexer;
  let imageEnds: InlineImageEnds | undefined;
  let operands: Array<string> = [];
  let long: Array<MemoryStreamBytes> = [];
  let imageParameters: Array<PdfDirectObject> = [];
  for (let token = lexer.peek(); token.kind !== 'eof'; token = lexer.peek()) {
    if (token.kind === 'keyword' && token.keyword !== 'true' && token.keyword !== 'false' && token.keyword !== 'null') {
      lexer.next();
      const operator = operatorText(lexer, token);
      if (operator === 'ID') {
        const { start, end } =
          readInlineImage?.(lexer, imageParameters) ?? inlineImageExtent(lexer, imageParameters, (imageEnds ??= new InlineImageEnds(bytes)), components);
        operands.push(`ID${spelled(byteRange(bytes, start, end), long)}`);
      }
      yield { operands: operands.join(' '), long, operator, end: lexer.position };
      operands = [];
      long = [];
      imageParameters = [];
      continue;
    }
    if (operands.length >= MAX_CONTENT_OPERANDS) {
      throw new ResourceLimitError('content-operands', `content has more than ${String(MAX_CONTENT_OPERANDS)} pending operands`);
    }
    if (token.kind === 'invalid' || token.kind === 'arrayClose' || token.kind === 'dictionaryClose') {
      lexer.next();
      operands.push(`?${spelled(byteRange(bytes, token.start, token.end), long)}`);
    } else {
      const value = parseObject(lexer, maxNesting, CONTENT_VALUE_LIMIT);
      operands.push(canonical(value, long));
      imageParameters.push(value);
    }
  }
  if (operands.length > 0) {
    yield { operands: operands.join(' '), long, operator: undefined, end: lexer.position };
  }
};

/** Whether two operations have the same operator and operands of the same values; also when there is neither. */
export const sameOperation = (left: PositionedOperation | undefined, right: PositionedOperation | undefined): boolean =>
  left?.operator === right?.operator &&
  left?.operands === right?.operands &&
  // Equal texts name equally many runs of bytes.
  (left?.long ?? []).every((bytes, index) => {
    const other = right?.long[index];
    return other !== undefined && sameStreamBytes(bytes, other);
  });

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

  next(): PositionedOperation | undefined {
    try {
      const { value } = this.iterator.next();
      if (value !== undefined) {
        this.count++;
        this.position = value.end;
        return value;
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
      same &&= sameOperation(left, right);
    }
  } finally {
    a.close();
    b.close();
  }
  return same;
};
