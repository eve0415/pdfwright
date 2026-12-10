/** The most UTF-16 code units of a detail a kept load or inspection warning holds. */
export const MAX_KEPT_DETAIL = 512;

// The code units of `text` from `start` to `end`.
const codeUnits = (text: string, start: number, end: number): Array<number> =>
  Array.from({ length: Math.max(end - start, 0) }, (_, index) => text.charCodeAt(start + index));

/** The code units of `text` from `start` to `end` as one new string, since a slice of a string can keep the whole string alive. */
export const copiedText = (text: string, start: number, end: number): string => String.fromCharCode(...codeUnits(text, start, end));

/** `detail` as a kept warning holds it: whole when it has at most MAX_KEPT_DETAIL code units, and otherwise copied up to a character boundary before the last of them and ended with `…`. */
export const cutDetail = (detail: string): string => {
  if (detail.length <= MAX_KEPT_DETAIL) {
    return detail;
  }
  const last = detail.charCodeAt(MAX_KEPT_DETAIL - 2);
  // A high surrogate opens a pair that the cut would split.
  const length = last >= 0xd8_00 && last <= 0xdb_ff ? MAX_KEPT_DETAIL - 2 : MAX_KEPT_DETAIL - 1;
  return String.fromCharCode(...codeUnits(detail, 0, length), 0x20_26);
};

/** The detail of the `warnings-truncated` warning that ends a list keeping only its first `kept` warnings and counts `dropped` more. */
export const truncatedDetail = (dropped: number, kept: number): string => `${String(dropped)} further warnings were not kept past the first ${String(kept)}`;
