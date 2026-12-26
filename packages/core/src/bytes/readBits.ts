/** The unsigned integer in the `bits` bits of `data` from bit `position`, the high bit of each byte first, for `bits` from 1 to 32; a bit past the end of `data` reads as 0. It reads each byte the field touches once. */
export const readBits = (data: Uint8Array, position: number, bits: number): number => {
  let value = 0;
  let at = position;
  for (let left = bits; left > 0;) {
    const offset = at % 8;
    const taken = Math.min(8 - offset, left);
    value = value * (1 << taken) + (((data[(at - offset) / 8] ?? 0) >> (8 - offset - taken)) & ((1 << taken) - 1));
    at += taken;
    left -= taken;
  }
  return value;
};

/** The largest value `bits` bits hold, 2^bits − 1, for `bits` from 1 to 32. */
export const largestValue = (bits: number): number => 0xff_ff_ff_ff >>> (32 - bits);
