import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { LexContext, Token } from '../parse/lexer.ts';
import type { WriteMode } from '../serialize/serializeObject.ts';
import type { ContentOperand, ContentOperation } from './contentOperations.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { DEFAULT_WALK_LIMITS, ValueWalk } from '../object/valueWalk.ts';
import { isRegular, isWhitespace } from '../parse/characterClass.ts';
import { DEFAULT_MAX_TOKEN_BYTES, lexerForView } from '../parse/lexer.ts';
import { nameSpellingLength, realToken, writeDirectWith } from '../serialize/serializeObject.ts';

import { CONTENT_VALUE_LIMIT, MAX_CONTENT_OPERANDS, directValues } from './contentOperations.ts';
import { InlineImageEnds, inlineImageExtent, unfilteredImageLengths } from './inlineImageData.ts';

/** Options for `writeContentOperations`; a value outside its type throws InvalidArgumentError when it is called. */
export interface WriteContentOptions {
  /** Fractional digits of a real, an integer from 0 to 10, rounded with ties to even as `serializeObject` writes them. Undefined or null writes each real as the shortest decimal that reads back as the same number. */
  readonly fractionDigits?: number;
}

const quiet: LexContext = {
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  warn: (): void => {
    // Only the kind of the token is asked.
  },
};

// The six closing delimiters and braces the lexer reports with nothing open (ISO 32000-1:2008, 7.2.2): `)`, `>`, `]`, `>>`, `{` and `}`.
const STRAY_SPELLINGS: ReadonlySet<string> = new Set([')', '>', ']', '>>', '{', '}']);

const refuse = (index: number, message: string): never => {
  throw new InvalidArgumentError(`writeContentOperations: operation ${String(index)} ${message}`, 'content-operation');
};

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

// The one token that bytes of regular characters alone lex as, or undefined for bytes that are not one regular token within the reader's token cap (ISO 32000-1:2008, 7.2.2).
const regularToken = (bytes: Uint8Array): Token | undefined => {
  if (bytes.length === 0 || bytes.length > DEFAULT_MAX_TOKEN_BYTES || !bytes.every(byte => isRegular(byte))) {
    return undefined;
  }
  return lexerForView(bytes, 0, 0, true, quiet).next();
};

const operatorBytes = (operator: unknown): Uint8Array | undefined => {
  if (typeof operator !== 'string' || operator.length > DEFAULT_MAX_TOKEN_BYTES) {
    return undefined;
  }
  const bytes = allocateBytes(operator.length, 'the bytes of an operator');
  for (let index = 0; index < operator.length; index++) {
    const code = operator.charCodeAt(index);
    if (code > 0xff) {
      return undefined;
    }
    bytes[index] = code;
  }
  return bytes;
};

// An operator reads back only as one keyword token of its own spelling; true, false and null read back as operands (ISO 32000-1:2008, 7.8.2).
const checkOperator = (operator: unknown, index: number): Uint8Array => {
  const bytes = operatorBytes(operator);
  const token = bytes === undefined ? undefined : regularToken(bytes);
  if (bytes === undefined || token?.kind !== 'keyword' || token.keyword === 'true' || token.keyword === 'false' || token.keyword === 'null') {
    return refuse(index, 'has an operator that does not read back as one keyword');
  }
  return bytes;
};

// An invalid value reads back as the invalid token it was read from, and, inside an array or dictionary only, as a keyword the parser keeps (parse/parseObject.ts, `unknown-keyword`).
const checkInvalid = (value: Extract<PdfDirectObject, { kind: 'invalid' }>, nested: boolean, index: number): void => {
  const token = regularToken(value.bytes);
  const reason = token?.kind === 'invalid' ? token.reason : token?.kind === 'keyword' && token.keyword === 'other' && nested ? 'unknown-keyword' : undefined;
  if (reason === undefined || reason !== value.reason) {
    refuse(index, 'has an invalid operand that does not read back as the token it holds');
  }
};

const checkName = (bytes: unknown, index: number): void => {
  if (!isUint8Array(bytes)) {
    refuse(index, 'has a name whose bytes are not a Uint8Array');
  } else if (nameSpellingLength(bytes) > DEFAULT_MAX_TOKEN_BYTES) {
    refuse(index, `has a name longer than the reader's token cap of ${String(DEFAULT_MAX_TOKEN_BYTES)} bytes`);
  }
};

const DIRECT_KINDS: ReadonlySet<unknown> = new Set(['null', 'boolean', 'integer', 'real', 'name', 'string', 'array', 'dictionary', 'reference', 'invalid']);

// A Length, an exact rational of two bigints, as `serializeObject` writes one; it refuses a denominator that is not positive.
const isLengthValue = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  'numerator' in value &&
  'denominator' in value &&
  typeof value.numerator === 'bigint' &&
  typeof value.denominator === 'bigint';

// Whether each field the writer reads of a value is of the JavaScript type its kind gives it, so that a caller without type checking cannot make the escapers write bytes other than the ones the value holds; ranges are left to the writer, which refuses an unsafe integer or a reference number that is not one, a real that is not finite and a hole.
const fieldsFit = (value: PdfDirectObject): boolean => {
  const kind: unknown = value.kind;
  if (!DIRECT_KINDS.has(kind)) {
    return false;
  }
  switch (value.kind) {
    case 'boolean': {
      const field: unknown = value.value;
      return typeof field === 'boolean';
    }
    case 'integer': {
      const field: unknown = value.value;
      return typeof field === 'number';
    }
    case 'real': {
      const field: unknown = value.value;
      return typeof field === 'number' || isLengthValue(field);
    }
    case 'reference': {
      const objectNumber: unknown = value.objectNumber;
      const generation: unknown = value.generation;
      return typeof objectNumber === 'number' && typeof generation === 'number';
    }
    case 'string':
    case 'invalid': {
      return isUint8Array(value.bytes);
    }
    default: {
      return true;
    }
  }
};

// Whether an operand is a stray delimiter, read without trusting it to be an object.
const isStray = (operand: ContentOperand): operand is Extract<ContentOperand, { kind: 'stray-delimiter' }> => {
  const value: unknown = operand;
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'stray-delimiter';
};

// Walks an operand on a stack of its own, so nesting of any depth is checked, counting values as the reader does, the operand itself included and dictionary keys not; the count stops the walk past the limit, so a cyclic operand ends too.
const checkOperand = (operand: ContentOperand, index: number): void => {
  if (isStray(operand)) {
    if (!isUint8Array(operand.bytes)) {
      refuse(index, 'has a stray delimiter whose bytes are not a Uint8Array');
    } else if (!STRAY_SPELLINGS.has(latin1(operand.bytes))) {
      refuse(index, 'has a stray delimiter other than ), >, ], >>, { and }');
    }
    return;
  }
  let values = 0;
  const pending: Array<{ readonly value: PdfDirectObject | undefined; readonly nested: boolean; readonly fromArray: boolean }> = [
    { value: operand, nested: false, fromArray: false },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, nested, fromArray } = next;
    // A hole in an array is left for the writer, which refuses it as `sparse-array`; an operand, a parameter or a dictionary value is read before the writer could.
    if (value === undefined) {
      if (!fromArray) {
        refuse(index, 'has a value of no operand kind, or one whose fields are not of the types its kind gives them');
      }
      continue;
    }
    if (++values > CONTENT_VALUE_LIMIT.max) {
      refuse(index, `has an operand of more than ${String(CONTENT_VALUE_LIMIT.max)} values`);
    }
    const object: unknown = value;
    if (typeof object !== 'object' || object === null || !fieldsFit(value)) {
      refuse(index, 'has a value of no operand kind, or one whose fields are not of the types its kind gives them');
    }
    if (value.kind === 'invalid') {
      checkInvalid(value, nested, index);
    } else if (value.kind === 'name') {
      checkName(value.bytes, index);
    } else if (value.kind === 'array') {
      for (const item of value.items) {
        pending.push({ value: item, nested: true, fromArray: true });
      }
    } else if (value.kind === 'dictionary') {
      for (const [key, entry] of value.entries.entries()) {
        checkName(key, index);
        pending.push({ value: entry, nested: true, fromArray: false });
      }
    }
  }
};

const checkOperands = (operands: ReadonlyArray<ContentOperand>, index: number): void => {
  if (operands.length > MAX_CONTENT_OPERANDS) {
    refuse(index, `has more than ${String(MAX_CONTENT_OPERANDS)} operands`);
  }
  for (const operand of operands) {
    checkOperand(operand, index);
  }
};

// An operand as it reads back: a real written with no decimal point lexes as an integer (ISO 32000-1:2008, 7.3.3).
const asRead = (operand: ContentOperand, mode: WriteMode): ContentOperand => {
  if (operand.kind !== 'real') {
    return operand;
  }
  const token = realToken(operand, mode);
  return token.includes('.') ? operand : { kind: 'integer', value: Number(token) };
};

const readsAsInteger = (operand: ContentOperand | undefined, mode: WriteMode): boolean => operand !== undefined && asRead(operand, mode).kind === 'integer';

// One space before each token after the first, so that no two tokens merge (ISO 32000-1:2008, 7.2.2); a stray delimiter is written as its bytes.
const writeOperands = (writer: ByteWriter, operands: ReadonlyArray<ContentOperand>, mode: WriteMode, index: number): void => {
  for (const operand of operands) {
    if (writer.length > 0) {
      writer.writeByte(0x20);
    }
    if (operand.kind === 'stray-delimiter') {
      writer.writeBytes(operand.bytes);
    } else {
      writeDirectWith(writer, operand, mode, new ValueWalk(`operation ${String(index)}`, DEFAULT_WALK_LIMITS));
    }
  }
};

// What follows inline image data: a line feed, EI and a line feed (ISO 32000-1:2008, 8.9.7).
const IMAGE_END = Uint8Array.of(0x0a, 0x45, 0x49, 0x0a);

/** Measured positions of short images not yet passed, smallest first: a binary heap. */
class Positions {
  private readonly heap: Array<number> = [];

  get first(): number | undefined {
    return this.heap[0];
  }

  push(position: number): void {
    const { heap } = this;
    let at = heap.push(position) - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      const above = heap[parent] ?? 0;
      if (above <= position) {
        break;
      }
      heap[at] = above;
      at = parent;
    }
    heap[at] = position;
  }

  pop(): void {
    const { heap } = this;
    const last = heap.pop();
    if (last === undefined || heap.length === 0) {
      return;
    }
    let at = 0;
    for (;;) {
      const left = 2 * at + 1;
      if (left >= heap.length) {
        break;
      }
      const right = left + 1;
      const child = right < heap.length && (heap[right] ?? 0) < (heap[left] ?? 0) ? right : left;
      const below = heap[child] ?? 0;
      if (below >= last) {
        break;
      }
      heap[at] = below;
      at = child;
    }
    heap[at] = last;
  }
}

/** The bytes of the operation written next, read by offset, and -1 past them: its head, and for an inline image one space, the data and its end. */
type OperationBytes = (offset: number) => number;

/** For each offset of an operation, whether an EI token and the byte that ends it follow within the operation, there or after the white space that starts there, where a measured length ending at it would end the data (`InlineImageEnds.eiAfter`); the last byte, the line feed, is left to the next operation. */
const eiRuns = (bytes: OperationBytes, length: number): Uint8Array => {
  const runs = allocateBytes(length, 'the white-space runs of an operation');
  let next = length - 1;
  for (let offset = length - 2; offset >= 0; offset--) {
    if (!isWhitespace(bytes(offset))) {
      next = offset;
    }
    runs[offset] = bytes(next) === 0x45 && bytes(next + 1) === 0x49 && next + 2 < length && !isRegular(bytes(next + 2)) ? 1 : 0;
  }
  return runs;
};

// A comment of `comment` bytes, `%` and a line feed, and then the operation: whether the measured position `relative` to where the comment starts ends no data there.
const keeps = (relative: number, comment: number, length: number, startsWithEi: boolean, runs: () => Uint8Array): boolean => {
  if (comment > 0 && relative <= comment - 2) {
    return true;
  }
  if (relative === comment - 1) {
    return !startsWithEi;
  }
  const offset = relative - comment;
  return offset >= length - 1 || runs()[offset] === 0;
};

// How many checks of a measured position against a comment length, for each byte and position of an operation, end its search: the last length tried is checked whole and no further one is, so that the search stays linear.
const SEARCH_FACTOR = 8;

/**
 * Writes the comment, if any, that an operation of `length` bytes written next needs.
 * Unfiltered data whose parameters measure more bytes than it holds ends at its measured length when EI follows there, with or without white space between them (`inlineImageExtent`), so a measured position in the operation, or on the line feed before it, is covered with `%` bytes, which are neither; the lexer skips the comment (ISO 32000-1:2008, 7.2.3).
 * The comment moves the operation, so a longer one is tried when a position then falls where it would end data, up to `length` plus 2 bytes, which keeps the output a constant factor of the operations; a position no such comment keeps is left for the read-back check.
 */
const writeComment = (output: ByteWriter, positions: Positions, bytes: OperationBytes, length: number): void => {
  const position = output.length;
  while (positions.first !== undefined && positions.first < position - 1) {
    positions.pop();
  }
  const longest = length + 2;
  const near: Array<number> = [];
  let shortest = 0;
  for (let first = positions.first; first !== undefined && first < position + longest + length; first = positions.first) {
    near.push(first - position);
    positions.pop();
    if (first < position + length) {
      shortest = Math.max(1, first - position + 1) + 1;
    }
  }
  const startsWithEi = bytes(0) === 0x45 && bytes(1) === 0x49 && !isRegular(bytes(2));
  let runs: Uint8Array | undefined;
  const operationRuns = (): Uint8Array => (runs ??= eiRuns(bytes, length));
  let budget = SEARCH_FACTOR * (length + near.length);
  let comment = shortest;
  for (let candidate = shortest; candidate <= longest && budget > 0; candidate = candidate === 0 ? 2 : candidate + 1) {
    budget -= near.length;
    if (near.every(relative => keeps(relative, candidate, length, startsWithEi, operationRuns))) {
      comment = candidate;
      break;
    }
  }
  // A position on the operation's line feed or past it is the next operation's to keep.
  for (const relative of near) {
    if (relative >= comment + length - 1) {
      positions.push(position + relative);
    }
  }
  if (comment > 0) {
    output.writeRepeated(0x25, comment - 1);
    output.writeByte(0x0a);
  }
};

interface WrittenImage {
  readonly index: number;
  readonly parameters: ReadonlyArray<PdfDirectObject>;
  readonly idEnd: number;
  readonly start: number;
  readonly end: number;
}

const checkFractionDigits = (options: unknown): number | undefined => {
  if (typeof options !== 'object' || options === null) {
    throw new InvalidArgumentError('writeContentOperations: options must be an object', undefined, 'options');
  }
  const value: unknown = 'fractionDigits' in options ? options.fractionDigits : undefined;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10) {
    throw new InvalidArgumentError('writeContentOperations: fractionDigits must be an integer from 0 to 10', undefined, 'options.fractionDigits');
  }
  return value;
};

/**
 * Writes content operations as the bytes of one content stream, so that `readContentOperations` of the result yields the same operations with inline image data byte-identical (ISO 32000-1:2008, 7.8.2).
 * Operations read from several streams of a Contents array are written as one stream, which Table 30 makes their concatenation.
 *
 * Tokens are separated by one space and each operation ends with a line feed. An inline image is written as its operands, BI, its parameters and ID, one space, its stored data, a line feed and EI (8.9.7), with no `/L` added and no data re-encoded.
 * Reals are written as the shortest decimal that reads back as the same number, with no exponent (7.3.3) and `.0` on a whole value, or rounded as `serializeObject` rounds them when `fractionDigits` is set; names of any length with a null byte as `#00`, references with any safe integers, and stray delimiters as their bytes.
 * Before an operation that holds the position at which an unfiltered inline image's parameters measure its data to end, past the data it holds, a comment of `%` bytes covers that position, so that the image reads back with the data it holds.
 * A list `readContentOperations` yields round-trips, except an inline image that the line feed and EI written after its data would end elsewhere, which is refused: one that ran to the end of its stream with no EI and whose data past its measured length is white space, one whose data is one byte short of its measured length, and one whose data ends in EI after white space. A comment is at most two bytes longer than the operation it precedes, so that the output stays a constant factor of the operations, and an image whose measured position no such comment keeps from ending its data is refused too.
 * The search for that comment tries one length after another, counting a check for each such position near the operation at each length, and tries no further length once it has counted 8 for each byte of the operation and each of those positions, so that writing stays linear; an image it has found no comment for by then is refused.
 * A dictionary entry whose value is null reads back absent (7.3.7), and the operands the reader returns after the last operator have no place in the input.
 *
 * Throws InvalidArgumentError with reason `content-operation`, naming the operation's index, for an operation whose bytes would read back as different operations or past a limit of the reader that no option raises: an operator that does not lex as one keyword of its spelling, or is `true`, `false` or `null`; `R` after two operands written as integers, a real written with no decimal point included, which reads back as a reference; an `invalid` operand that does not lex as one invalid token of its reason, or, inside an array or dictionary, as a keyword the parser keeps; an inline image on an operator other than BI; a BI without an image followed by an `ID` operation; a name whose escaped spelling is longer than 65,536 bytes; more than 16,384 operands, or parameters, in one operation; an operand of more than 16,384 values, itself included and dictionary keys not; and, from a caller without type checking, a string, name, invalid or stray-delimiter operand, a dictionary key or inline image data whose bytes are not a Uint8Array, an integer or reference whose numbers are not numbers, a real whose value is neither a number nor a Length, a boolean whose value is not a boolean, and a value of no operand kind.
 * Throws InvalidArgumentError with reason `inline-image-data`, naming the operation's index, for an inline image whose data `readContentOperations` would end elsewhere in the output, such as Flate data that is cut short and holds white space, EI and white space.
 * Throws InvalidArgumentError with `argument` `options` or `options.fractionDigits` for options that are not an object or a `fractionDigits` that is not undefined, null or an integer from 0 to 10, and as `serializeObject` throws for a value it cannot write, such as an integer that is not safe, a real that is not finite or an array with a hole (`sparse-array`); a value that contains itself passes the 16,384 values first.
 * No document is read, so nothing counts toward a document's operation limits.
 */
export const writeContentOperations = (
  operations: Iterable<Pick<ContentOperation, 'operator' | 'operands' | 'inlineImage'>>,
  options: WriteContentOptions = {},
): Uint8Array<ArrayBuffer> => {
  const mode: WriteMode = { kind: 'as-read', options: { fractionDigits: checkFractionDigits(options) } };
  const output = new ByteWriter();
  const head = new ByteWriter();
  const positions = new Positions();
  const images: Array<WrittenImage> = [];
  let bareImage = false;
  let index = 0;
  for (const { operator, operands, inlineImage } of operations) {
    const bytes = checkOperator(operator, index);
    checkOperands(operands, index);
    if (inlineImage !== undefined && operator !== 'BI') {
      refuse(index, 'has an inline image on an operator other than BI');
    }
    // ISO 32000-1:2008, 8.9.7: ID after BI and its parameters begins the image data.
    if (bareImage && operator === 'ID') {
      refuse(index, 'is ID after a BI without an inline image, which reads back as one');
    }
    bareImage = operator === 'BI' && inlineImage === undefined;
    writeOperands(head, operands, mode, index);
    if (operator === 'R' && readsAsInteger(operands.at(-1), mode) && readsAsInteger(operands.at(-2), mode)) {
      refuse(index, 'is R after two operands written as integers, which reads back as a reference');
    }
    if (head.length > 0) {
      head.writeByte(0x20);
    }
    head.writeBytes(bytes);
    if (inlineImage === undefined) {
      head.writeByte(0x0a);
      writeComment(output, positions, offset => head.at(offset), head.length);
      head.moveTo(output);
    } else {
      const { parameters, data } = inlineImage;
      if (!isUint8Array(data)) {
        refuse(index, 'has inline image data that is not a Uint8Array');
      }
      checkOperands(parameters, index);
      writeOperands(head, parameters, mode, index);
      head.writeAscii(' ID');
      const idEnd = head.length;
      // One white-space character after ID (8.9.7), then the data, a line feed, EI and a line feed.
      const dataStart = head.length + 1;
      const dataEnd = dataStart + data.length;
      writeComment(
        output,
        positions,
        offset =>
          offset < dataStart - 1
            ? head.at(offset)
            : offset < dataStart
              ? 0x20
              : offset < dataEnd
                ? (data[offset - dataStart] ?? -1)
                : (IMAGE_END[offset - dataEnd] ?? -1),
        dataEnd + IMAGE_END.length,
      );
      const at = output.length;
      head.moveTo(output);
      output.writeByte(0x20);
      output.writeBytes(data);
      output.writeBytes(IMAGE_END);
      const start = at + idEnd + 1;
      // The reader measures the data by the parameters as they read back.
      const readParameters = directValues(parameters.map(parameter => asRead(parameter, mode)));
      const lengths = unfilteredImageLengths(readParameters);
      if (!lengths.includes(data.length)) {
        for (const measured of lengths) {
          if (measured > data.length) {
            positions.push(start + measured);
          }
        }
      }
      images.push({ index, parameters: readParameters, idEnd: at + idEnd, start, end: start + data.length });
    }
    index++;
  }
  const written = output.toUint8Array();
  // Each image is read back over the output by the reader's own rule, with one table of ends for all of them, so that the check stays linear in the output's length.
  const ends = new InlineImageEnds(written);
  for (const image of images) {
    const lexer = lexerForView(written, 0, image.idEnd, true, quiet);
    const extent = inlineImageExtent(lexer, image.parameters, ends);
    if (extent.start !== image.start || extent.end !== image.end || lexer.position !== image.end + 3) {
      throw new InvalidArgumentError(
        `writeContentOperations: operation ${String(image.index)} has inline image data that would read back ending elsewhere`,
        'inline-image-data',
      );
    }
  }
  return written;
};
