import { ParseError } from './parseError.ts';

// The errors of encoded data that ends inside an element, held by identity so that the mark adds nothing a caller can see.
const truncated = new WeakSet<ParseError>();

/**
 * A ParseError `stream-data` for encoded data that ends inside one of its elements, such as a deflate code, a zlib header, a stored block, a RunLength run or an ASCII85 group with no `~` after it that another character can still complete within 2^32 - 1, marked apart from corrupt encoding as zlib's `inflate()` reports input that ends before the stream does as `Z_BUF_ERROR` and corrupt input as `Z_DATA_ERROR` (RFC 1950; RFC 1951; ISO 32000-1:2008, 7.4.3 to 7.4.5).
 * Internal: decodeStream reports it as any other `stream-data` error, and the row readers read it as data that ends early.
 */
export const truncatedInputError = (message: string, offset: number): ParseError => {
  const error = new ParseError(message, offset, 'stream-data');
  truncated.add(error);
  return error;
};

/** Whether `error` is one `truncatedInputError` made. */
export const isTruncatedInput = (error: unknown): boolean => error instanceof ParseError && truncated.has(error);

/** The chunks up to the end of the data or to encoded data that ends inside an element, which ends them the same way; any other error is thrown. Returning the result returns `chunks`. */
export const untilTruncated = function* (chunks: Iterable<Uint8Array>): Generator<Uint8Array> {
  try {
    yield* chunks;
  } catch (error: unknown) {
    if (!isTruncatedInput(error)) {
      throw error;
    }
  }
};
