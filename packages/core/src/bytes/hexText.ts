const PAIRS: ReadonlyArray<string> = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));

const CHUNK = 4096;

/** The bytes as lowercase hexadecimal, two digits a byte. Each chunk is joined to one flat string, so that a long text is not kept as a chain of its pairs. */
export const hexText = (bytes: Uint8Array): string => {
  const chunks: Array<string> = [];
  for (let start = 0; start < bytes.length; start += CHUNK) {
    let text = '';
    for (const byte of bytes.subarray(start, start + CHUNK)) {
      text += PAIRS[byte] ?? '';
    }
    chunks.push(text);
  }
  return chunks.join('');
};
