import { rangeTable } from '../../unicode/rangeTable.ts';

import { IGNORABLE_RANGES, MARK_RANGES, NFC_RANGES } from './combiningClasses.ts';

const markClasses = rangeTable(MARK_RANGES, field => Number.parseInt(field, 16));
const ignorables = rangeTable(IGNORABLE_RANGES, () => true);
const nfc = rangeTable(NFC_RANGES, () => true);

let pattern: RegExp | undefined;

/** The pattern that finds a mark anywhere in a string, including variation selectors. It is built at the first call, so that importing the package does not read the marks. */
export const markPattern = (): RegExp =>
  (pattern ??= new RegExp(
    `[${MARK_RANGES.split('\n')
      .map(line => {
        const [first = '', last = ''] = line.split(';');
        return String.raw`\u{${first}}-\u{${last}}`;
      })
      .join('')}]`,
    'u',
  ));

/** Returns 0 for other characters, 1 for spacing marks, 2 for centred marks, 8 for Kana Voicing, 220 for Below and 230 for Above. */
export const markClass = (codePoint: number): number => markClasses(codePoint) ?? 0;

/** Whether the code point has Unicode's Default_Ignorable_Code_Point property. */
export const isDefaultIgnorable = (codePoint: number): boolean => ignorables(codePoint) === true;

/** Whether the code point was assigned by the shared Unicode version for NFC. */
export const hasStableNfc = (codePoint: number): boolean => nfc(codePoint) === true;
