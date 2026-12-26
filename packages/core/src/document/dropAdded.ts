/** Notes the size of a map or set that entries are only added to, which keeps them in the order they were added; the function returned removes the entries added since. */
export const dropAdded = <Key>(entries: { readonly size: number; keys: () => Iterable<Key>; delete: (key: Key) => boolean }): (() => void) => {
  const { size } = entries;
  return () => {
    if (entries.size > size) {
      for (const key of [...entries.keys()].slice(size)) {
        entries.delete(key);
      }
    }
  };
};
