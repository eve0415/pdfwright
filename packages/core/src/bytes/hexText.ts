const PAIRS: ReadonlyArray<string> = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

const CHUNK = 4096;

const pairsOf = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += PAIRS[byte] ?? '';
  }
  return text;
};

/** The bytes as lowercase hexadecimal, two digits a byte. Text of more than one chunk is joined to one flat string, so that a long text is not kept as a chain of its pairs. */
export const hexText = (bytes: Uint8Array): string => {
  if (bytes.length <= CHUNK) {
    return pairsOf(bytes);
  }
  const chunks: Array<string> = [];
  for (let start = 0; start < bytes.length; start += CHUNK) {
    chunks.push(pairsOf(bytes.subarray(start, start + CHUNK)));
  }
  return chunks.join('');
};
