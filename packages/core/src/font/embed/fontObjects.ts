import type { FontObjects } from '../../document/fontRecord.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { TrueTypeOutlineInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { deflateZlib } from '../../flate/deflate.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReal, pdfReference } from '../../object/pdfObject.ts';

import { cidWidths } from './cidWidths.ts';
import { baseFontName, subsetTag } from './fontNames.ts';
import { createGlyphCheck, glyphClosure, glyphLocations } from './glyphClosure.ts';
import { subsetProgram, wholeProgram } from './subsetProgram.ts';
import { toUnicodeCMap } from './toUnicodeCMap.ts';

/** The units a font has shown, by CID − 1: each unit's text and the glyph that shows it. */
export interface ShownUnits {
  readonly texts: ReadonlyArray<string>;
  readonly glyphs: Uint16Array;
  readonly positionedMarks: boolean;
}

/** Validates a font's glyphs and builds its PDF objects. */
export interface FontProgram {
  /** The number of consecutive objects, including the Type 0 font at the first number. */
  readonly objectCount: number;
  readonly checkGlyphs: (glyphs: Iterable<number>) => void;
  readonly build: (units: ShownUnits, firstNumber: number, taken: ReadonlySet<string>, fractionDigits: number) => FontObjects;
}

// ISO 32000-1:2008, 9.8.2, Table 123: FixedPitch is bit 1, Symbolic bit 3 and Italic bit 7. Nonsymbolic needs "the standard names for those glyphs", and a subset program has no post table to name them, so the font is Symbolic; its codes are CIDs of the Adobe-Identity-0 collection in any case.
const FIXED_PITCH = 1;
const SYMBOLIC = 4;
const ITALIC = 64;

const dictionary = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>): PdfDictionaryEntries =>
  new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value] as const));

const reference = (number: number): PdfDirectObject => pdfReference(number, 0);

// ISO 32000-1:2008, 7.4.4: FlateDecode for zlib data.
const flateStream = (data: Uint8Array, entries: ReadonlyArray<readonly [string, PdfDirectObject]> = []): PdfObject => ({
  kind: 'stream',
  dictionary: dictionary([...entries, ['Filter', pdfName('FlateDecode')]]),
  data: deflateZlib(data),
});

// The yMax in a glyph's header (OpenType glyf), or undefined for an empty glyph.
const glyphTop = (internals: TrueTypeOutlineInternals, glyph: number): number | undefined => {
  const glyf = internals.tables.get('glyf');
  const locations = glyphLocations(internals);
  const start = locations.start(glyph);
  if (glyf === undefined || locations.end(glyph) - start < 10) {
    return undefined;
  }
  return new DataView(glyf.buffer, glyf.byteOffset, glyf.byteLength).getInt16(start + 8);
};

// ISO 32000-1:2008, Table 122 requires StemV, which TrueType does not store: from usWeightClass as dvipdfmx and ReportLab estimate it, 88 at weight 400, or 80 without OS/2.
const stemV = (weightClass: number | undefined): number => (weightClass === undefined ? 80 : Math.round(50 + (weightClass / 65) ** 2));

/**
 * The six objects of a Type 0 font with Identity-H encoding and one CIDFontType2 descendant (ISO 32000-1:2008, 9.7), whose CID c shows units[c − 1]: the Type 0 font (Table 121), the CIDFont (Table 117) with Adobe-Identity-0 as its CIDSystemInfo (Table 116), the font descriptor (Tables 122 and 123), the TrueType program as FontFile2 (Tables 126 and 127), the ToUnicode CMap (9.10.3) and the CIDToGIDMap stream (9.7.4.2).
 * Metrics are in glyph space, 1000 units to the em. The program holds the glyph closure of the units under their original glyph IDs and carries a subset tag (9.6.4) that `taken` does not hold, unless the font's fsType forbids subsetting, when the whole font is embedded without its cmap and without a tag.
 */
const fontObjects = (
  font: OpenTypeFont,
  internals: TrueTypeOutlineInternals,
  units: ShownUnits,
  firstNumber: number,
  taken: ReadonlySet<string>,
  fractionDigits: number,
): FontObjects => {
  const cidFontNumber = firstNumber + 1;
  const descriptorNumber = firstNumber + 2;
  const programNumber = firstNumber + 3;
  const toUnicodeNumber = firstNumber + 4;
  const mapNumber = firstNumber + 5;
  const whole = font.embedding?.noSubsetting === true;
  const program = whole ? wholeProgram(internals) : subsetProgram(internals, font.glyphCount, glyphClosure(internals, font.glyphCount, units.glyphs));
  const name = baseFontName(font.postScriptName, font.familyName);
  const tag = whole ? undefined : subsetTag(program, name, taken);
  const fontName = pdfName(tag === undefined ? name : `${tag}+${name}`);
  const scale = 1000 / font.unitsPerEm;
  const scaled = (value: number): PdfDirectObject => pdfReal(value * scale);
  const { defaultWidth, widths } = cidWidths(
    Array.from(units.glyphs, glyph => font.advanceWidth(glyph) * scale),
    fractionDigits,
    units.positionedMarks,
  );
  // ISO 32000-1:2008, 9.7.4.2, Table 117: a stream CIDToGIDMap holds the glyph index of CID c in bytes 2c and 2c + 1, high byte first; CID 0 maps to glyph 0.
  const map = new Uint8Array(2 * (units.glyphs.length + 1));
  for (const [index, glyph] of units.glyphs.entries()) {
    map[2 * index + 2] = glyph >> 8;
    map[2 * index + 3] = glyph & 0xff;
  }
  const italicAngle = font.italicAngle ?? 0;
  const capitalH = font.glyphId(0x48);
  const capHeight = font.capHeight ?? (capitalH === 0 ? undefined : glyphTop(internals, capitalH)) ?? font.ascent;
  const flags = SYMBOLIC | (font.isFixedPitch === true ? FIXED_PITCH : 0) | (italicAngle === 0 ? 0 : ITALIC);
  const cidFont: Array<readonly [string, PdfDirectObject]> = [
    ['Type', pdfName('Font')],
    ['Subtype', pdfName('CIDFontType2')],
    ['BaseFont', fontName],
    [
      'CIDSystemInfo',
      pdfDictionary(
        dictionary([
          ['Registry', pdfLiteralString('Adobe')],
          ['Ordering', pdfLiteralString('Identity')],
          ['Supplement', pdfInteger(0)],
        ]),
      ),
    ],
    ['FontDescriptor', reference(descriptorNumber)],
    ['DW', pdfInteger(defaultWidth)],
  ];
  if (widths.length > 0) {
    cidFont.push(['W', pdfArray(widths)]);
  }
  cidFont.push(['CIDToGIDMap', reference(mapNumber)]);
  return {
    tag,
    objects: [
      pdfDictionary(
        dictionary([
          ['Type', pdfName('Font')],
          ['Subtype', pdfName('Type0')],
          ['BaseFont', fontName],
          ['Encoding', pdfName('Identity-H')],
          ['DescendantFonts', pdfArray([reference(cidFontNumber)])],
          ['ToUnicode', reference(toUnicodeNumber)],
        ]),
      ),
      pdfDictionary(dictionary(cidFont)),
      pdfDictionary(
        dictionary([
          ['Type', pdfName('FontDescriptor')],
          ['FontName', fontName],
          ['Flags', pdfInteger(flags)],
          ['FontBBox', pdfArray(font.bbox.map(value => scaled(value)))],
          // Without post, a font states no italic angle, and 0 is upright. Ascent and Descent are the font's line metrics, as most writers give them, rather than the glyph extremes Table 122 describes, which the FontBBox gives.
          ['ItalicAngle', pdfReal(italicAngle)],
          ['Ascent', scaled(font.ascent)],
          ['Descent', scaled(font.descent)],
          ['CapHeight', scaled(capHeight)],
          ['StemV', pdfInteger(stemV(font.weightClass))],
          ['FontFile2', reference(programNumber)],
        ]),
      ),
      // Table 127: Length1 is the length of the program before the filter is applied.
      flateStream(program, [['Length1', pdfInteger(program.length)]]),
      flateStream(toUnicodeCMap(units.texts)),
      flateStream(map),
    ],
  };
};

export const trueTypeFontProgram = (font: OpenTypeFont, internals: TrueTypeOutlineInternals): FontProgram => ({
  objectCount: 6,
  checkGlyphs: createGlyphCheck(internals, font.glyphCount),
  build: (units, firstNumber, taken, fractionDigits) => fontObjects(font, internals, units, firstNumber, taken, fractionDigits),
});
