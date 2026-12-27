import { ParseError } from '../../error/parseError.ts';
import { latin1 } from '../../object/objectValues.ts';

import { sfntReader } from './sfnt.ts';

// The OpenType specification's post chapter, "Macintosh standard order glyph names": the 258 names a version 1.0 table gives glyphs 0 to 257, and which a version 2.0 table names by an index below 258.
const MAC_NAMES = `.notdef .null nonmarkingreturn space exclam quotedbl numbersign dollar percent ampersand
quotesingle parenleft parenright asterisk plus comma hyphen period slash zero
one two three four five six seven eight nine colon
semicolon less equal greater question at A B C D
E F G H I J K L M N
O P Q R S T U V W X
Y Z bracketleft backslash bracketright asciicircum underscore grave a b
c d e f g h i j k l
m n o p q r s t u v
w x y z braceleft bar braceright asciitilde Adieresis Aring
Ccedilla Eacute Ntilde Odieresis Udieresis aacute agrave acircumflex adieresis atilde
aring ccedilla eacute egrave ecircumflex edieresis iacute igrave icircumflex idieresis
ntilde oacute ograve ocircumflex odieresis otilde uacute ugrave ucircumflex udieresis
dagger degree cent sterling section bullet paragraph germandbls registered copyright
trademark acute dieresis notequal AE Oslash infinity plusminus lessequal greaterequal
yen mu partialdiff summation product pi integral ordfeminine ordmasculine Omega
ae oslash questiondown exclamdown logicalnot radical florin approxequal Delta guillemotleft
guillemotright ellipsis nonbreakingspace Agrave Atilde Otilde OE oe endash emdash
quotedblleft quotedblright quoteleft quoteright divide lozenge ydieresis Ydieresis fraction currency
guilsinglleft guilsinglright fi fl daggerdbl periodcentered quotesinglbase quotedblbase perthousand Acircumflex
Ecircumflex Aacute Edieresis Egrave Iacute Icircumflex Idieresis Igrave Oacute Ocircumflex
apple Ograve Uacute Ucircumflex Ugrave dotlessi circumflex tilde macron breve
dotaccent ring cedilla hungarumlaut ogonek caron Lslash lslash Scaron scaron
Zcaron zcaron brokenbar Eth eth Yacute yacute Thorn thorn minus
multiply onesuperior twosuperior threesuperior onehalf onequarter threequarters franc Gbreve gbreve
Idotaccent Scedilla scedilla Cacute cacute Ccaron ccaron dcroat`;

/** The Macintosh standard order glyph names by index, ten to a source line. */
export const MAC_GLYPH_NAMES: ReadonlyArray<string> = MAC_NAMES.split(/\s+/u);

/**
 * The glyph index each glyph name of a `post` table names, the first glyph winning when two share a name, for a program of `glyphCount` glyphs (the OpenType specification's post chapter): version 1.0 names glyphs 0 to 257 in Macintosh standard order, version 2.0 gives each glyph an index into that order or, from 258 on, into the Pascal strings that follow, and version 2.5 gives each glyph a signed offset into that order. Version 3.0 and any other version name no glyph.
 * A glyph whose index names no string, or one the table does not hold whole, or whose offset leaves the standard order, has no name here, and the other glyphs keep theirs. A table too short for its header or for the indexes or offsets its count calls for throws ParseError with the offset in the table.
 * The work is two reads of each index, one of the length of each string up to the last one a glyph names, and one of each string that names a glyph; it holds 4 bytes for each of those strings and the map.
 */
export const readPostNames = (table: Uint8Array, glyphCount: number): ReadonlyMap<string, number> => {
  const read = sfntReader(table);
  const version = read.u32(0);
  const names = new Map<string, number>();
  const name = (text: string, glyph: number): void => {
    if (!names.has(text)) {
      names.set(text, glyph);
    }
  };
  if (version === 0x00_01_00_00) {
    for (let glyph = 0; glyph < Math.min(glyphCount, MAC_GLYPH_NAMES.length); glyph++) {
      name(MAC_GLYPH_NAMES[glyph] ?? '', glyph);
    }
    return names;
  }
  if (version === 0x00_02_50_00) {
    const count = Math.min(read.u16(32), glyphCount);
    for (let glyph = 0; glyph < count; glyph++) {
      const offset = read.u8(34 + glyph);
      const index = glyph + (offset >= 128 ? offset - 256 : offset);
      const text = MAC_GLYPH_NAMES[index];
      if (text !== undefined) {
        name(text, glyph);
      }
    }
    return names;
  }
  if (version !== 0x00_02_00_00) {
    return names;
  }
  const declared = read.u16(32);
  const indexes = 34;
  const stringsAt = indexes + 2 * declared;
  if (stringsAt > table.length) {
    throw new ParseError('the post glyph name indexes run past the end of the table', indexes, 'font-truncated');
  }
  const count = Math.min(declared, glyphCount);
  // The strings up to the last one a glyph names, at most 65,278, since the strings are found only by reading each before it and a table can hold any number that no glyph names.
  let strings = 0;
  for (let glyph = 0; glyph < count; glyph++) {
    strings = Math.max(strings, read.u16(indexes + 2 * glyph) + 1 - MAC_GLYPH_NAMES.length);
  }
  // Where the length byte of each of them is, 0 for the first one the table does not hold whole and for every one after it, which cannot be found.
  const starts = new Uint32Array(strings);
  for (let string = 0, at = stringsAt; string < strings && at < table.length; string++) {
    const end = at + 1 + read.u8(at);
    if (end > table.length) {
      break;
    }
    starts[string] = at;
    at = end;
  }
  for (let glyph = 0; glyph < count; glyph++) {
    const index = read.u16(indexes + 2 * glyph);
    const standard = MAC_GLYPH_NAMES[index];
    if (standard !== undefined) {
      name(standard, glyph);
      continue;
    }
    const string = index - MAC_GLYPH_NAMES.length;
    const start = starts[string] ?? 0;
    if (start !== 0) {
      name(latin1(table.subarray(start + 1, start + 1 + read.u8(start))), glyph);
      // The first glyph that names a string has its name, so the string is not read for another.
      starts[string] = 0;
    }
  }
  return names;
};
