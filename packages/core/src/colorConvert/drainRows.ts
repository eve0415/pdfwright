import { currentMeter } from '../document/operation.ts';

/** Decodes every row of a row iterator without keeping any, so a malformed row throws while only one row is held at a time. */
export const drainRows = (rows: Iterator<unknown>): void => {
  while (rows.next().done !== true) {
    // Decoding the row is the whole purpose, so its value is dropped.
  }
};

/**
 * The rows of one reading of an image, charging the image's encoded data to the running operation's meter when the reading starts.
 * The rows themselves are not charged: they stream with bounded memory, the image's dimensions fix how many there are, and each image is read a fixed number of times per operation.
 */
export const chargedRows = function* (encoded: Uint8Array, rows: Iterable<Uint8Array>): Generator<Uint8Array> {
  currentMeter().charge(encoded.length);
  yield* rows;
};
