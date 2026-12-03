import { IGNORABLE_RANGES, MARK_RANGES, NFC_RANGES } from './combiningClasses.ts';

const parseRanges = (data: string): ReadonlyArray<number> => data.split(/[;\n]/u).map(value => Number.parseInt(value, 16));
const marks = parseRanges(MARK_RANGES);
const ignorables = parseRanges(IGNORABLE_RANGES);
const nfc = parseRanges(NFC_RANGES);
const characters: Array<string> = [];
for (let index = 0; index < marks.length; index += 3) {
  const start = marks[index];
  const end = marks[index + 1];
  if (start !== undefined && end !== undefined) {
    characters.push(start === end ? String.fromCodePoint(start) : `${String.fromCodePoint(start)}-${String.fromCodePoint(end)}`);
  }
}

/** Finds a mark anywhere in a string, including variation selectors. */
export const markPattern: RegExp = new RegExp(`[${characters.join('')}]`, 'u');

const rangeValue = (ranges: ReadonlyArray<number>, codePoint: number): number => {
  let start = 0;
  let end = ranges.length / 3;
  while (start < end) {
    const middle = (start + end) >>> 1;
    const min = ranges[3 * middle] ?? 0;
    const max = ranges[3 * middle + 1] ?? 0;
    if (codePoint < min) {
      end = middle;
    } else if (codePoint > max) {
      start = middle + 1;
    } else {
      return ranges[3 * middle + 2] ?? 0;
    }
  }
  return 0;
};

/** Returns 0 for other characters, 1 for spacing marks, 2 for centred marks, 8 for Kana Voicing, 220 for Below and 230 for Above. */
export const markClass = (codePoint: number): number => rangeValue(marks, codePoint);

/** Whether the code point has Unicode's Default_Ignorable_Code_Point property. */
export const isDefaultIgnorable = (codePoint: number): boolean => rangeValue(ignorables, codePoint) !== 0;

/** Whether the code point was assigned by the shared Unicode version for NFC. */
export const hasStableNfc = (codePoint: number): boolean => rangeValue(nfc, codePoint) !== 0;
