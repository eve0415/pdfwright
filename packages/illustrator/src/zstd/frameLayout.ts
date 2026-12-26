/** Maximum block size in bytes (RFC 8878, 3.1.1.2.4). */
export const MAX_BLOCK_SIZE: number = 128 * 1024;

/** The magic number of an ordinary frame, in file order (RFC 8878, 3.1.1). */
export const FRAME_MAGIC: ReadonlyArray<number> = [0x28, 0xb5, 0x2f, 0xfd];

/** The Window_Descriptor of a 2 MiB window (RFC 8878, 3.1.1.1.2), the smallest window this package's frames declare. */
export const WINDOW_DESCRIPTOR: number = 0x58;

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

/** Returns the end of the last block, or the reason the blocks could not be walked. */
export const walkFrameBlocks = (
  frame: Uint8Array,
  start: number,
): number | 'truncated Zstandard frame' | 'invalid Zstandard block' | 'truncated Zstandard block' => {
  let position = start;
  let last = false;
  while (!last) {
    // RFC 8878, 3.1.1.2: a three-byte header gives the block size, type and final-block bit.
    const first = frame[position];
    const second = frame[position + 1];
    const third = frame[position + 2];
    if (first === undefined || second === undefined || third === undefined) {
      return 'truncated Zstandard frame';
    }
    const header = first | (second << 8) | (third << 16);
    const type = (header >> 1) & 3;
    const size = header >>> 3;
    if (type === 3 || size > MAX_BLOCK_SIZE) {
      return 'invalid Zstandard block';
    }
    position += 3 + (type === 1 ? 1 : size);
    if (position > frame.length) {
      return 'truncated Zstandard block';
    }
    last = (header & 1) !== 0;
  }
  return position;
};
