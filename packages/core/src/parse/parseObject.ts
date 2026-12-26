import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { LexLimits, Lexer, Token } from './lexer.ts';

import { copiedBytes } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { LongNameKeys } from '../object/longNameKeys.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';

import { quotedBytes } from './loadWarning.ts';

/** A parsed value with the span of its bytes in the lexer's buffer; containers also record their children's spans. */
export interface SourceNode {
  readonly value: PdfDirectObject;
  readonly start: number;
  readonly end: number;
  readonly items?: ReadonlyArray<SourceNode>;
  /** Every entry in source order, duplicates included; `value` uses the last occurrence of a key. */
  readonly entries?: ReadonlyArray<SourceEntry>;
}

export interface SourceEntry {
  readonly key: Uint8Array;
  readonly keyStart: number;
  readonly keyEnd: number;
  readonly node: SourceNode;
}

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

const fail = (lexer: Lexer, message: string, token: Token): never => {
  throw new ParseError(message, lexer.base + token.start);
};

// ISO 32000-1:2008, 7.3.10: an indirect reference is "the object number, the generation number, and the keyword R". A reference to an object that does not exist resolves to null later, so any two integers are kept.
const referenceAfter = (lexer: Lexer, first: Extract<Token, { kind: 'integer' }>): PdfDirectObject => {
  const second = lexer.peek();
  if (second.kind !== 'integer') {
    return { kind: 'integer', value: first.value };
  }
  const keyword = lexer.peekSecond();
  if (keyword.kind !== 'keyword' || keyword.keyword !== 'R') {
    return { kind: 'integer', value: first.value };
  }
  lexer.next();
  lexer.next();
  return { kind: 'reference', objectNumber: first.value, generation: second.value };
};

const invalid = (lexer: Lexer, token: Token, reason: Extract<PdfDirectObject, { kind: 'invalid' }>['reason']): PdfDirectObject => {
  const bytes = lexer.slice(token.start, token.end);
  lexer.warn({ code: 'invalid-token', detail: `kept the token ${quotedBytes(bytes)} as raw bytes (${reason})` }, token.start);
  return { kind: 'invalid', bytes, reason };
};

const checkDepth = (depth: number, maxNesting: number): void => {
  // House limit, not a PDF rule: nesting deeper than maxNesting is refused. The parser keeps containers past its recursion limit on a stack of its own, so the limit bounds the depth that code reading a parsed value meets, not the parser's call stack.
  if (depth > maxNesting) {
    throw new ResourceLimitError('max-nesting', `arrays and dictionaries are nested deeper than maxNesting (${String(maxNesting)})`);
  }
};

/** Default values and dictionary keys per file object. */
export const DEFAULT_MAX_OBJECT_VALUES: number = 100_000;

/** Limits shared by initial reads and re-parses of file objects. */
export interface FileParseLimits extends LexLimits {
  readonly maxNesting: number;
  readonly maxObjectValues: number;
}

/** A direct object count limit, with the reason that selects file or content accounting. */
export interface ValueLimit {
  readonly max: number;
  readonly reason: 'max-object-values' | 'object-values';
}

export const fileValueLimit = (limits: Pick<FileParseLimits, 'maxObjectValues'>): ValueLimit => ({
  max: limits.maxObjectValues,
  reason: 'max-object-values',
});

/** Nesting depth up to which the parser recurses by default; a container deeper than this is parsed on an explicit stack, so a raised maxNesting does not exhaust the call stack. */
const RECURSION_DEPTH = 256;

type NameToken = Extract<Token, { kind: 'name' }>;

// The latin1 spelling of a key's decoded bytes, by which repeated keys are found, since a name the lexer does not share is an array of its own: the lexer's own, when it spelled the name to look it up in its table, so that the key is spelled once.
const spellingOf = (key: NameToken): string => key.spelling ?? latin1(key.bytes);

// ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key." Records a key in the keys of its dictionary seen so far, warning with a copy of its bytes when it repeats one.
const noteKey = (lexer: Lexer, { seen, longNames }: { readonly seen: Set<string>; readonly longNames: LongNameKeys }, key: NameToken): void => {
  const spelling = longNames.keyOf(spellingOf(key));
  if (seen.has(spelling)) {
    lexer.warn(
      { code: 'duplicate-key', detail: `duplicate dictionary key /${quotedBytes(key.bytes)}`, key: copiedBytes(key.bytes, 'the bytes of a name') },
      key.start,
    );
  }
  seen.add(spelling);
};

/** A container left open by the explicit-stack parse, with the key it will be stored under in its parent dictionary. */
type OpenContainer =
  | { readonly kind: 'array'; readonly start: number; readonly key: NameToken | undefined; readonly items: Array<SourceNode> }
  | {
      readonly kind: 'dictionary';
      readonly start: number;
      readonly key: NameToken | undefined;
      readonly entries: Array<SourceEntry>;
      readonly seen: Set<string>;
    };

const openContainer = (kind: 'array' | 'dictionary', start: number, key: NameToken | undefined): OpenContainer =>
  kind === 'array' ? { kind, start, key, items: [] } : { kind, start, key, entries: [], seen: new Set() };

const closedNode = (open: OpenContainer, end: number): SourceNode =>
  open.kind === 'array'
    ? { value: { kind: 'array', items: open.items.map(item => item.value) }, start: open.start, end, items: open.items }
    : {
        value: { kind: 'dictionary', entries: parsedDictionaryEntries(open.entries.map(({ key, node }) => [key, node.value] as const)) },
        start: open.start,
        end,
        entries: open.entries,
      };

const addChild = (open: OpenContainer, key: NameToken | undefined, node: SourceNode): void => {
  if (open.kind === 'array') {
    open.items.push(node);
  } else if (key !== undefined) {
    open.entries.push({ key: key.bytes, keyStart: key.start, keyEnd: key.end, node });
  }
};

class DirectObjectParser {
  private readonly lexer: Lexer;
  private readonly maxNesting: number;
  private readonly limit: ValueLimit | undefined;
  private nodes = 0;
  // The keys of the long names its dictionaries hold.
  private readonly longNames = new LongNameKeys();
  private readonly recursionLimit: number;

  constructor(lexer: Lexer, maxNesting: number, limit: ValueLimit | undefined, recursionDepth: number) {
    this.lexer = lexer;
    this.maxNesting = maxNesting;
    this.limit = limit;
    // At or below this depth checkDepth cannot throw, so the recursive methods skip it; past it, deep() checks every level.
    this.recursionLimit = Math.min(maxNesting, recursionDepth);
  }

  private countValue(): void {
    this.lexer.values++;
    if (this.limit !== undefined && ++this.nodes > this.limit.max) {
      const { max, reason } = this.limit;
      const counted = reason === 'max-object-values' ? 'values and dictionary keys' : 'values';
      throw new ResourceLimitError(reason, `a direct object has more than ${String(max)} ${counted}`);
    }
  }

  node(token: Token, depth: number): SourceNode {
    if (token.kind === 'arrayOpen') {
      this.countValue();
      return this.annotatedArray(token.start, depth + 1);
    }
    if (token.kind === 'dictionaryOpen') {
      this.countValue();
      return this.annotatedDictionary(token.start, depth + 1);
    }
    const value = this.value(token, depth);
    return { value, start: token.start, end: this.lexer.position };
  }

  value(token: Token, depth: number): PdfDirectObject {
    this.countValue();
    const { lexer } = this;
    switch (token.kind) {
      case 'integer': {
        return referenceAfter(lexer, token);
      }
      case 'real': {
        return { kind: 'real', value: token.value };
      }
      case 'name': {
        return { kind: 'name', bytes: token.bytes };
      }
      case 'string': {
        return { kind: 'string', bytes: token.bytes, encoding: token.encoding };
      }
      case 'invalid': {
        if (token.reason === 'stray-delimiter') {
          return fail(lexer, 'unexpected delimiter', token);
        }
        return invalid(lexer, token, token.reason);
      }
      case 'keyword': {
        if (token.keyword === 'true' || token.keyword === 'false') {
          return { kind: 'boolean', value: token.keyword === 'true' };
        }
        if (token.keyword === 'null') {
          return { kind: 'null' };
        }
        if (token.keyword === 'other') {
          return invalid(lexer, token, 'unknown-keyword');
        }
        return fail(lexer, `unexpected keyword ${token.keyword}`, token);
      }
      case 'arrayOpen': {
        return this.array(token.start, depth + 1);
      }
      case 'dictionaryOpen': {
        return this.dictionary(token.start, depth + 1);
      }
      case 'arrayClose': {
        return fail(lexer, 'unexpected end of array', token);
      }
      case 'dictionaryClose': {
        return fail(lexer, 'unexpected end of dictionary', token);
      }
      case 'eof': {
        return fail(lexer, 'unexpected end of data', token);
      }
      default: {
        return fail(lexer, 'unexpected token', token);
      }
    }
  }

  private annotatedArray(start: number, depth: number): SourceNode {
    if (depth > this.recursionLimit) {
      return this.deep('array', start, depth);
    }
    const items: Array<SourceNode> = [];
    for (let token = this.lexer.next(); token.kind !== 'arrayClose'; token = this.lexer.next()) {
      items.push(this.node(token, depth));
    }
    return { value: { kind: 'array', items: items.map(item => item.value) }, start, end: this.lexer.position, items };
  }

  private annotatedDictionary(start: number, depth: number): SourceNode {
    if (depth > this.recursionLimit) {
      return this.deep('dictionary', start, depth);
    }
    const entries: Array<SourceEntry> = [];
    this.entries((key, token) => {
      entries.push({ key: key.bytes, keyStart: key.start, keyEnd: key.end, node: this.node(token, depth) });
    });
    const value = parsedDictionaryEntries(entries.map(({ key, node }) => [key, node.value] as const));
    return { value: { kind: 'dictionary', entries: value }, start, end: this.lexer.position, entries };
  }

  private entries(read: (key: Extract<Token, { kind: 'name' }>, token: Token) => void): void {
    const { lexer } = this;
    const seen = new Set<string>();
    for (let key = lexer.next(); key.kind !== 'dictionaryClose'; key = lexer.next()) {
      if (key.kind === 'eof') {
        fail(lexer, 'unexpected end of data', key);
      }
      if (key.kind !== 'name') {
        return fail(lexer, 'a dictionary key must be a name', key);
      }
      if (this.limit?.reason === 'max-object-values') {
        this.countValue();
      } else {
        lexer.values++;
      }
      const token = lexer.next();
      if (token.kind === 'dictionaryClose') {
        fail(lexer, 'a dictionary key has no value', token);
      }
      noteKey(lexer, { seen, longNames: this.longNames }, key);
      read(key, token);
    }
  }

  // ISO 32000-1:2008, 7.3.6: "An array shall be written as a sequence of objects enclosed in SQUARE BRACKETS (using LEFT SQUARE BRACKET (5Bh) and RIGHT SQUARE BRACKET (5Dh))."
  private array(start: number, depth: number): PdfDirectObject {
    if (depth > this.recursionLimit) {
      return this.deep('array', start, depth).value;
    }
    const items: Array<PdfDirectObject> = [];
    for (let token = this.lexer.next(); token.kind !== 'arrayClose'; token = this.lexer.next()) {
      items.push(this.value(token, depth));
    }
    return { kind: 'array', items };
  }

  // ISO 32000-1:2008, 7.3.7: "The first element of each entry is the key and the second element is the value. The key shall be a name".
  // "Multiple entries in the same dictionary shall not have the same key." When they do, the last one is used and a warning names it.
  private dictionary(start: number, depth: number): PdfDirectObject {
    if (depth > this.recursionLimit) {
      return this.deep('dictionary', start, depth).value;
    }
    const entries: Array<[Uint8Array, PdfDirectObject]> = [];
    this.entries((key, token) => {
      entries.push([key.bytes, this.value(token, depth)]);
    });
    return { kind: 'dictionary', entries: parsedDictionaryEntries(entries) };
  }

  // ISO 32000-1:2008, 7.3.6 and 7.3.7, as array() and dictionary(). Parses a container deeper than the recursion limit and everything inside it without recursing, with the reads, counts, depth checks, warnings and errors of the recursive methods in the same order: `node`, `value` and `entries` above are the reference for each step.
  private deep(kind: 'array' | 'dictionary', start: number, depth: number): SourceNode {
    checkDepth(depth, this.maxNesting);
    const { lexer } = this;
    const parents: Array<OpenContainer> = [];
    let open = openContainer(kind, start, undefined);
    for (;;) {
      let token = lexer.next();
      if (token.kind === (open.kind === 'array' ? 'arrayClose' : 'dictionaryClose')) {
        const node = closedNode(open, lexer.position);
        const parent = parents.pop();
        if (parent === undefined) {
          return node;
        }
        addChild(parent, open.key, node);
        open = parent;
        continue;
      }
      let key: NameToken | undefined;
      if (open.kind === 'dictionary') {
        if (token.kind === 'eof') {
          fail(lexer, 'unexpected end of data', token);
        }
        if (token.kind !== 'name') {
          return fail(lexer, 'a dictionary key must be a name', token);
        }
        key = token;
        if (this.limit?.reason === 'max-object-values') {
          this.countValue();
        } else {
          lexer.values++;
        }
        token = lexer.next();
        if (token.kind === 'dictionaryClose') {
          fail(lexer, 'a dictionary key has no value', token);
        }
        noteKey(lexer, { seen: open.seen, longNames: this.longNames }, key);
      }
      const childDepth = depth + parents.length + 1;
      if (token.kind === 'arrayOpen' || token.kind === 'dictionaryOpen') {
        this.countValue();
        checkDepth(childDepth, this.maxNesting);
        parents.push(open);
        open = openContainer(token.kind === 'arrayOpen' ? 'array' : 'dictionary', token.start, key);
        continue;
      }
      addChild(open, key, { value: this.value(token, depth + parents.length), start: token.start, end: lexer.position });
    }
  }
}

/** Charges a lexer's work to `meter`: VALUE_WEIGHT per value and key parsed from it plus every byte it scanned, and gives back what its strings took from a bounded load. Call it once per lexer, after its last token, also when parsing failed. */
export const chargeLexer = (meter: WorkBudget, lexer: Lexer): void => {
  lexer.releaseHeld();
  meter.charge(VALUE_WEIGHT * lexer.values + lexer.scanned);
};

/** Parses one direct object at the lexer's position; the lexer shares one array among equal names up to the bound of its table, and repeated keys are found by their decoded bytes, shared or not. Containers deeper than `recursionDepth` are parsed without recursion, with the same result; tests lower it to reach that path with small inputs. */
export const parseObject = (lexer: Lexer, maxNesting: number, values?: ValueLimit, recursionDepth: number = RECURSION_DEPTH): PdfDirectObject =>
  new DirectObjectParser(lexer, maxNesting, values, recursionDepth).value(lexer.next(), 0);

/** Parses one direct object like parseObject and records the byte span of every value, for copying unchanged parts verbatim. */
export const parseAnnotated = (lexer: Lexer, maxNesting: number, values?: ValueLimit, recursionDepth: number = RECURSION_DEPTH): SourceNode =>
  new DirectObjectParser(lexer, maxNesting, values, recursionDepth).node(lexer.next(), 0);
