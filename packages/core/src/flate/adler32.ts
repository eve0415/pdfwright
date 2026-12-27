import { borrowBytes } from '../bytes/fixedBytes.ts';

// RFC 1950, 2.2 and 9 define Adler-32 as two sums modulo 65521, initialized to 1 and 0.
// The modulo can wait until the sums would overflow: zlib's adler32.c reduces every NMAX = 5552 bytes, the largest n with 255n(n+1)/2 + (n+1)(65521 − 1) ≤ 2^32 − 1, the second sum's largest value after n bytes of 255.
// With 2^31 − 1 in place of 2^32 − 1 the largest n is 3854, so the sums stay within signed 32-bit integers, which engines keep in integer registers rather than as doubles.
// Round down to a whole number of 64-byte groups.
const BLOCK = 3840;

/** Continues an Adler-32 checksum over more data; the checksum of no data is 1. */
export const updateAdler32 = (checksum: number, data: Uint8Array): number => {
  let first = checksum % 65_536;
  let second = Math.floor(checksum / 65_536);
  const view = data.length >= 64 ? new DataView(data.buffer, data.byteOffset, data.byteLength) : undefined;
  let index = 0;
  while (index < data.length) {
    const end = Math.min(index + BLOCK, data.length);
    while (view !== undefined && index + 64 <= end) {
      // Accumulate the four byte columns of 16 words in two pairs of 16-bit lanes, low lane first.
      // Each earlier word contributes four more times to the second sum for each word that follows it.
      // Each lane of prior is at most 2 * 255 * (0 + ... + 15) = 61,200, so no carry can cross lanes.
      const stop = index + 64;
      let even = 0;
      let odd = 0;
      let prior = 0;
      while (index < stop) {
        const word = view.getUint32(index, true);
        prior = (prior + even + odd) | 0;
        even += word & 0x00_ff_00_ff;
        odd += (word >>> 8) & 0x00_ff_00_ff;
        index += 4;
      }
      // Within its own word each byte contributes 4, 3, 2 or 1 times respectively.
      const sum = even + odd;
      second += 64 * first + 4 * ((prior & 65_535) + (prior >>> 16)) + 4 * (even & 65_535) + 3 * (odd & 65_535) + 2 * (even >>> 16) + (odd >>> 16);
      first += (sum & 65_535) + (sum >>> 16);
    }
    for (; index < end; index++) {
      first += data[index] ?? 0;
      second += first;
    }
    first %= 65_521;
    second %= 65_521;
  }
  return second * 65_536 + first;
};

/** Returns the Adler-32 checksum of the input bytes. A value that is not a Uint8Array or Uint8ClampedArray throws InvalidArgumentError with reason `invalid-stream-data`. */
export const adler32 = (data: Uint8Array): number => updateAdler32(1, borrowBytes(data));
