let tables: Uint32Array | undefined;

// PNG Third Edition (W3C), 5.5: the CRC is ISO 3309 / ITU-T V.42 CRC-32 with polynomial x^32+x^26+x^23+x^22+x^16+x^12+x^11+x^10+x^8+x^7+x^5+x^4+x^2+x+1, reflected as 0xedb88320, starting from all ones and complemented at the end.
// The first 256 entries are the CRC table of one byte, and the 256 from 256 × k the CRC of that byte followed by k zero bytes, so that four bytes are folded in at once.
const crcTables = (): Uint32Array => {
  if (tables !== undefined) {
    return tables;
  }
  const built = new Uint32Array(1024);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = (value & 1) === 1 ? 0xed_b8_83_20 ^ (value >>> 1) : value >>> 1;
    }
    built[index] = value;
  }
  for (let index = 256; index < 1024; index++) {
    const value = built[index - 256] ?? 0;
    built[index] = (built[value & 0xff] ?? 0) ^ (value >>> 8);
  }
  tables = built;
  return built;
};

/** Computes the CRC-32 of `bytes` as PNG chunks use it, continuing from `crc` when given. */
export const crc32 = (bytes: Uint8Array, crc = 0): number => {
  const table = crcTables();
  let value = ~crc >>> 0;
  const whole = bytes.length - (bytes.length % 4);
  let index = 0;
  for (; index < whole; index += 4) {
    value ^= (bytes[index] ?? 0) | ((bytes[index + 1] ?? 0) << 8) | ((bytes[index + 2] ?? 0) << 16) | ((bytes[index + 3] ?? 0) << 24);
    value =
      (table[768 + (value & 0xff)] ?? 0) ^
      (table[512 + ((value >>> 8) & 0xff)] ?? 0) ^
      (table[256 + ((value >>> 16) & 0xff)] ?? 0) ^
      (table[value >>> 24] ?? 0);
  }
  for (; index < bytes.length; index++) {
    value = (table[(value ^ (bytes[index] ?? 0)) & 0xff] ?? 0) ^ (value >>> 8);
  }
  return ~value >>> 0;
};
