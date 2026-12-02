import type { ByteView } from '../bytes/spanView.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LexContext, Lexer, Token } from '../parse/lexer.ts';

import { byteRange, byteView } from '../bytes/spanView.ts';
import { CONTENT_VALUE_LIMIT, MAX_CONTENT_OPERANDS } from '../content/contentOperations.ts';
import { InlineImageEnds, inlineImageExtent } from '../content/inlineImageData.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { DEFAULT_WALK_LIMITS } from '../object/valueWalk.ts';
import { DEFAULT_MAX_TOKEN_BYTES, lexerForView } from '../parse/lexer.ts';
import { chargeLexer, parseObject } from '../parse/parseObject.ts';

const quiet = (): LexContext => ({
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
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
      return depth === DEFAULT_WALK_LIMITS.recursionDepth ? canonicalDeep(value) : `[${value.items.map(item => canonical(item, depth + 1)).join(' ')}]`;
    }
    case 'dictionary': {
      if (depth === DEFAULT_WALK_LIMITS.recursionDepth) {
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

function* canonicalParts(container: Container): Generator<string | PdfDirectObject> {
  if (container.kind === 'array') {
    yield '[';
    for (const [index, item] of container.items.entries()) {
      if (index > 0) {
        yield ' ';
      }
      // The shallow array walk leaves holes empty when it joins the items.
      if (index in container.items) {
        yield item;
      }
    }
    yield ']';
  } else {
    yield '<<';
    // Each key is unique, so the key and its following space determine the entry's position.
    const entries = Array.from(container.entries.entries(), ([key, item]) => [`/${hex(key)} `, item] as const);
    entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    let separator = '';
    for (const [key, item] of entries) {
      yield separator + key;
      yield item;
      separator = ' ';
    }
    yield '>>';
  }
}

const canonicalDeep = (value: Container): string => {
  const active = new Set<ContainerStorage>();
  const frames: Array<{ storage: ContainerStorage; parts: Generator<string | PdfDirectObject> }> = [];
  const fragments: Array<string> = [];
  const enter = (container: Container): void => {
    const storage = container.kind === 'array' ? container.items : container.entries;
    if (active.has(storage)) {
      throw new InvalidArgumentError('a content operand contains itself', 'cyclic-object');
    }
    active.add(storage);
    frames.push({ storage, parts: canonicalParts(container) });
  };
  enter(value);
  for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
    const part = frame.parts.next();
    if (part.done === true) {
      active.delete(frame.storage);
      frames.pop();
    } else if (typeof part.value === 'string') {
      fragments.push(part.value);
    } else if (part.value.kind === 'array' || part.value.kind === 'dictionary') {
      enter(part.value);
    } else {
      fragments.push(canonical(part.value));
    }
  }
  return fragments.join('');
};

const operatorText = (lexer: Lexer, token: Token): string => {
  const decoder = new TextDecoder('latin1');
  return streamSpans(byteRange(lexer.source, token.start, token.end))
    .map(span => decoder.decode(span))
    .join('');
};

/**
 * Splits content into operations, each its operands followed by its operator, as canonical text that ignores white space, comments and number spellings; operations compare as exact text.
 * ISO 32000-1:2008, 7.8.2: "A content stream is a PDF stream object whose data consists of a sequence of instructions describing the graphical elements to be painted on a page."
 * Throws ParseError for operands that cannot be read, such as an unterminated string. The values and bytes lexed are charged to `meter`, also when reading fails.
 */
export const contentOperations = (data: StreamBytes, maxNesting: number, meter: WorkBudget): Array<string> =>
  Array.from(contentOperationIterator({ bytes: byteView(data) }, maxNesting, meter, { boundOperands: false }), operation => operation.text);

export interface ContentTokenReader {
  readonly bytes: ByteView;
  readonly readInlineImage?: (lexer: Lexer, parameters: ReadonlyArray<PdfDirectObject>) => { readonly start: number; readonly end: number };
}

interface PositionedOperation {
  readonly text: string;
  readonly end: number;
}

interface ContentReaderOptions {
  readonly start?: number;
  readonly boundOperands?: boolean;
}

export const contentOperationIterator = function* (
  reader: ContentTokenReader,
  maxNesting: number,
  meter: WorkBudget,
  { start = 0, boundOperands = true }: ContentReaderOptions = {},
): Generator<PositionedOperation, void> {
  const lexer = lexerForView(reader.bytes, 0, start, true, quiet());
  try {
    yield* operationsFrom(lexer, maxNesting, boundOperands, reader.readInlineImage);
  } finally {
    chargeLexer(meter, lexer);
  }
};

const operationsFrom = function* (
  lexer: Lexer,
  maxNesting: number,
  boundOperands: boolean,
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
    if (boundOperands && operands.length >= MAX_CONTENT_OPERANDS) {
      throw new ResourceLimitError('content-operands', `content has more than ${String(MAX_CONTENT_OPERANDS)} pending operands`);
    }
    if (token.kind === 'invalid' || token.kind === 'arrayClose' || token.kind === 'dictionaryClose') {
      lexer.next();
      operands.push(`?${hex(byteRange(bytes, token.start, token.end))}`);
    } else {
      const value = parseObject(lexer, maxNesting, boundOperands ? CONTENT_VALUE_LIMIT : undefined);
      operands.push(canonical(value));
      imageParameters.push(value);
    }
  }
  if (operands.length > 0) {
    yield { text: operands.join(' '), end: lexer.position };
  }
};

export type ContentOperations = { readonly ok: true; readonly operations: ReadonlyArray<string> } | { readonly ok: false; readonly reason: string };

/** The operations of decoded content, or why they cannot be read; resource limits propagate. */
export const readOperations = (bytes: StreamBytes, maxNesting: number, meter: WorkBudget): ContentOperations => {
  try {
    return { ok: true, operations: contentOperations(bytes, maxNesting, meter) };
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
};
