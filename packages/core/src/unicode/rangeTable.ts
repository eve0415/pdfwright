/**
 * The lookup of a generated Unicode table: lines of `FIRST;LAST;VALUE`, or `FIRST;LAST` for a property a code point has or has not, the ends in hexadecimal and included, in increasing order without overlap.
 * It gives what `valueOf` makes of the VALUE of the range that holds a code point, the empty string where the line has none, and undefined for a code point in no range.
 * The table is read at the first lookup, with one call of `valueOf` for each line, so that importing a module does not read its table. Each lookup is a binary search.
 */
export const rangeTable = <Value>(table: string, valueOf: (field: string) => Value): ((codePoint: number) => Value | undefined) => {
  let ranges: { readonly firsts: ReadonlyArray<number>; readonly lasts: ReadonlyArray<number>; readonly values: ReadonlyArray<Value> } | undefined;
  const read = (): NonNullable<typeof ranges> => {
    const firsts: Array<number> = [];
    const lasts: Array<number> = [];
    const values: Array<Value> = [];
    for (const line of table.split('\n')) {
      const [first = '', last = '', field = ''] = line.split(';');
      firsts.push(Number.parseInt(first, 16));
      lasts.push(Number.parseInt(last, 16));
      values.push(valueOf(field));
    }
    return { firsts, lasts, values };
  };
  return codePoint => {
    const { firsts, lasts, values } = (ranges ??= read());
    let low = 0;
    let high = firsts.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (codePoint < (firsts[middle] ?? 0)) {
        high = middle - 1;
      } else if (codePoint > (lasts[middle] ?? 0)) {
        low = middle + 1;
      } else {
        return values[middle];
      }
    }
    return undefined;
  };
};
