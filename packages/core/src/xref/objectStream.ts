import type { HeldCount } from '../error/heldCount.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { DecodeContext } from '../filter/decodeStream.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { LexContext } from '../parse/lexer.ts';
import type { FileParseLimits } from '../parse/parseObject.ts';

import { isWhitespace } from '../bytes/characterClass.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { decodeStream } from '../filter/decodeStream.ts';
import { nameEquals } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { Lexer } from '../parse/lexer.ts';
import { chargeLexer, fileValueLimit, parseObject } from '../parse/parseObject.ts';

export interface ObjectStreamMember {
  readonly objectNumber: number;
  /** Span of the member's value in the decoded stream. */
  readonly start: number;
  readonly end: number;
}

export interface DecodedObjectStream {
  readonly objectNumber: number;
  readonly data: Uint8Array;
  /** Members in the order of the stream's header, which is the order of the indices cross-reference entries use. */
  readonly members: ReadonlyArray<ObjectStreamMember>;
  /** Where the header of object numbers and offsets ends in `data`: the First entry. */
  readonly first: number;
  /** The stream this one extends, from its Extends entry. */
  readonly extends?: number;
}

export interface ObjectStreamContext extends LexContext, FileParseLimits {
  readonly maxDecodedBytes: number;
  readonly maxObjectStreamMembers: number;
  /** Follows an indirect Filter or DecodeParms of the object stream. */
  readonly deref?: (value: PdfDirectObject | undefined) => PdfObject | undefined;
  readonly joinIdentity?: DecodeContext['joinIdentity'];
  /** Takes the decoded data as `DecodeContext.held` takes it, and OBJECT_STREAM_MEMBER_BYTES for each member before the member table is made, until the caller gives it all back, also when the decode fails. */
  readonly held?: HeldCount | undefined;
}

/** Heap bytes per member of a decoded object stream, for its member table; 56 were measured. */
export const OBJECT_STREAM_MEMBER_BYTES = 64;

const TYPE = pdfName('Type').bytes;
const N = pdfName('N').bytes;
const FIRST = pdfName('First').bytes;
const EXTENDS = pdfName('Extends').bytes;
const OBJ_STM = 'ObjStm';

const nonNegative = (value: PdfDirectObject | undefined): number | undefined => (value?.kind === 'integer' && value.value >= 0 ? value.value : undefined);

const readHeader = (data: Uint8Array, count: number, context: LexContext, meter: WorkBudget): Array<number> => {
  const lexer = new Lexer({ bytes: data, base: 0, final: true }, 0, context);
  const pairs: Array<number> = [];
  try {
    for (let index = 0; index < count * 2; index++) {
      const token = lexer.next();
      if (token.kind !== 'integer' || token.value < 0) {
        throw new ParseError(`the object stream header has fewer than ${String(count)} pairs of integers`, token.start);
      }
      pairs.push(token.value);
    }
  } finally {
    chargeLexer(meter, lexer);
  }
  return pairs;
};

/** The ends of member spans by start offset, and the bytes walked back over to find them. */
export interface SpanEnds {
  readonly ends: ReadonlyMap<number, number>;
  readonly walked: number;
}

/**
 * The end of the span at each distinct start in `sorted`, which lists member offsets in increasing order: the next greater start, or the end of the data, with the white space before it trimmed.
 * One backward pass walks back from each distinct start's successor once, however many members share the start, so the walks cover disjoint gaps and `walked`, the bytes stepped over, is at most the length of `data`.
 * The walk is therefore not charged: decoding `data` already charged its length.
 */
export const spanEnds = (data: Uint8Array, sorted: ReadonlyArray<number>): SpanEnds => {
  const ends = new Map<number, number>();
  let next = data.length;
  let walked = 0;
  for (let index = sorted.length - 1; index >= 0; index--) {
    const start = sorted[index] ?? 0;
    if (ends.has(start)) {
      continue;
    }
    let end = next;
    while (end > start && isWhitespace(data[end - 1] ?? 0)) {
      end--;
    }
    walked += next - end;
    ends.set(start, end);
    next = start;
  }
  return { ends, walked };
};

/** Decodes an object stream and locates its members (ISO 32000-1:2008, 7.5.7, Table 16), charging the decode and the header's parse to `meter`. */
export const decodeObjectStream = (objectNumber: number, stream: PdfObject, context: ObjectStreamContext, meter: WorkBudget): DecodedObjectStream => {
  if (stream.kind !== 'stream') {
    throw new ParseError(`object ${String(objectNumber)} is not an object stream`, 0);
  }
  const { dictionary } = stream;
  const type = dictionary.get(TYPE);
  if (!nameEquals(type, OBJ_STM)) {
    throw new ParseError(`object ${String(objectNumber)} is not an object stream`, 0);
  }
  const count = nonNegative(dictionary.get(N));
  const first = nonNegative(dictionary.get(FIRST));
  if (count === undefined || first === undefined) {
    throw new ParseError(`object stream ${String(objectNumber)} has no valid N or First`, 0);
  }
  // House limit, not a PDF rule: a member count above maxObjectStreamMembers is refused rather than read.
  if (count > context.maxObjectStreamMembers) {
    throw new ResourceLimitError(
      'max-object-stream-members',
      `object stream ${String(objectNumber)} declares ${String(count)} members, more than maxObjectStreamMembers (${String(context.maxObjectStreamMembers)})`,
    );
  }
  const { maxDecodedBytes, warn, deref, joinIdentity, held } = context;
  const decode: DecodeContext = { maxDecodedBytes, meter, warn, joinIdentity, held };
  const data = decodeStream(stream, deref === undefined ? decode : { ...decode, deref });
  if (first > data.length) {
    throw new ParseError(`object stream ${String(objectNumber)} has First beyond its data`, 0);
  }
  // A pair of integers takes at least four bytes but the last, which takes three, so a header that declares more members than it holds takes only what reading it can make.
  held?.reserve(OBJECT_STREAM_MEMBER_BYTES * Math.min(count, Math.floor((first + 1) / 4)));
  const pairs = readHeader(data.subarray(0, first), count, context, meter);
  // "A conforming reader shall rely on the First entry in the stream dictionary to locate the first object." and "The offsets shall be in increasing order."
  const starts: Array<number> = [];
  for (let index = 1; index < pairs.length; index += 2) {
    starts.push(first + (pairs[index] ?? 0));
  }
  const sorted = starts.toSorted((left, right) => left - right);
  if (sorted.some((start, index) => start !== starts[index])) {
    context.warn({ code: 'objstm-offsets-unsorted', detail: `object stream ${String(objectNumber)} lists member offsets out of order`, objectNumber });
  }
  if ((sorted.at(-1) ?? 0) > data.length) {
    throw new ParseError(`object stream ${String(objectNumber)} places a member beyond its data`, 0);
  }
  const { ends } = spanEnds(data, sorted);
  const members = starts.map((start, index) => ({ objectNumber: pairs[index * 2] ?? 0, start, end: ends.get(start) ?? start }));
  const extended = dictionary.get(EXTENDS);
  const decoded = { objectNumber, data, members, first };
  return extended?.kind === 'reference' ? { ...decoded, extends: extended.objectNumber } : decoded;
};

/** Parses member `index`, which the cross-reference entry for `objectNumber` names, charging the parse to `meter` also when it fails. */
export const parseMember = (
  stream: DecodedObjectStream,
  request: { objectNumber: number; index: number },
  context: ObjectStreamContext,
  meter: WorkBudget,
): PdfDirectObject => {
  const member = stream.members[request.index];
  // No guess is safe when the index names a different object.
  if (member?.objectNumber !== request.objectNumber) {
    throw new ParseError(
      `object stream ${String(stream.objectNumber)} does not hold object ${String(request.objectNumber)} at index ${String(request.index)}`,
      0,
    );
  }
  const lexer = new Lexer({ bytes: stream.data.subarray(0, member.end), base: 0, final: true }, member.start, {
    ...context,
    warn: warning => {
      context.warn({ ...warning, objectNumber: request.objectNumber });
    },
  });
  try {
    const value = parseObject(lexer, context.maxNesting, fileValueLimit(context));
    if (lexer.peek().kind !== 'eof') {
      throw new ParseError(`object ${String(request.objectNumber)} in object stream ${String(stream.objectNumber)} has bytes after its value`, lexer.position);
    }
    return value;
  } finally {
    chargeLexer(meter, lexer);
  }
};
