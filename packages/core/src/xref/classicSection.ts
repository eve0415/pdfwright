import type { ByteSource } from '../parse/byteSource.ts';
import type { LexContext, Token } from '../parse/lexer.ts';
import type { FileParseLimits } from '../parse/parseObject.ts';
import type { EntryType } from './objectIndex.ts';
import type { XrefSection } from './xrefSection.ts';

import { ParseError } from '../error/parseError.ts';
import { currentMeter } from '../operation/operation.ts';
import { Lexer } from '../parse/lexer.ts';
import { chargeLexer, fileValueLimit, parseObject } from '../parse/parseObject.ts';

import { FREE, IN_FILE, XrefEntries } from './objectIndex.ts';
import { MAX_GENERATION, MAX_OBJECT_NUMBER } from './xrefSection.ts';

export interface ClassicSection extends XrefSection {
  readonly kind: 'classic';
  /** The distinct entry lengths found, end-of-line included; ISO 32000-1:2008, 7.5.4 requires 20. */
  readonly entryLengths: ReadonlyArray<number>;
}

const isKeyword = (token: Token, keyword: string): boolean => token.kind === 'keyword' && token.keyword === keyword;

const entryType = (lexer: Lexer, token: Token): EntryType | undefined => {
  if (token.kind !== 'keyword' || token.keyword !== 'other' || token.end - token.start !== 1) {
    return undefined;
  }
  const letter = lexer.byte(token.start);
  if (letter === 0x6e) {
    return IN_FILE;
  }
  return letter === 0x66 ? FREE : undefined;
};

const CR = 0x0d;
const LF = 0x0a;

// The end of the line that holds an entry, after the first CR LF, CR or LF following its type, and at most `limit`, where the next token starts.
const lineEnd = (lexer: Lexer, from: number, limit: number): number => {
  let position = from;
  while (position < limit) {
    const byte = lexer.byte(position);
    position++;
    if (byte === LF) {
      return position;
    }
    if (byte === CR) {
      return lexer.byte(position) === LF ? position + 1 : position;
    }
  }
  return limit;
};

// ISO 32000-1:2008, 7.5.4: "Each cross-reference section shall begin with a line containing the keyword xref. Following this line shall be one or more cross-reference subsections".
// Entries are read as tokens rather than fixed 20-byte slices, so entries with other line ends parse too; their lengths are reported. Each entry is packed into the section's columns as it is read.
const parseSection = (lexer: Lexer, context: FileParseLimits): ClassicSection => {
  lexer.skipWhitespace();
  const offset = lexer.base + lexer.position;
  if (!isKeyword(lexer.next(), 'xref')) {
    throw new ParseError('expected the keyword xref', offset);
  }
  const entries = new XrefEntries(0);
  const lengths = new Set<number>();
  let previousStart: number | undefined;
  let previousEnd = 0;
  for (let token = lexer.next(); !isKeyword(token, 'trailer'); token = lexer.next()) {
    const count = lexer.next();
    if (token.kind !== 'integer' || count.kind !== 'integer' || token.value < 0 || count.value < 0 || token.value + count.value - 1 > MAX_OBJECT_NUMBER) {
      throw new ParseError('malformed cross-reference subsection header', lexer.base + token.start);
    }
    if (previousStart !== undefined) {
      lengths.add(lineEnd(lexer, previousEnd, token.start) - previousStart);
    }
    previousStart = undefined;
    for (let index = 0; index < count.value; index++) {
      const location = lexer.next();
      const generation = lexer.next();
      const typeToken = lexer.next();
      const type = entryType(lexer, typeToken);
      if (
        location.kind !== 'integer' ||
        generation.kind !== 'integer' ||
        type === undefined ||
        location.value < 0 ||
        generation.value < 0 ||
        generation.value > MAX_GENERATION
      ) {
        throw new ParseError('malformed cross-reference entry', lexer.base + location.start);
      }
      if (previousStart !== undefined) {
        lengths.add(location.start - previousStart);
      }
      previousStart = location.start;
      previousEnd = typeToken.end;
      entries.add(token.value + index, type, location.value, generation.value);
    }
    lexer.skipWhitespace();
  }
  if (previousStart !== undefined) {
    // The last entry of a subsection ends at its end-of-line, so blank lines before the next subsection or the keyword trailer are not part of it; the lexer is just past that keyword.
    lengths.add(lineEnd(lexer, previousEnd, lexer.position - 'trailer'.length) - previousStart);
  }
  const trailerToken = lexer.peek();
  const trailer = parseObject(lexer, context.maxNesting, fileValueLimit(context));
  if (trailer.kind !== 'dictionary') {
    throw new ParseError('the trailer is not a dictionary', lexer.base + trailerToken.start);
  }
  return {
    kind: 'classic',
    offset,
    entries,
    trailer: trailer.entries,
    trailerStart: lexer.base + trailerToken.start,
    trailerEnd: lexer.base + lexer.position,
    entryLengths: [...lengths].toSorted((left, right) => left - right),
  };
};

/** Reads the classic cross-reference section whose keyword xref is at `offset`, after any white space. */
export const readClassicSection = (source: ByteSource, offset: number, context: LexContext & FileParseLimits): ClassicSection => {
  const meter = currentMeter();
  return source.parseAt(offset, context, meter, (window, local, lexContext, parseMeter) => {
    const lexer = new Lexer(window, local, lexContext);
    try {
      return parseSection(lexer, context);
    } finally {
      chargeLexer(parseMeter, lexer);
    }
  });
};
