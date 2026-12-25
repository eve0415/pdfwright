import type { StreamBytes } from '../object/streamBytes.ts';

import { chargeImage, currentMeter } from '../operation/operation.ts';

/** Decodes every row of a row iterator without keeping any, so a malformed row throws while only one row is held at a time. */
export const drainRows = (rows: Iterator<unknown>): void => {
  while (rows.next().done !== true) {
    // Decoding the row is the whole purpose, so its value is dropped.
  }
};

/** The size an image's conversion declares and the data it reads: `image` identifies one conversion of one image, `declared` is its decoded size and `encoded` its data. */
export interface ImageRead {
  readonly image: WeakKey;
  readonly declared: number;
  readonly encoded: StreamBytes;
}

/**
 * Charges the start of one reading of an image's rows: its declared decoded size to the operation's image budget, once per operation, before any row is decoded, and its encoded data to the processed-bytes meter, on every reading.
 * The rows are not charged to the meter: they stream with bounded memory, and the image's dimensions fix how many there are.
 */
export const chargeImageRead = ({ image, declared, encoded }: ImageRead): void => {
  chargeImage(image, declared);
  currentMeter().charge(encoded.byteLength);
};

/** The rows of one reading of an image, charged by chargeImageRead when the reading starts. */
export const chargedRows = function* (read: ImageRead, rows: () => Iterable<Uint8Array>): Generator<Uint8Array> {
  chargeImageRead(read);
  yield* rows();
};
