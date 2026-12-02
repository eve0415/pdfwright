import { vi } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';

/** The bytes that Uint8Array.prototype.indexOf reads looking for `byte` while `run` runs, from where each call starts up to the byte it finds or the end of the array: a count of the work of byte searches that does not depend on time. */
export const searchedBytes = (byte: number, run: () => void): number => {
  const search = vi.spyOn(Uint8Array.prototype, 'indexOf');
  try {
    run();
    let searched = 0;
    for (const [index, [wanted, from]] of search.mock.calls.entries()) {
      const found: unknown = search.mock.results[index]?.value;
      const bytes: unknown = search.mock.contexts[index];
      const end = typeof found === 'number' && found >= 0 ? found + 1 : isUint8Array(bytes) ? bytes.length : 0;
      searched += wanted === byte ? end - Math.max(from ?? 0, 0) : 0;
    }
    return searched;
  } finally {
    search.mockRestore();
  }
};
