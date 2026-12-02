/** Width of the optional Frame_Content_Size field (RFC 8878, 3.1.1.1.1). */
export const contentSizeFieldSize = (descriptor: number): number => {
  const flag = descriptor >> 6;
  return flag > 0 ? 2 ** flag : (descriptor & 0x20) !== 0 ? 1 : 0;
};

/** Reads a present Frame_Content_Size field, or returns undefined if it is truncated (RFC 8878, 3.1.1.1.4). */
export const readFrameContentSize = (frame: Uint8Array, position: number, size: number): bigint | undefined => {
  let value = size === 2 ? 256n : 0n;
  for (let index = 0; index < size; index++) {
    const byte = frame[position + index];
    if (byte === undefined) {
      return undefined;
    }
    value += BigInt(byte) << BigInt(index * 8);
  }
  return value;
};
