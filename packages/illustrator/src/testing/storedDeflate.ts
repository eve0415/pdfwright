/** The data of each deflate block of zlib data that `joinFlateRuns` joined, when every block before the empty final block it closes the data with is stored, or undefined when one is compressed (RFC 1950, 2.2; RFC 1951, 3.2.3 and 3.2.4). */
export const storedBlockData = (zlib: Uint8Array): ReadonlyArray<Uint8Array> | undefined => {
  const blocks: Array<Uint8Array> = [];
  // RFC 1950, 2.2: two header bytes precede the deflate data. RFC 1951, 3.2.4: a stored block's header is padded to a byte, so the next block starts on a byte.
  let position = 2;
  for (;;) {
    const header = zlib[position];
    // RFC 1951, 3.2.3 and 3.2.6: the final block with fixed codes that holds its end-of-block code alone is two bytes, 03 00, before the four bytes of the Adler-32 checksum.
    if (header === 0x03 && zlib[position + 1] === 0x00 && position + 6 === zlib.length) {
      return blocks;
    }
    // RFC 1951, 3.2.3: BFINAL is bit 0 and BTYPE bits 1 and 2, 00 for a stored block.
    if (header === undefined || (header & 7) !== 0) {
      return undefined;
    }
    const length = (zlib[position + 1] ?? 0) | ((zlib[position + 2] ?? 0) << 8);
    blocks.push(zlib.subarray(position + 5, position + 5 + length));
    position += 5 + length;
  }
};
