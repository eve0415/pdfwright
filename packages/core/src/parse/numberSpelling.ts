/** The most characters of a number that every renderer reads alike in an object or a content stream: an eighth of the 256 characters at which Ghostscript 10.05.1 and MuPDF 1.25.1 cut a number. */
export const REGULAR_NUMBER_LENGTH = 32;

// The characters of a number in a type 4 program that Ghostscript 10.05.1 reads: it fails to read an integer of more, and reads a real as its first 16 characters, failing where its period is not among the first 17.
const CALCULATOR_CHARACTERS = 16;

/** The characters of a word, as a string gives them. */
export interface Characters {
  readonly length: number;
  charCodeAt(index: number): number;
}

const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39;

/** Whether a word is a minus sign or none, digits and a period or none, with at least one digit, reading each character once. */
export const isPlainDecimal = (word: Characters): boolean => {
  let index = word.charCodeAt(0) === 0x2d ? 1 : 0;
  let digits = 0;
  let periods = 0;
  for (; index < word.length; index++) {
    const code = word.charCodeAt(index);
    if (isDigit(code)) {
      digits++;
    } else if (code === 0x2e && periods === 0) {
      periods++;
    } else {
      return false;
    }
  }
  return digits > 0;
};

/**
 * The value every renderer reads a number of a type 4 program as, or undefined for a word that is no plain decimal or that Ghostscript 10.05.1 reads otherwise than its value.
 * A plain decimal has a minus sign or none, digits, and a period or none, as ISO 32000-1:2008, 7.3.3 writes numbers but for the plus sign, which the renderers do not all read.
 * Ghostscript reads the first 16 characters of a number: an integer of more is refused, and a real is admitted where its period is among its first 17 characters and the characters dropped cannot change it, either because the value is the same without them, or because it is no single-precision number and rounds to the same one.
 */
export const calculatorNumber = (word: string): number | undefined => {
  if (!isPlainDecimal(word)) {
    return undefined;
  }
  const value = Number(word);
  if (word.length <= CALCULATOR_CHARACTERS) {
    return value;
  }
  const period = word.indexOf('.');
  if (period === -1 || period > CALCULATOR_CHARACTERS) {
    return undefined;
  }
  const read = Number(word.slice(0, CALCULATOR_CHARACTERS));
  return read === value || (Math.fround(value) !== value && Math.fround(read) === Math.fround(value)) ? value : undefined;
};
