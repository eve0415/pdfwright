// RFC 1951, 3.2.6: the largest fixed literal/length symbol is 287, which fits in nine bits.
export const HUFFMAN_SYMBOL_BITS = 9;
export const HUFFMAN_SYMBOL_MASK: number = (1 << HUFFMAN_SYMBOL_BITS) - 1;
// A Huffman table indexes its root by the first nine bits of a code, as zlib's inflate does for literal/length codes; longer codes continue in subtables.
export const HUFFMAN_ROOT_BITS = 9;
// Marks a root entry that links to a subtable: the subtable's offset in bits 16 and up, and its index width in bits 0 to 3. A code's entry, at most (15 << 9) | 287, never has this bit.
export const HUFFMAN_LINK: number = 1 << 15;

// RFC 1951, 3.2.5: base values and extra-bit counts for length symbols 257-285 and distance symbols 0-29.
export const LENGTH_BASE: ReadonlyArray<number> = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
export const LENGTH_EXTRA: ReadonlyArray<number> = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
export const DISTANCE_BASE: ReadonlyArray<number> = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12_289, 16_385, 24_577,
];
export const DISTANCE_EXTRA: ReadonlyArray<number> = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// RFC 1951, 3.2.7: the order in which code length code lengths are stored.
export const CODE_LENGTH_ORDER: ReadonlyArray<number> = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// RFC 1951, 3.2.6: fixed literal/length code lengths (8, 9, 7, 8 bits by symbol range) and five-bit distance codes.
export const FIXED_LITERAL_LENGTHS: ReadonlyArray<number> = Array.from({ length: 288 }, (_, symbol) => {
  if (symbol < 144) {
    return 8;
  }
  if (symbol < 256) {
    return 9;
  }
  if (symbol < 280) {
    return 7;
  }
  return 8;
});
export const FIXED_DISTANCE_LENGTHS: ReadonlyArray<number> = Array.from({ length: 32 }, () => 5);

// RFC 1951, 3.1.1: "Huffman codes are packed starting with the most-significant bit of the code", so writers and readers of the least-significant-bit-first stream use each code bit-reversed.
export const reverseBits = (code: number, length: number): number => {
  // Reverse the low 16 bits by swapping adjacent bits, pairs, nibbles and bytes, then discard the padding.
  const pairs = ((code & 0x55_55) << 1) | ((code >>> 1) & 0x55_55);
  const nibbles = ((pairs & 0x33_33) << 2) | ((pairs >>> 2) & 0x33_33);
  const bytes = ((nibbles & 0x0f_0f) << 4) | ((nibbles >>> 4) & 0x0f_0f);
  return (((bytes & 255) << 8) | (bytes >>> 8)) >>> (16 - length);
};

// Symbol lookup for the encoder, laid out as in zlib's trees.c: LENGTH_CODE[length - 3] is the index into LENGTH_BASE, and DISTANCE_CODE is indexed by distance - 1 below 256 and by 256 + ((distance - 1) >> 7) above, where every distance code covers whole 128-byte steps. Both are empty until fillCodeTables runs, so that importing the module does not build them.
export const LENGTH_CODE: Uint8Array = new Uint8Array(256);
export const DISTANCE_CODE: Uint8Array = new Uint8Array(512);
let codeTablesFilled = false;

// Fills LENGTH_CODE and DISTANCE_CODE on the first call and does nothing after it.
export const fillCodeTables = (): void => {
  if (codeTablesFilled) {
    return;
  }
  for (let code = 0; code < LENGTH_BASE.length; code++) {
    const base = LENGTH_BASE[code] ?? 0;
    const end = Math.min(base + (1 << (LENGTH_EXTRA[code] ?? 0)), 259);
    for (let length = base; length < end; length++) {
      LENGTH_CODE[length - 3] = code;
    }
  }
  for (let code = 0; code < DISTANCE_BASE.length; code++) {
    const base = DISTANCE_BASE[code] ?? 0;
    const end = base + (1 << (DISTANCE_EXTRA[code] ?? 0));
    for (let distance = base; distance < end; distance++) {
      const index = distance - 1 < 256 ? distance - 1 : 256 + ((distance - 1) >>> 7);
      DISTANCE_CODE[index] = code;
    }
  }
  codeTablesFilled = true;
};
