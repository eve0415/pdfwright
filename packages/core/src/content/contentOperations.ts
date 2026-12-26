import type { HeldCount } from '../error/heldCount.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ByteView } from '../object/spanView.ts';
import type { MemoryStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { Keyword, LexContext, Token } from '../parse/lexer.ts';
import type { ValueLimit } from '../parse/parseObject.ts';
import type { SpaceComponents } from './inlineImageData.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { forEachStoredEntry } from '../object/pdfDictionaryEntries.ts';
import { byteRange, byteView, checkCurrentBytes } from '../object/spanView.ts';
import { heldContiguousBytes, retainStreamBytes, streamBytesFromSpans, streamSpans } from '../object/streamBytes.ts';
import { DEFAULT_MAX_TOKEN_BYTES, lexerForView } from '../parse/lexer.ts';
import { chargeLexer, parseObject } from '../parse/parseObject.ts';
import { WindowEndError } from '../parse/windowEndError.ts';

import { InlineImageEnds, inlineImageExtent } from './inlineImageData.ts';

// An operator cannot consume an unbounded stack, even when the stream has few or no operators.
export const MAX_CONTENT_OPERANDS = 16_384;
export const CONTENT_VALUE_LIMIT: ValueLimit = { max: MAX_CONTENT_OPERANDS, reason: 'object-values' };

/** The default for `maxOperations` of the content interpreter and of `readContentOperations`. */
export const MAX_OPERATIONS = 10_000_000;

// A caller's shouldStop is asked after this many executed operations.
export const STOP_POLL_OPERATIONS = 256;

// Content execution uses JavaScript call frames for nested forms, patterns, glyphs and masks, so the content streams drawn inside one another are limited.
export const MAX_CONTENT_DEPTH = 64;

// Saved graphics states and marked-content snapshots otherwise grow without an operator or byte limit.
export const MAX_STATE_DEPTH = 64;

/** The path construction operators (ISO 32000-1:2008, 8.5.2, Table 59). */
export const PATH_CONSTRUCTION: ReadonlySet<string> = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);

const DEFAULT_MAX_NESTING = 256;

/**
 * An operand of a content operation (ISO 32000-1:2008, 7.8.2): a value parsed as file syntax is (7.3), or a closing delimiter with nothing open.
 *
 * - `integer`, `real`, `boolean` and `null` as written; a number out of range is an `invalid` value instead.
 * - `name` with its decoded bytes, `#xx` escapes applied (7.3.5), without the slash.
 * - `string` with its decoded bytes, and whether it was written as a literal or a hexadecimal string (7.3.4).
 * - `array` and `dictionary` with the values they hold; a dictionary keeps the last value of a repeated key.
 * - `reference` for two integers followed by `R`, which content may not hold (7.8.2) but which is read as file syntax reads it.
 * - `invalid` for a token kept as its bytes with the reason it could not be read: a malformed number, a number out of range, or a keyword other than `true`, `false` and `null` inside an array or dictionary.
 * - `stray-delimiter` for a closing delimiter with nothing open, or a brace, kept with its bytes so that the operator it precedes can be seen to have bad operands.
 */
export type ContentOperand = PdfDirectObject | { readonly kind: 'stray-delimiter'; readonly bytes: Uint8Array };

/** An inline image (ISO 32000-1:2008, 8.9.7): the parameters between BI and ID, and the data between ID and EI. */
export interface InlineImage<Data extends MemoryStreamBytes = Uint8Array> {
  /** The key and value operands between BI and ID, in order and unchecked, keys abbreviated or not (Tables 93 and 94). */
  readonly parameters: ReadonlyArray<ContentOperand>;
  /**
   * The stored bytes between ID and EI. The public reader returns a view for a range held by one span and an owned array for a range crossing spans.
   * It starts after the one white-space character that follows ID, or at the byte after ID when none does.
   * Unfiltered data whose W, H, BPC and CS (a device colour space or Indexed by name, or an array whose family gives its number of components), or W, H and IM, give its length, each row padded to a whole byte (8.9.3), ends there when EI follows, with or without white space between them, so that EI bytes among the samples do not end it; for a CS that names a resource, whose number of components the parameters do not give, that is its length for 1, 2, 3 or 4.
   * Data whose first filter is DCTDecode ends before the white-space character that precedes the EI after the JPEG's end marker, or at the marker when none does, when its markers lead there and EI follows it, so that EI bytes in a COM segment or the scan data do not end it.
   * Data whose first filter is FlateDecode, LZWDecode, RunLengthDecode or ASCII85Decode ends likewise after that filter's own end-of-data marker (7.4.3 to 7.4.5) when EI follows it, so that EI bytes in the encoded data do not end it.
   * Other data, and data those rules do not end, ends by the first EI, followed by white space, a delimiter (7.2.2, Table 2) or the end of the stream, that follows white space, before that white-space character, or that follows the end-of-data marker of data whose first filter is ASCIIHexDecode or ASCII85Decode, or, for data whose first filter is not ASCII85Decode, whose next 16 bytes read as content, white space and printable ASCII up to a string or name after an operator.
   * Where the stream holds no such EI, it ends at the first other EI so followed, except data whose first filter is ASCII85Decode, or runs to the end of the stream.
   */
  readonly data: Data;
}

/** One content operation (ISO 32000-1:2008, 7.8.2): an operator with the operands before it. */
export interface ContentOperation<Data extends MemoryStreamBytes = Uint8Array> {
  /** The operator's bytes as Latin-1 text: any keyword but `true`, `false` and `null`, whether ISO 32000-1:2008, Annex A defines it or not. */
  readonly operator: string;
  /** The operands since the operator before, in order; for BI, those before BI. */
  readonly operands: ReadonlyArray<ContentOperand>;
  /** For BI, the inline image that ID and EI delimit; the ID and EI operators are consumed with it. Absent when no ID follows the parameters, which then become operands of the operator after them. */
  readonly inlineImage?: InlineImage<Data>;
  /** The index of the stream the operator is in, among the streams given. */
  readonly stream: number;
  /** The operator's byte offset within its stream. */
  readonly offset: number;
}

export interface SpannedContentOperation<Data extends MemoryStreamBytes = Uint8Array> extends ContentOperation<Data> {
  /** First operand byte, or the operator byte when it has no operands or its first operand is in an earlier stream; an offset in `stream`. */
  readonly start: number;
  /** The index of the stream `end` is in: `stream`, or for an inline image the stream holding EI, which can be a later one. */
  readonly endStream: number;
  /** First byte after the operator, including EI for an inline image; an offset in `endStream`. */
  readonly end: number;
  /** Set for an inline image whose data no EI ends, so that it runs to the end of its stream. */
  readonly unendedImage?: true;
  readonly imagePosition?: { readonly source: ByteView; readonly start: number };
}

/** Whether equal name operands read from one stream share one array, `bounded` for at most MAX_SHARED_NAMES names of at most 127 bytes, or each has its own so that no operation shares an array with another. */
export type NameSharing = 'per-stream' | 'bounded' | 'none';

/** Whether each operation is a new object with its own operand array, or one object and array that the reader refills, valid only until it advances. */
type OperationStorage = 'fresh' | 'reused';

type EndStream = (stream: number, carriedName: Uint8Array | undefined) => void;

// The most distinct names one content stream read with `bounded` sharing shares arrays for, each of at most 127 bytes, so that what a stream being read holds for them is bounded however many distinct names it spells, nested streams included; the names past them are arrays of their own, dropped with their operations.
const MAX_SHARED_NAMES = 128;

const quiet = (names: NameSharing, irregularToken: LexContext['irregularToken']): LexContext => ({
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  keywordSpelling: true,
  warn: (): void => {
    // Malformed operands are kept as values; the reader of the operations decides what they mean.
  },
  names: names === 'none' ? undefined : new Map(),
  maxNames: names === 'bounded' ? MAX_SHARED_NAMES : undefined,
  irregularToken,
});

const isOperator = (token: Token): token is Extract<Token, { kind: 'keyword' }> & { keyword: Exclude<Keyword, 'true' | 'false' | 'null'> } =>
  token.kind === 'keyword' && token.keyword !== 'true' && token.keyword !== 'false' && token.keyword !== 'null';

const isStray = (token: Token): boolean =>
  token.kind === 'arrayClose' || token.kind === 'dictionaryClose' || (token.kind === 'invalid' && token.reason === 'stray-delimiter');

/** The bytes the operand stack's slot of an operand, or an array operand's slot of a value, holds: a reference in a growing array's backing store with its slack. */
export const OPERAND_SLOT_BYTES = 16;

/** The bytes a null, boolean, integer or real operand value holds: an object of up to two fields, and the number a real keeps apart. */
export const OPERAND_SCALAR_BYTES = 80;

/** The bytes a reference operand value holds: an object of three fields. */
export const OPERAND_REFERENCE_BYTES = 96;

/** The bytes a name, string, invalid or stray-delimiter operand value holds beside one byte for each of its bytes: an object of up to three fields and the Uint8Array, ArrayBuffer and backing store of its bytes. Equal names a stream shares one array for are counted at each use. */
export const OPERAND_BYTE_ARRAY_BYTES = 320;

/** The bytes an array operand value holds beside its values' slots and values: an object, its items array, and the first backing store of a growing array. */
export const OPERAND_ARRAY_BYTES = 256;

/** The bytes a dictionary operand value holds beside its entries: an object, its entries object and its Map. */
export const OPERAND_DICTIONARY_BYTES = 512;

/** The bytes a dictionary operand's entry holds beside its key, its key's string and its value: the entry object and its slots in a growing Map. Its key is counted as a name value is, and the string the Map keys it by at one byte for each of its bytes. */
export const OPERAND_ENTRY_BYTES = 192;

/**
 * The bytes the content interpreter counts for one operand on its operand stack (ISO 32000-1:2008, 7.8.2), its slot included, from the time it is read until its operator has run: OPERAND_SLOT_BYTES, and for the value and each value it holds, OPERAND_SCALAR_BYTES, OPERAND_REFERENCE_BYTES, OPERAND_BYTE_ARRAY_BYTES and one byte a byte, OPERAND_ARRAY_BYTES and OPERAND_SLOT_BYTES a value, or OPERAND_DICTIONARY_BYTES and, for each entry the dictionary stores, null values included, OPERAND_ENTRY_BYTES, its key at OPERAND_BYTE_ARRAY_BYTES and two bytes a byte.
 * Each figure is at least what the value holds in V8; the figure depends on the operand alone, so identical content is counted identically. The walk keeps a stack of its own, so an operand nested as deep as `maxNesting` allows needs no call stack.
 */
export const operandHeldBytes = (operand: ContentOperand): number => {
  let bytes = OPERAND_SLOT_BYTES;
  const pending: Array<ContentOperand> = [operand];
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    switch (value.kind) {
      case 'null':
      case 'boolean':
      case 'integer':
      case 'real':
        bytes += OPERAND_SCALAR_BYTES;
        break;
      case 'reference':
        bytes += OPERAND_REFERENCE_BYTES;
        break;
      case 'name':
      case 'string':
      case 'invalid':
      case 'stray-delimiter':
        bytes += OPERAND_BYTE_ARRAY_BYTES + value.bytes.length;
        break;
      case 'array':
        bytes += OPERAND_ARRAY_BYTES + value.items.length * OPERAND_SLOT_BYTES;
        pending.push(...value.items);
        break;
      case 'dictionary':
        bytes += OPERAND_DICTIONARY_BYTES;
        forEachStoredEntry(value.entries, (key, entry) => {
          bytes += OPERAND_ENTRY_BYTES + OPERAND_BYTE_ARRAY_BYTES + 2 * key.length;
          pending.push(entry);
        });
        break;
    }
  }
  return bytes;
};

/** The operands as values, a stray delimiter read as null, so that key and value pairs keep their places. */
export const directValues = (operands: ReadonlyArray<ContentOperand>): Array<PdfDirectObject> =>
  operands.map(operand => (operand.kind === 'stray-delimiter' ? { kind: 'null' } : operand));

interface PendingImage {
  readonly operands: ReadonlyArray<ContentOperand>;
  readonly stream: number;
  readonly offset: number;
  readonly start: number;
}

/** An array or dictionary operand that a stream ends inside: its bytes in each stream so far, and the arrays and dictionaries still open. */
interface OpenOperand {
  readonly pieces: Array<StreamBytes>;
  readonly stream: number;
  readonly offset: number;
  depth: number;
}

/** Where the arrays and dictionaries open before a stream close in it, or how many are still open at its end. */
interface Closing {
  readonly end?: number;
  readonly depth: number;
}

type OperationBuffer<Data extends MemoryStreamBytes> = { -readonly [Key in keyof SpannedContentOperation<Data>]: SpannedContentOperation<Data>[Key] };

/** Lexes bytes from start, counting arrays and dictionaries opened and closed from depth, and returns the end of the token that closes the last one, or the depth still open at the end. */
const closingEnd = (bytes: ByteView, start: number, depth: number, context: LexContext): Closing => {
  const lexer = lexerForView(bytes, 0, start, true, context);
  let open = depth;
  for (let token = lexer.next(); token.kind !== 'eof'; token = lexer.next()) {
    if (token.kind === 'arrayOpen' || token.kind === 'dictionaryOpen') {
      open++;
    } else if ((token.kind === 'arrayClose' || token.kind === 'dictionaryClose') && --open === 0) {
      return { end: token.end, depth: 0 };
    }
  }
  return { depth: open };
};

const LINE_FEED = Uint8Array.of(0x0a);

// The pieces of an operand, with one white-space byte between original streams.
const operandView = (pieces: ReadonlyArray<StreamBytes>): ByteView => {
  const spans: Array<Uint8Array> = [];
  let length = 0;
  for (const [index, piece] of pieces.entries()) {
    if (index > 0) {
      spans.push(LINE_FEED);
      length++;
    }
    for (const span of streamSpans(piece)) {
      if (span.length > 0) {
        spans.push(span);
        length += span.length;
      }
    }
  }
  return byteView(streamBytesFromSpans(spans, length));
};

/** Reads operations from successive streams with one operand stack, as the streams of a page's Contents array are read. */
class OperationReader<Data extends MemoryStreamBytes> {
  private readonly maxNesting: number;
  private readonly meter: WorkBudget | undefined;
  private readonly buffer: OperationBuffer<Data> | undefined;
  private readonly outputImage: (data: MemoryStreamBytes) => Data;
  private readonly names: NameSharing;
  private readonly irregularToken: LexContext['irregularToken'];
  private operands: Array<ContentOperand> = [];
  private firstStream = -1;
  private firstOffset = 0;
  private appendedInStream = false;
  private image: PendingImage | undefined = undefined;
  private open: OpenOperand | undefined = undefined;
  private readonly held: HeldCount | undefined;
  private readonly components: SpaceComponents | undefined;
  // The bytes taken through `held` for the operands on the stack, for those a BI waiting for its ID keeps, and for those of the operation yielded other than the stack itself, each given back when they are dropped.
  private heldOperands = 0;
  private heldImage = 0;
  private heldYielded = 0;

  constructor(
    maxNesting: number,
    meter: WorkBudget | undefined,
    names: NameSharing,
    storage: OperationStorage,
    outputImage: (data: MemoryStreamBytes) => Data,
    irregularToken: LexContext['irregularToken'],
    held?: HeldCount,
    components?: SpaceComponents,
  ) {
    this.outputImage = outputImage;
    this.maxNesting = maxNesting;
    this.meter = meter;
    this.buffer = storage === 'reused' ? { operator: '', operands: this.operands, stream: 0, offset: 0, start: 0, endStream: 0, end: 0 } : undefined;
    this.names = names;
    this.irregularToken = irregularToken;
    this.held = held;
    this.components = components;
  }

  /** Gives back every byte taken through `held` and not yet given back, when the reader is dropped. */
  releaseHeld(): void {
    this.held?.release(this.heldOperands + this.heldImage + this.heldYielded);
    this.heldOperands = 0;
    this.heldImage = 0;
    this.heldYielded = 0;
  }

  // The bytes taken for the operands on the stack, which the caller now accounts for.
  private takeHeld(): number {
    const bytes = this.heldOperands;
    this.heldOperands = 0;
    return bytes;
  }

  private releaseYielded(): void {
    this.held?.release(this.heldYielded);
    this.heldYielded = 0;
  }

  // Only the last operand can be the name that a following CS or cs takes.
  carriedName(): Uint8Array | undefined {
    const operand = this.operands.at(-1);
    return this.appendedInStream && operand?.kind === 'name' ? operand.bytes : undefined;
  }

  private take(): Array<ContentOperand> {
    const { operands } = this;
    this.operands = [];
    this.firstStream = -1;
    return operands;
  }

  private append(operand: ContentOperand, stream: number, offset: number): void {
    if (this.operands.length >= MAX_CONTENT_OPERANDS) {
      throw new ResourceLimitError('content-operands', `content has more than ${String(MAX_CONTENT_OPERANDS)} pending operands`);
    }
    if (this.firstStream === -1) {
      this.firstStream = stream;
      this.firstOffset = offset;
    }
    this.appendedInStream = true;
    if (this.held !== undefined) {
      const bytes = operandHeldBytes(operand);
      this.held.reserve(bytes);
      this.heldOperands += bytes;
    }
    this.operands.push(operand);
  }

  // Parsed once from all its pieces; still open after the last stream, it throws ParseError as it would in one stream.
  private parseOpen(open: OpenOperand, context: LexContext): ContentOperand {
    const lexer = lexerForView(operandView(open.pieces), open.offset, 0, true, context);
    return parseObject(lexer, this.maxNesting, CONTENT_VALUE_LIMIT);
  }

  // Continues an operand left open by the streams before, and returns where the operations after it start, or undefined when this stream ends inside it too.
  private resume(open: OpenOperand, data: StreamBytes, bytes: ByteView, last: boolean, context: LexContext): number | undefined {
    let closed: Closing;
    try {
      closed = closingEnd(bytes, 0, open.depth, context);
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }
      // Parsed up to the token that cannot be read, the operand throws ResourceLimitError for a nesting or value limit passed before it, as the same bytes in one stream would.
      open.pieces.push(data);
      this.parseOpen(open, context);
      throw error;
    }
    if (closed.end === undefined && !last) {
      open.pieces.push(data);
      open.depth = closed.depth;
      return undefined;
    }
    this.open = undefined;
    const end = closed.end ?? bytes.length;
    open.pieces.push(byteRange(bytes, 0, end));
    this.append(this.parseOpen(open, context), open.stream, open.offset);
    return end;
  }

  *read(data: StreamBytes, stream: number, last: boolean): Generator<SpannedContentOperation<Data>, ReadonlyArray<ContentOperand>> {
    const bytes = byteView(data);
    const { buffer } = this;
    const context = quiet(this.names, this.irregularToken);
    this.appendedInStream = false;
    let start = 0;
    if (this.open !== undefined) {
      const resumed = this.resume(this.open, data, bytes, last, context);
      if (resumed === undefined) {
        return [];
      }
      start = resumed;
    }
    const lexer = lexerForView(bytes, 0, start, true, context);
    // A stream other than the last may end inside an array or dictionary operand, which this lexer reports by throwing WindowEndError.
    const unfinished = last ? undefined : lexerForView(bytes, 0, 0, false, context);
    const imageEnds = new InlineImageEnds(bytes, this.held);
    try {
      for (let token = lexer.peek(); token.kind !== 'eof'; token = lexer.peek()) {
        if (isStray(token)) {
          lexer.next();
          this.append({ kind: 'stray-delimiter', bytes: bytes.slice(token.start, token.end) }, stream, token.start);
          continue;
        }
        if (!isOperator(token)) {
          if (this.operands.length >= MAX_CONTENT_OPERANDS) {
            throw new ResourceLimitError('content-operands', `content has more than ${String(MAX_CONTENT_OPERANDS)} pending operands`);
          }
          if (unfinished !== undefined && (token.kind === 'arrayOpen' || token.kind === 'dictionaryOpen')) {
            unfinished.seek(token.start);
            let operand: ContentOperand;
            try {
              operand = parseObject(unfinished, this.maxNesting, CONTENT_VALUE_LIMIT);
            } catch (error: unknown) {
              if (!(error instanceof WindowEndError)) {
                throw error;
              }
              // Lexing the piece alone throws ParseError for a token that the end of the stream cuts, such as a string.
              const { depth } = closingEnd(bytes, token.start, 0, context);
              this.open = { pieces: [byteRange(bytes, token.start, bytes.length)], stream, offset: token.start, depth };
              return [];
            }
            lexer.seek(unfinished.position);
            this.append(operand, stream, token.start);
            continue;
          }
          this.append(parseObject(lexer, this.maxNesting, CONTENT_VALUE_LIMIT), stream, token.start);
          continue;
        }
        lexer.next();
        const operator = token.spelling ?? token.keyword;
        const { image } = this;
        if (image !== undefined) {
          this.image = undefined;
          // ISO 32000-1:2008, 8.9.7: "BI and ID shall bracket a series of key-value pairs specifying the characteristics of the image, such as its dimensions and colour space; the image data shall follow between the ID and EI operators".
          if (operator === 'ID') {
            const parameters = this.take();
            this.heldYielded = this.takeHeld() + this.heldImage;
            this.heldImage = 0;
            const extent = inlineImageExtent(lexer, directValues(parameters), imageEnds, this.components);
            const data = this.outputImage(byteRange(bytes, extent.start, extent.end));
            const imageOperation: OperationBuffer<Data> = {
              operator: 'BI',
              operands: image.operands,
              inlineImage: { parameters, data },
              stream: image.stream,
              offset: image.offset,
              start: image.start,
              endStream: stream,
              end: lexer.position,
            };
            // Data that an EI ends lies before it.
            if (extent.end === bytes.length) {
              imageOperation.unendedImage = true;
            }
            if (buffer !== undefined) {
              imageOperation.imagePosition = { source: bytes, start: extent.start };
            }
            yield imageOperation;
            this.releaseYielded();
            checkCurrentBytes(bytes);
            continue;
          }
          // Without ID the parameters stay on the operand stack for the operator that follows them.
          this.heldYielded = this.heldImage;
          this.heldImage = 0;
          yield {
            operator: 'BI',
            operands: image.operands,
            stream: image.stream,
            offset: image.offset,
            start: image.start,
            endStream: image.stream,
            end: image.offset + 2,
          };
          this.releaseYielded();
          checkCurrentBytes(bytes);
        }
        const start = this.firstStream === stream ? this.firstOffset : token.start;
        if (operator === 'BI') {
          this.image = { operands: this.take(), stream, offset: token.start, start };
          this.heldImage = this.takeHeld();
        } else if (buffer !== undefined) {
          buffer.operator = operator;
          buffer.operands = this.operands;
          buffer.stream = stream;
          buffer.offset = token.start;
          buffer.start = start;
          buffer.endStream = stream;
          buffer.end = token.end;
          yield buffer;
          this.held?.release(this.takeHeld());
          checkCurrentBytes(bytes);
          this.operands.length = 0;
          this.firstStream = -1;
        } else {
          this.heldYielded = this.takeHeld();
          yield { operator, operands: this.take(), stream, offset: token.start, start, endStream: stream, end: token.end };
          this.releaseYielded();
          checkCurrentBytes(bytes);
        }
      }
    } finally {
      imageEnds.release();
      if (this.meter !== undefined) {
        chargeLexer(this.meter, lexer);
        if (unfinished !== undefined) {
          chargeLexer(this.meter, unfinished);
        }
      }
    }
    return last ? yield* this.finish() : [];
  }

  // Ends content whose streams were each read as one that more may follow: an operand still open is parsed as resume parses it in the last stream, so it throws as it would there.
  *end(): Generator<SpannedContentOperation<Data>, ReadonlyArray<ContentOperand>> {
    const { open } = this;
    if (open !== undefined) {
      this.open = undefined;
      this.append(this.parseOpen(open, quiet(this.names, this.irregularToken)), open.stream, open.offset);
    }
    return yield* this.finish();
  }

  // A BI still waiting for its ID when the content ends is reported without an image; the operands left over are returned.
  private *finish(): Generator<SpannedContentOperation<Data>, ReadonlyArray<ContentOperand>> {
    const { image } = this;
    this.image = undefined;
    if (image !== undefined) {
      this.heldYielded = this.heldImage;
      this.heldImage = 0;
      yield {
        operator: 'BI',
        operands: image.operands,
        stream: image.stream,
        offset: image.offset,
        start: image.start,
        endStream: image.stream,
        end: image.offset + 2,
      };
      this.releaseYielded();
    }
    this.held?.release(this.takeHeld());
    return this.take();
  }
}

const borrowedImage = (data: MemoryStreamBytes): MemoryStreamBytes => data;

/**
 * Reads content operations with their parsed operands (ISO 32000-1:2008, 7.8.2), offsets and inline image views in their original spans, from one stream or from the streams of a page's Contents array.
 * Streams are lexed one at a time with one operand stack across them: Table 30 says "The division between streams may occur only at the boundaries between lexical tokens", so no token spans two streams but an operation, or an array or dictionary operand, may.
 * Operands left after the last operator are the generator's return value. Iterating throws ParseError for an operand that cannot be read, such as an unterminated string, and ResourceLimitError for nesting deeper than maxNesting.
 * Equal names of one stream share one array for at most 128 names of at most 127 bytes, as with `bounded`.
 * `held` and `components`, where given, are used as readTransientContent uses them.
 */
export const readContentByteSpans = (
  content: StreamBytes | ReadonlyArray<StreamBytes>,
  maxNesting: number,
  held?: HeldCount,
  components?: SpaceComponents,
): Generator<SpannedContentOperation<MemoryStreamBytes>, ReadonlyArray<ContentOperand>> =>
  spannedOperations(content, maxNesting, undefined, 'bounded', 'fresh', borrowedImage, undefined, undefined, held, components);

const isStreamList = (content: StreamBytes | ReadonlyArray<StreamBytes>): content is ReadonlyArray<StreamBytes> => Array.isArray(content);

const streamList = (content: StreamBytes | ReadonlyArray<StreamBytes>): ReadonlyArray<StreamBytes> => (isStreamList(content) ? content : [content]);

// Content the interpreter reads is bounded by its maxOperations and maxContentBytes, so readContent, readContentByteSpans and readTransientContent charge no meter.
const spannedOperations = function* <Data extends MemoryStreamBytes>(
  content: StreamBytes | ReadonlyArray<StreamBytes>,
  maxNesting: number,
  meter: WorkBudget | undefined,
  names: NameSharing,
  storage: OperationStorage,
  outputImage: (data: MemoryStreamBytes) => Data,
  irregularToken?: LexContext['irregularToken'],
  endStream?: EndStream,
  held?: HeldCount,
  components?: SpaceComponents,
): Generator<SpannedContentOperation<Data>, ReadonlyArray<ContentOperand>> {
  const reader = new OperationReader(maxNesting, meter, names, storage, outputImage, irregularToken, held, components);
  const streams = streamList(content);
  let rest: ReadonlyArray<ContentOperand> = [];
  try {
    for (const [index, bytes] of streams.entries()) {
      const last = index === streams.length - 1;
      rest = yield* reader.read(bytes, index, last);
      if (!last) {
        endStream?.(index, reader.carriedName());
      }
    }
  } finally {
    // A caller that stops early, or a read that throws, drops the operands the reader still holds.
    reader.releaseHeld();
  }
  return rest;
};

/**
 * Reads operations for immediate execution. The operation and its operand array are valid only until the reader advances.
 * Equal names of one stream share one array for at most 128 names of at most 127 bytes, as with `bounded`.
 * `irregularToken`, where given, is called as `LexContext.irregularToken` is, with offsets in the token's stream, before the operation the token is an operand of is given.
 * Between streams, `endStream` receives the index of the completed stream and the bytes of any name from that stream still pending as the last operand.
 * `held`, where given, takes operandHeldBytes for each operand as it is put on the operand stack, and gives the bytes back once the operator after it has run, or once the reader is closed or throws. It takes the tables that finding the ends of inline images needs too (`InlineImageEnds`), from before each is allocated to the end of its stream.
 * `components`, where given, gives the number of components of the colour space an inline image names in the content's resources, which measures its data (ISO 32000-1:2008, 8.9.7).
 */
export const readTransientContent = (
  content: ReadonlyArray<StreamBytes>,
  maxNesting: number,
  irregularToken?: LexContext['irregularToken'],
  endStream?: EndStream,
  held?: HeldCount,
  components?: SpaceComponents,
): Generator<SpannedContentOperation<MemoryStreamBytes>, ReadonlyArray<ContentOperand>> => {
  const first = content[0];
  if (content.length === 1 && first !== undefined && held === undefined) {
    return new OperationReader(maxNesting, undefined, 'bounded', 'reused', borrowedImage, irregularToken, undefined, components).read(first, 0, true);
  }
  return spannedOperations(content, maxNesting, undefined, 'bounded', 'reused', borrowedImage, irregularToken, endStream, held, components);
};

// Each operation past maxOperations is refused before it is yielded.
const withoutSpans = function* <Data extends MemoryStreamBytes>(
  reader: Generator<SpannedContentOperation<Data>, ReadonlyArray<ContentOperand>>,
  maxOperations: number,
): Generator<ContentOperation<Data>, ReadonlyArray<ContentOperand>> {
  let count = 0;
  try {
    for (let step = reader.next(); ; step = reader.next()) {
      if (step.done === true) {
        return step.value;
      }
      if (++count > maxOperations) {
        throw new ResourceLimitError('max-operations', `the content has more than maxOperations (${String(maxOperations)}) operations`);
      }
      const { operator, operands, stream, offset, inlineImage } = step.value;
      yield inlineImage === undefined ? { operator, operands, stream, offset } : { operator, operands, stream, offset, inlineImage };
    }
  } finally {
    // A caller that stops early closes the reader too, so that a metered reader charges what it lexed.
    reader.return([]);
  }
};

/** Reads operations without byte spans for inspection and comparison. */
export const readContent = (
  content: StreamBytes | ReadonlyArray<StreamBytes>,
  maxNesting: number,
): Generator<ContentOperation, ReadonlyArray<ContentOperand>> =>
  withoutSpans(spannedOperations(content, maxNesting, undefined, 'per-stream', 'fresh', heldContiguousBytes), Number.POSITIVE_INFINITY);

/**
 * Reads operations like readContent from content that no interpreter limit bounds, such as a Type 3 glyph procedure read for inspection, charging the values and bytes lexed to `meter`; its readers keep no operand, so it shares the arrays of at most 128 names.
 * `held` and `components`, where given, are used as readTransientContent uses them.
 */
export const readMeteredContent = (
  content: StreamBytes,
  maxNesting: number,
  meter: WorkBudget,
  held?: HeldCount,
  components?: SpaceComponents,
): Generator<ContentOperation<MemoryStreamBytes>, ReadonlyArray<ContentOperand>> =>
  withoutSpans(
    spannedOperations(content, maxNesting, meter, 'bounded', 'fresh', borrowedImage, undefined, undefined, held, components),
    Number.POSITIVE_INFINITY,
  );

/** Options for `readContentOperations`; a value outside its type throws InvalidArgumentError when it is called. */
export interface ReadContentOptions {
  /** Deepest nesting of array and dictionary operands; default 256, as `LoadOptions.maxNesting`. Past it, ResourceLimitError `max-nesting`. A larger value is honoured up to the `object-values` limit, which lets an operand nest at most 16,384 levels. */
  readonly maxNesting?: number;
  /** Most operations read; default 10,000,000, as the content interpreter's. The operation past it throws ResourceLimitError `max-operations` instead of being yielded. */
  readonly maxOperations?: number;
}

const limit = (value: unknown, fallback: number, name: string): number => {
  const result = value ?? fallback;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 0) {
    throw new InvalidArgumentError(`readContentOperations: ${name} must be a non-negative integer`);
  }
  return result;
};

const retainedStream = (bytes: unknown): StreamBytes => {
  try {
    return retainStreamBytes(bytes);
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError && error.reason === 'invalid-stream-data') {
      throw new InvalidArgumentError('readContentOperations: content must be a Uint8Array, segmented stream bytes or an iterable of those values');
    }
    throw error;
  }
};

const isStreamArray = (content: MemoryStreamBytes | Iterable<MemoryStreamBytes>): content is ReadonlyArray<MemoryStreamBytes> => Array.isArray(content);

// A typed array is iterable too, but of numbers rather than streams, so every typed array is read as one stream's bytes, which refuses all but a Uint8Array when the function is called.
const isStreamIterable = (content: MemoryStreamBytes | Iterable<MemoryStreamBytes>): content is Iterable<MemoryStreamBytes> => {
  const given: unknown = content;
  return typeof given === 'object' && given !== null && !ArrayBuffer.isView(given) && Symbol.iterator in given && typeof given[Symbol.iterator] === 'function';
};

// Each stream is pulled once the one before it is read, so none is known to be the last until the iterator is done, and the reader ends the content then.
// ECMA-262 16th edition (ES2025), 14.7.5.7 ForIn/OfBodyEvaluation: for-of calls IteratorClose when reading stops early or throws, and not when the iterator's own next throws.
const pulledOperations = function* (streams: Iterable<unknown>, maxNesting: number): Generator<SpannedContentOperation, ReadonlyArray<ContentOperand>> {
  const reader = new OperationReader(maxNesting, undefined, 'none', 'fresh', heldContiguousBytes, undefined);
  let index = 0;
  for (const bytes of streams) {
    yield* reader.read(retainedStream(bytes), index++, false);
  }
  return yield* reader.end();
};

/**
 * Reads the operations of decoded content (ISO 32000-1:2008, 7.8.2) with their parsed operands, one operation each time the generator is asked for one.
 * `content` is one content stream's decoded data or, for a page whose Contents is an array, the decoded data of each of its streams in order, as an array or any other iterable, read with one operand stack (7.7.3.3, Table 30), so that an operation, an array or dictionary operand, or an inline image's parameters may continue into the next stream; an inline image's ID, data and EI are read from one stream.
 *
 * Operators are not judged: BX and EX, which bracket a compatibility section (7.8.2), operators that Annex A does not define, and operators with the wrong operands are yielded like any other.
 * BI is yielded once with its inline image (8.9.7); ID and EI are consumed with it. Comments and white space are skipped.
 * Malformed numbers are kept as `invalid` operands, and closing delimiters with nothing open as `stray-delimiter` operands.
 * Operands left after the last operator are the generator's return value.
 *
 * Content that cannot be read throws ParseError, with no `reason`: an unterminated literal or hexadecimal string, a hexadecimal string holding a character that is not a hexadecimal digit, an array or dictionary that the end of the content interrupts or that holds a delimiter that does not belong there, such as `)`, `>`, a brace or the closing delimiter of the other kind, or one of the file-syntax keywords `R`, `obj`, `endobj`, `stream`, `endstream`, `xref`, `trailer` and `startxref`, and a dictionary key that is not a name or has no value.
 * Its `offset` is that of the string, token or hexadecimal character that cannot be read, in its stream; for an array or dictionary operand that continues into later streams, it counts from the operand's start in its first stream as if the streams' pieces of it were joined with one byte between them.
 * Limits throw ResourceLimitError: `max-nesting` past `maxNesting`, `max-operations` past `maxOperations`, `content-operands` for more than 16,384 operands before one operator, `object-values` for more than 16,384 values in one array or dictionary operand, itself included and dictionary keys not, and `max-token-bytes` for a name, number or operator of more than 65,536 source bytes.
 * Operands nested more than 256 levels deep are parsed on a stack of the reader's own rather than the call stack, so reading honours a raised `maxNesting`. `compareDocuments` still walks operands one call per level, so comparing content nested thousands of levels deep can exhaust the runtime's call stack and throw the runtime's RangeError.
 * The options are checked when the function is called: a limit that is undefined or null takes its default, as `LoadOptions` limits do, and one that is not a non-negative integer, or content that does not hold valid stream bytes, throws InvalidArgumentError.
 * Streams from an iterable that is not an array are pulled one at a time, each only once the stream before it is read, so a caller can decode each stream when it is asked for; such a stream is checked when it is pulled, and one that is not valid stream bytes throws InvalidArgumentError then, after the operations before it. The iterator is closed when the caller stops early or reading throws, and nothing is pulled after that.
 *
 * One stream can be held by an array of bytes or by a `SegmentedStreamBytes` value; an iterable of stream values represents distinct streams. Each offset counts bytes from the first span of its stream, and tokens may cross spans.
 * The reader borrows the input and indexes its spans. A name, number or operator crossing a span boundary can use a temporary buffer up to the token cap. Inline images can require tables for finding their ends, at most a quarter of the stream's length. Stopping early reads nothing further.
 * Inline image data in the public result borrows one span when it fits and is copied into one array when it spans several. Keep input bytes intact while the reader is active and while a borrowed view is in use, including the streams an iterable has already supplied, since an operand that continues into later streams holds the earlier ones' bytes. A stream supplied as a single array in shared or resizable memory is copied when the function is called, or when it is pulled from an iterable that is not an array. A detached or shortened span throws InvalidArgumentError with reason `detached-input`. Each other parsed value belongs to its operation.
 * No document is read, so nothing counts toward a document's operation limits.
 */
export const readContentOperations = (
  content: MemoryStreamBytes | Iterable<MemoryStreamBytes>,
  options: ReadContentOptions = {},
): Generator<ContentOperation, ReadonlyArray<ContentOperand>> => {
  const given: unknown = options;
  if (typeof given !== 'object' || given === null) {
    throw new InvalidArgumentError('readContentOperations: options must be an object');
  }
  const maxNesting = limit(options.maxNesting, DEFAULT_MAX_NESTING, 'maxNesting');
  const maxOperations = limit(options.maxOperations, MAX_OPERATIONS, 'maxOperations');
  // An array's streams are checked and copied when the function is called, and another iterable's while the content is read.
  if (!isStreamArray(content) && isStreamIterable(content)) {
    return withoutSpans(pulledOperations(content, maxNesting), maxOperations);
  }
  const streams = isStreamArray(content) ? Array.from(content, retainedStream) : [retainedStream(content)];
  return withoutSpans(spannedOperations(streams, maxNesting, undefined, 'none', 'fresh', heldContiguousBytes), maxOperations);
};
