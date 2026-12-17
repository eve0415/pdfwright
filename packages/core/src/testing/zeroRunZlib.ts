// Builds highly compressed zlib streams of zeros for tests that need a filter's output to run on far past what they read.

/** A zlib stream without its Adler-32 holding `literals` and then 258 × `matches` zero bytes, in one final fixed Huffman block (RFC 1950, 2.2; RFC 1951, 3.2.5 and 3.2.6): each literal, which must be below 144, then a literal 0, then matches of length 258 at distance 1, each code packed from its most significant bit. */
export const zeroRunZlib = (literals: ReadonlyArray<number>, matches: number): Uint8Array => {
  const output: Array<number> = [0x78, 0x01];
  let buffer = 0;
  let count = 0;
  const bit = (value: number): void => {
    buffer |= value << count;
    count++;
    if (count === 8) {
      output.push(buffer);
      buffer = 0;
      count = 0;
    }
  };
  const code = (value: number, length: number): void => {
    for (let at = length - 1; at >= 0; at--) {
      bit((value >> at) & 1);
    }
  };
  // BFINAL 1 and BTYPE 01, from its low bit.
  bit(1);
  bit(1);
  bit(0);
  for (const literal of [...literals, 0]) {
    code(0x30 + literal, 8);
  }
  for (let index = 0; index < matches; index++) {
    // The length code 285, for 258, then the distance code 0, for 1.
    code(0xc5, 8);
    code(0, 5);
  }
  code(0, 7);
  if (count > 0) {
    output.push(buffer);
  }
  return Uint8Array.from(output);
};
