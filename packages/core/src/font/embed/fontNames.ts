import type { PdfObject } from '../../object/pdfObject.ts';

import { allocateBytes } from '../../error/allocation.ts';
import { md5 } from '../../hash/md5.ts';
import { latin1 } from '../../object/objectValues.ts';

// The longest base name kept; the subset tag and its plus sign come before it.
const MAX_NAME_BYTES = 63;

// Printable ASCII from ! to ~, less the PDF delimiters ( ) < > [ ] { } / % (ISO 32000-1:2008, 7.2.2, Table 2), which a PostScript name cannot hold.
const keep = (text: string): string => {
  let kept = '';
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint >= 0x21 && codePoint <= 0x7e && !'()<>[]{}/%'.includes(character)) {
      kept += character;
    }
  }
  return kept.slice(0, MAX_NAME_BYTES);
};

/** The BaseFont name of an embedded font, before any subset tag: the PostScript name kept to printable ASCII other than the delimiters and cut to 63 bytes, else the family name likewise, else `Font`. */
export const baseFontName = (postScriptName: string | undefined, familyName: string | undefined): string => {
  for (const name of [postScriptName, familyName]) {
    const kept = name === undefined ? '' : keep(name);
    if (kept.length > 0) {
      return kept;
    }
  }
  return 'Font';
};

/** The subset tag of a font name, "a tag followed by a plus sign" of "exactly six uppercase letters" (ISO 32000-1:2008, 9.6.4), or undefined. */
export const subsetTagOf = (name: PdfObject | undefined): string | undefined => {
  if (name?.kind !== 'name' || name.bytes.length < 7 || name.bytes[6] !== 0x2b) {
    return undefined;
  }
  for (let index = 0; index < 6; index++) {
    const byte = name.bytes[index] ?? 0;
    if (byte < 0x41 || byte > 0x5a) {
      return undefined;
    }
  }
  return latin1(name.bytes.subarray(0, 6));
};

/** The tag after this one in base-26 order of its six uppercase letters, ZZZZZZ wrapping to AAAAAA. */
export const nextTag = (tag: string): string => {
  const letters = Array.from(tag, letter => (letter.codePointAt(0) ?? 0x41) - 0x41);
  for (let index = letters.length - 1; index >= 0; index--) {
    const letter = ((letters[index] ?? 0) + 1) % 26;
    letters[index] = letter;
    if (letter !== 0) {
      break;
    }
  }
  return String.fromCodePoint(...letters.map(letter => letter + 0x41));
};

/**
 * The subset tag of ISO 32000-1:2008, 9.6.4, "a tag followed by a plus sign … The tag shall consist of exactly six uppercase letters": 'A' plus each of the first six bytes modulo 26 of the MD5 of the subset program followed by the name.
 * The program decides the tag, so two subsets with other outlines or other glyphs get other tags, as 9.6.4 asks of "different subsets in the same PDF file", also against fonts a loaded file already holds, unless their digests happen to agree; equal programs get equal tags.
 * A tag in `taken` moves to the next tag in base-26 order that is not.
 */
export const subsetTag = (program: Uint8Array, name: string, taken: ReadonlySet<string>): string => {
  const nameBytes = new TextEncoder().encode(name);
  const input = allocateBytes(program.length + nameBytes.length, 'a font program and its name');
  input.set(program);
  input.set(nameBytes, program.length);
  let tag = String.fromCodePoint(...[...md5(input).subarray(0, 6)].map(byte => 0x41 + (byte % 26)));
  while (taken.has(tag)) {
    tag = nextTag(tag);
  }
  return tag;
};
