import { decompress } from 'fzstd';

/** Decodes a frame with fzstd, a development dependency, whose second argument is an output buffer rather than the limit the reader gives. */
export const decodeZstandard = (frame: Uint8Array): Uint8Array => decompress(frame);
