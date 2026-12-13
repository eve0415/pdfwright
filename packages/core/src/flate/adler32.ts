// RFC 1950, 2.2 and 9 define Adler-32 as two sums modulo 65521, initialized to 1 and 0.
// The modulo can wait until the sums would overflow: zlib's adler32.c reduces every NMAX = 5552 bytes, the largest n with 255n(n+1)/2 + (n+1)(65521 − 1) ≤ 2^32 − 1, the second sum's largest value after n bytes of 255.
// With 2^31 − 1 in place of 2^32 − 1 the largest n is 3854, so the sums stay within signed 32-bit integers, which engines keep in integer registers rather than as doubles.
const BLOCK = 3854;

/** Continues an Adler-32 checksum over more data; the checksum of no data is 1. */
export const updateAdler32 = (checksum: number, data: Uint8Array): number => {
  let first = checksum % 65_536;
  let second = Math.floor(checksum / 65_536);
  for (let offset = 0; offset < data.length; offset += BLOCK) {
    const end = Math.min(offset + BLOCK, data.length);
    for (let index = offset; index < end; index++) {
      first += data[index] ?? 0;
      second += first;
    }
    first %= 65_521;
    second %= 65_521;
  }
  return second * 65_536 + first;
};

/** Returns the Adler-32 checksum of the input bytes. */
export const adler32 = (data: Uint8Array): number => updateAdler32(1, data);
