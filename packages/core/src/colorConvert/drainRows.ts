import { currentMeter } from '../document/operation.ts';

/** Decodes every row of a row iterator without keeping any, so a malformed row throws while only one row is held at a time. */
export const drainRows = (rows: Iterator<unknown>): void => {
  while (rows.next().done !== true) {
    // Decoding the row is the whole purpose, so its value is dropped.
  }
};

/** Charges each decoded row's length to the running operation's meter as the row is read, for decoders the meter cannot reach inside. */
export const chargedRows = function* (rows: Iterable<Uint8Array>): Generator<Uint8Array> {
  for (const row of rows) {
    currentMeter().charge(row.length);
    yield row;
  }
};
