import { vi } from 'vitest';

// The most characters of a string V8 hashes; it hashes a longer one by its length alone.
const HASHED = 16_383;

/** The lengths of the strings longer than 16,383 characters that `run` stored in or looked up in a Map or Set through its methods. */
export const unhashedKeys = (run: () => void): ReadonlyArray<number> => {
  const spies = [
    vi.spyOn(Map.prototype, 'get'),
    vi.spyOn(Map.prototype, 'has'),
    vi.spyOn(Map.prototype, 'set'),
    vi.spyOn(Map.prototype, 'delete'),
    vi.spyOn(Set.prototype, 'has'),
    vi.spyOn(Set.prototype, 'add'),
    vi.spyOn(Set.prototype, 'delete'),
  ];
  try {
    run();
    return spies.flatMap(({ mock }) => mock.calls.map(([key]) => (typeof key === 'string' ? key.length : 0))).filter(length => length > HASHED);
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
};
