/** `bytes` itself when its memory is a fixed-length ArrayBuffer, which no resize moves and no other thread writes; otherwise a copy of its current bytes in one. */
export const fixedBytes = (bytes: Uint8Array): Uint8Array => {
  const { buffer } = bytes;
  return Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' && !('resizable' in buffer && buffer.resizable) ? bytes : bytes.slice();
};
