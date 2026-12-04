import type { FontNumbers, FontObjects, WritingMode } from '../../document/fontRecord.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { CffGlyphWalks } from '../cff/charstring.ts';
import type { CffOutlineInternals, TrueTypeOutlineInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { TrueTypeGlyphBounds } from '../trueType/glyphBounds.ts';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { formatNumber } from '../../number/formatNumber.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReal, pdfReference } from '../../object/pdfObject.ts';
import { MAX_CFF_SUBSET_CODES, cffSubset } from '../cff/cffSubset.ts';
import { objectAt } from '../cff/cffTable.ts';
import { cffGlyphWalks } from '../cff/charstring.ts';
import { glyphBoxes } from '../trueType/glyphBounds.ts';

import { cidVerticalMetrics, cidWidths } from './cidWidths.ts';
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
  /** The number of objects in the font's block, a Type 0 font at its first number included. */
  readonly objectCount: number;
  /** The most character codes after CID 0 the program can show. */
  readonly maxCodes: number;
  /** For a program that holds a copy of a glyph for each code that shows it: the bytes that copy takes, CID 0's included, and the most all copies may take. */
  readonly copies: { readonly bytes: (glyph: number) => number; readonly limit: number } | undefined;
  readonly checkGlyphs: (glyphs: Iterable<number>) => void;
  /** The ink bounds of a glyph in ems, which `marks: 'place'` positions marks by, or undefined for a font whose bounds cannot be read. */
  readonly glyphBounds: TrueTypeGlyphBounds['bounds'] | undefined;
  readonly build: (units: ShownUnits, numbers: FontNumbers, taken: ReadonlySet<string>, fractionDigits: number) => FontObjects;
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

// The widest StemV taken from a font, in glyph space: a vertical stem no wider than the em. The weight estimate above stays under 300 for every usWeightClass up to 1,000.
const MAX_STEM_V = 1000;

const STD_VW = 11;

/**
 * The StemV each Font DICT's StdVW gives (Adobe Technical Note #5176, Table 23), in glyph space, or undefined where the Private DICT has none or it rounds to a value outside 0 to MAX_STEM_V, such as a negative width or one past the range of a PDF integer, which the weight estimate replaces.
 * A Private DICT's numbers are read as doubles, so this is checked when the font is embedded, and a build has nothing left to refuse.
 */
const stemVs = (internals: CffOutlineInternals, unitsPerEm: number): ReadonlyArray<number | undefined> =>
  internals.cff.fontDicts.map(dict => {
    const stdVW = dict.privateDict.operators.get(STD_VW)?.operands[0];
    const scaled = stdVW === undefined ? Number.NaN : Math.round((stdVW * 1000) / unitsPerEm);
    return scaled >= 0 && scaled <= MAX_STEM_V ? scaled + 0 : undefined;
  });

/** What distinguishes the descendant of one outline format: its subtype, the program's name, tag and stream, the descriptor's key for it, CapHeight and StemV, and any entries after `W`. */
interface Descendant {
  readonly subtype: 'CIDFontType0' | 'CIDFontType2';
  readonly name: string;
  readonly tag: string | undefined;
  readonly programKey: 'FontFile2' | 'FontFile3';
  readonly program: PdfObject;
  readonly capHeight: number;
  readonly stemV: number;
  readonly entries: ReadonlyArray<readonly [string, PdfDirectObject]>;
  readonly objects: ReadonlyArray<PdfObject>;
}

// ISO 32000-1:2008, 9.7.5.2, Table 118: Identity-H and Identity-V map two-byte codes to equal CIDs, horizontally and vertically.
const CMAP_NAMES: Readonly<Record<WritingMode, string>> = { horizontal: 'Identity-H', vertical: 'Identity-V' };

/**
 * The objects of Type 0 fonts with Identity-H or Identity-V encoding over one CIDFont descendant (ISO 32000-1:2008, 9.7), whose CID c shows units[c − 1]: the block of the Type 0 font of the writing mode numbered first (Table 121), the CIDFont (Table 117) with Adobe-Identity-0 as its CIDSystemInfo (Table 116), the font descriptor (Tables 122 and 123), the program, the ToUnicode CMap (9.10.3) and the descendant's further objects, then the other mode's Type 0 font when both are numbered. Both Type 0 fonts name the one CIDFont and ToUnicode CMap.
 * Metrics are in glyph space, 1000 units to the em. A CIDFont under an Identity-V font has DW2 and W2 from the font's `vmtx` advance heights and vertical origins (9.7.4.3), and then its W is written at fractionDigits whatever precision the save writes reals at, as DW2 and W2 are, so that drawGlyphs can place glyphs by the position vectors a reader takes from them.
 */
const compositeObjects = (font: OpenTypeFont, units: ShownUnits, numbers: FontNumbers, fractionDigits: number, descendant: Descendant): FontObjects => {
  const { tag, name } = descendant;
  const { first } = numbers;
  const vertical = numbers.vertical !== undefined;
  const fontName = tag === undefined ? name : `${tag}+${name}`;
  const scale = 1000 / font.unitsPerEm;
  const scaled = (value: number): PdfDirectObject => pdfReal(value * scale);
  const advances = Array.from(units.glyphs, glyph => font.advanceWidth(glyph) * scale);
  const { defaultWidth, widths } = cidWidths(advances, fractionDigits, units.positionedMarks || vertical);
  const italicAngle = font.italicAngle ?? 0;
  const flags = SYMBOLIC | (font.isFixedPitch === true ? FIXED_PITCH : 0) | (italicAngle === 0 ? 0 : ITALIC);
  const cidFont: Array<readonly [string, PdfDirectObject]> = [
    ['Type', pdfName('Font')],
    ['Subtype', pdfName(descendant.subtype)],
    ['BaseFont', pdfName(fontName)],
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
    ['FontDescriptor', reference(first + 2)],
    ['DW', pdfInteger(defaultWidth)],
  ];
  if (widths.length > 0) {
    cidFont.push(['W', pdfArray(widths)]);
  }
  if (vertical) {
    // 9.7.4.3: w1y is the vertical displacement, downward, and vy the vertical origin above the horizontal one; vmtx gives the advance height and the origin in font units.
    const verticals = Array.from(units.glyphs, glyph => {
      const metrics = font.verticalMetrics(glyph);
      return { w1: -(metrics?.advanceHeight ?? 1000 / scale) * scale, vy: (metrics?.originY ?? 880 / scale) * scale };
    });
    const { defaultVertical, verticals: entries } = cidVerticalMetrics(
      verticals,
      advances.map(width => Number(formatNumber(width, fractionDigits))),
      fractionDigits,
    );
    cidFont.push(['DW2', defaultVertical]);
    if (entries.length > 0) {
      cidFont.push(['W2', pdfArray(entries)]);
    }
  }
  cidFont.push(...descendant.entries);
  const type0 = (mode: WritingMode): PdfObject => {
    const cmap = CMAP_NAMES[mode];
    return pdfDictionary(
      dictionary([
        ['Type', pdfName('Font')],
        ['Subtype', pdfName('Type0')],
        // Table 121: for a CIDFontType0 descendant, BaseFont "should be the concatenation of the CIDFont's BaseFont name, a hyphen, and the CMap name"; a CIDFontType2 font's name is the descendant's.
        ['BaseFont', pdfName(descendant.subtype === 'CIDFontType0' ? `${fontName}-${cmap}` : fontName)],
        ['Encoding', pdfName(cmap)],
        ['DescendantFonts', pdfArray([reference(first + 1)])],
        ['ToUnicode', reference(first + 4)],
      ]),
    );
  };
  const firstMode: WritingMode = numbers.horizontal === first ? 'horizontal' : 'vertical';
  const secondMode: WritingMode = firstMode === 'horizontal' ? 'vertical' : 'horizontal';
  const secondNumber = numbers[secondMode];
  return {
    tag,
    objects: [
      type0(firstMode),
      pdfDictionary(dictionary(cidFont)),
      pdfDictionary(
        dictionary([
          ['Type', pdfName('FontDescriptor')],
          ['FontName', pdfName(fontName)],
          ['Flags', pdfInteger(flags)],
          ['FontBBox', pdfArray(font.bbox.map(value => scaled(value)))],
          // Without post, a font states no italic angle, and 0 is upright. Ascent and Descent are the font's line metrics, as most writers give them, rather than the glyph extremes Table 122 describes, which the FontBBox gives.
          ['ItalicAngle', pdfReal(italicAngle)],
          ['Ascent', scaled(font.ascent)],
          ['Descent', scaled(font.descent)],
          ['CapHeight', scaled(descendant.capHeight)],
          ['StemV', pdfInteger(descendant.stemV)],
          [descendant.programKey, reference(first + 3)],
        ]),
      ),
      descendant.program,
      flateStream(toUnicodeCMap(units.texts)),
      ...descendant.objects,
    ],
    second: secondNumber === undefined ? undefined : { number: secondNumber, value: type0(secondMode) },
  };
};

/**
 * The six objects of a Type 0 font with a CIDFontType2 descendant: the five compositeObjects writes, with the TrueType program as FontFile2 (Tables 126 and 127), and the CIDToGIDMap stream (9.7.4.2).
 * The program holds the glyph closure of the units under their original glyph IDs and carries a subset tag (9.6.4) that `taken` does not hold, unless the font's fsType forbids subsetting, when the whole font is embedded without its cmap and without a tag.
 */
const trueTypeObjects = (
  font: OpenTypeFont,
  internals: TrueTypeOutlineInternals,
  units: ShownUnits,
  numbers: FontNumbers,
  taken: ReadonlySet<string>,
  fractionDigits: number,
): FontObjects => {
  const whole = font.embedding?.noSubsetting === true;
  const program = whole ? wholeProgram(internals) : subsetProgram(internals, font.glyphCount, glyphClosure(internals, font.glyphCount, units.glyphs));
  const name = baseFontName(font.postScriptName, font.familyName);
  // ISO 32000-1:2008, 9.7.4.2, Table 117: a stream CIDToGIDMap holds the glyph index of CID c in bytes 2c and 2c + 1, high byte first; CID 0 maps to glyph 0.
  const map = new Uint8Array(2 * (units.glyphs.length + 1));
  for (const [index, glyph] of units.glyphs.entries()) {
    map[2 * index + 2] = glyph >> 8;
    map[2 * index + 3] = glyph & 0xff;
  }
  const capitalH = font.glyphId(0x48);
  return compositeObjects(font, units, numbers, fractionDigits, {
    subtype: 'CIDFontType2',
    name,
    tag: whole ? undefined : subsetTag(program, name, taken),
    programKey: 'FontFile2',
    // Table 127: Length1 is the length of the program before the filter is applied.
    program: flateStream(program, [['Length1', pdfInteger(program.length)]]),
    capHeight: font.capHeight ?? (capitalH === 0 ? undefined : glyphTop(internals, capitalH)) ?? font.ascent,
    stemV: stemV(font.weightClass),
    entries: [['CIDToGIDMap', reference(numbers.first + 5)]],
    objects: [flateStream(map)],
  });
};

// A TrueType glyph's bounds, as its `glyf` header states them.
const trueTypeBounds = (font: OpenTypeFont, internals: TrueTypeOutlineInternals): TrueTypeGlyphBounds['bounds'] | undefined => {
  const loca = internals.tables.get('loca');
  const glyf = internals.tables.get('glyf');
  return loca === undefined || glyf === undefined ? undefined : glyphBoxes(loca, glyf, internals.longOffsets, font.glyphCount, font.unitsPerEm);
};

export const trueTypeFontProgram = (font: OpenTypeFont, internals: TrueTypeOutlineInternals): FontProgram => ({
  objectCount: 6,
  // Identity-H gives two-byte codes, and CID 0 is .notdef, which content never shows (ISO 32000-1:2008, 9.7.5.2, Table 118).
  maxCodes: 65_535,
  copies: undefined,
  checkGlyphs: createGlyphCheck(internals, font.glyphCount),
  glyphBounds: trueTypeBounds(font, internals),
  build: (units, numbers, taken, fractionDigits) => trueTypeObjects(font, internals, units, numbers, taken, fractionDigits),
});

// A seac endchar in a CID-keyed program names its parts by codes a reader resolves against CIDs, and draws other glyphs (Adobe Technical Note #5177, Appendix C), so a name-keyed glyph is written only when its walk reaches its end without one. A walk that stops before its end cannot tell whether one follows. One that reaches it reads what a reader reads: no operator's count of arguments taken or pushed depends on their values (4.1 to 4.6), so only a call's subroutine number, which picks the next charstring (4.7), can steer a reader elsewhere, and a number the charstring computes, with random or with arithmetic each reader does in its own precision, may steer it to another subroutine; a number written just before the call cannot.
const nameKeyedCheck = (walks: CffGlyphWalks, glyph: number): void => {
  const refusal = walks.refusal(glyph);
  if (refusal?.kind === 'seac') {
    throw new UnsupportedFeatureError(
      'a glyph of a name-keyed CFF font ends with the deprecated seac form of endchar, which composes glyphs by StandardEncoding codes',
      'font-cff-seac',
    );
  }
  if (refusal?.kind === 'steps') {
    throw new ResourceLimitError('font-charstring-steps', refusal.message, refusal.offset);
  }
  if (refusal !== undefined) {
    throw new ParseError(refusal.message, refusal.offset, 'font-invalid');
  }
  const call = walks.computedCall(glyph);
  if (call !== undefined) {
    throw new UnsupportedFeatureError(
      'a glyph of a name-keyed CFF font calls a subroutine by a computed number, so it cannot be shown free of the deprecated seac form of endchar',
      'font-cff-seac',
    );
  }
};

/**
 * The program of a font with CFF outlines, written as five objects: those compositeObjects writes, with a CIDFontType0 descendant, which has no CIDToGIDMap (Table 117), and the program as FontFile3 with Subtype CIDFontType0C (9.9, Tables 126 and 127).
 * The program is the CID-keyed CFF subset of cffSubset, whose glyph c is CID c, so a glyph shown by several CIDs is copied once for each; those copies, .notdef's included, may take at most the source `CFF ` table's length as the font holds them; renumbered subroutine calls lengthen them to at most twice that. A name-keyed font becomes CID-keyed in it, and it keeps only the subroutines its glyphs reach, unless planSubroutines keeps them whole.
 * A build walks each glyph's charstring, and .notdef's, with the subroutines it calls (walkGlyph) to plan the subroutines. For a CID-keyed font, when it refuses one, for whatever reason, the program keeps every subroutine whole as the font has it, so nothing is refused; so does the program of a font keyed either way when the walks of one build together pass their budget (subsetStepBudget). Content that first shows a glyph of a name-keyed font walks it, and .notdef, and refuses a glyph the conversion cannot show free of the deprecated seac form of endchar, whose StandardEncoding codes a CID-keyed program cannot resolve: UnsupportedFeatureError reason `font-cff-seac` for a walk that ends in that form or calls a subroutine by a computed number, ParseError reason `font-invalid` for a charstring Adobe Technical Note #5177 does not allow, calls nested past 10 included, and ResourceLimitError reason `font-charstring-steps` for a walk past its step budget.
 * It carries a subset tag (9.6.4) that `taken` does not hold, computed from the finished program, and BaseFont is its CFF name with that tag (Table 117). StemV is the StdVW of the first Font DICT written whose StdVW gives a StemV from 0 to 1,000, else the estimate from usWeightClass; CapHeight is `OS/2` sCapHeight, else the ascent.
 * Every other number the descriptor and widths hold comes from an sfnt table field of 16 bits or a 16.16 fixed value, and every number the program holds is copied as the source's bytes or written by cffSubset from counts and offsets, so a build has no number to refuse.
 */
export const cffFontProgram = (font: OpenTypeFont, internals: CffOutlineInternals): FontProgram => {
  const table = internals.tables.get('CFF ') ?? new Uint8Array();
  const { cff } = internals;
  const stems = stemVs(internals, font.unitsPerEm);
  // The walks of the glyphs content shows, for the seac check and the ink bounds; at most one entry per glyph of the font, kept as long as the font record that holds this program.
  const walks = cffGlyphWalks(table, cff, font.unitsPerEm);
  return {
    objectCount: 5,
    maxCodes: MAX_CFF_SUBSET_CODES,
    copies: {
      bytes: glyph => {
        const [start, end] = objectAt(table, cff.charStrings, glyph);
        return end - start;
      },
      limit: table.length,
    },
    checkGlyphs:
      cff.keying === 'cid'
        ? () => undefined
        : glyphs => {
            for (const glyph of [0, ...glyphs]) {
              nameKeyedCheck(walks, glyph);
            }
          },
    glyphBounds: walks.bounds,
    build: (units, numbers, taken, fractionDigits) => {
      const name = baseFontName(font.postScriptName, font.familyName);
      const subset = cffSubset(table, cff, name, units.glyphs);
      return compositeObjects(font, units, numbers, fractionDigits, {
        subtype: 'CIDFontType0',
        name,
        tag: subsetTag(subset.bytes, name, taken),
        programKey: 'FontFile3',
        program: flateStream(subset.bytes, [['Subtype', pdfName('CIDFontType0C')]]),
        capHeight: font.capHeight ?? font.ascent,
        stemV: subset.fontDicts.map(fd => stems[fd]).find(value => value !== undefined) ?? stemV(font.weightClass),
        entries: [],
        objects: [],
      });
    },
  };
};
