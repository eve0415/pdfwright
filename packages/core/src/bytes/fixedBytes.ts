import type { WorkMeter } from '../error/workBudget.ts';

/** `bytes` itself when its memory is a fixed-length ArrayBuffer, which no resize moves and no other thread writes; otherwise a copy of its current bytes in one. */
export const fixedBytes = (bytes: Uint8Array, meter?: Pick<WorkMeter, 'charge'>): Uint8Array => {
  const { buffer } = bytes;
  if (Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' && !('resizable' in buffer && buffer.resizable)) {
    return bytes;
  }
  const length = bytes.byteLength;
  meter?.charge(length);
  return new Uint8Array(new Uint8Array(buffer, bytes.byteOffset, length));
};
