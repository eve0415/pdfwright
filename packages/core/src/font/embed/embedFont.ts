import type { FontFace, FontHandles, FontRecord, PdfFont, WritingMode } from '../../document/fontRecord.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { PdfDocument } from '../../document/pdfDocument.ts';
import type { OpenTypeInternals } from '../fontFile/openTypeInternals.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import type { FontProgram } from './fontObjects.ts';
import type { GlyphCluster, GlyphPositionVector } from './glyphRun.ts';
import type { EncodedTextUnit } from './textRun.ts';
import type { VerticalSelections } from './verticalText.ts';

import { withDocumentOperation } from '../../document/documentInternals.ts';
import { fontHostOf } from '../../document/fontRecord.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { MissingGlyphError, ValidationError } from '../../error/validationError.ts';
import { listFonts } from '../../inspect/fonts/listFonts.ts';
import { hasUnitsPerEmScale } from '../cff/cffSubset.ts';
import { openTypeInternalsOf } from '../fontFile/openTypeInternals.ts';
import { tagOption } from '../fontFile/verticalAlternates.ts';

import { cffFontProgram, trueTypeFontProgram } from './fontObjects.ts';
import { validateGlyphRun } from './glyphRun.ts';
import { textRun } from './textRun.ts';
import { verticalSelections } from './verticalText.ts';

/** Settings for `embedFont`. */
export interface EmbedFontOptions {
  /**
   * `from-font`, the default, refuses a font whose `OS/2` fsType is Restricted License embedding or bitmap embedding only with ValidationError reason `font-embedding-restricted`, as OpenType's OS/2 chapter says writers "must not embed fonts which are not licensed to permit embedding"; a font without `OS/2` is embedded.
   * `granted` states that the font's owner has given the permission those rights require, and embeds the font whatever fsType says, except a font with CFF outlines whose fsType forbids subsetting (bit 8), which throws UnsupportedFeatureError reason `font-no-subsetting` with either value: such a font is always written as a subset, so no permission over embedding can let it be embedded as its fsType asks.
   */
  readonly embeddingRights?: 'from-font' | 'granted';
  /**
   * `horizontal`, the default, returns a handle whose Type 0 font has Identity-H encoding; `vertical` returns one whose Type 0 font has Identity-V encoding (ISO 32000-1:2008, 9.7.5.2), over the same CIDFont, descriptor, program and ToUnicode CMap, so that both handles share the font's CIDs and limits and its program holds the glyphs either drew.
   * A vertical handle needs a font with `vhea` and `vmtx` and a vertical origin for its glyphs, and reads the font's `vert` substitutions when it is made.
   */
  readonly writingMode?: WritingMode;
  /** For a vertical handle, the OpenType language system tag whose `vert` substitutions `show` applies, such as `JAN`; the default language system by default. */
  readonly language?: string;
}

const RIGHTS = new Set<string>(['from-font', 'granted']);
const WRITING_MODES = new Set<string>(['horizontal', 'vertical']);

const codePointLabel = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

interface PreparedCodes {
  readonly codes: Uint8Array;
  readonly commit: () => void;
}

// Source text is well-formed UTF-16, so initial lone low surrogates reserve keys for alternate glyphs and positioned mark codes.
const alternateKey = (text: string, glyph: number): string => '\udc00' + String.fromCharCode(glyph) + text;
const markKey = (glyph: number): string => '\udc01' + String.fromCharCode(glyph);

const createFontRecord = (font: OpenTypeFont, internals: OpenTypeInternals, program: FontProgram): Pick<FontHandles, 'record' | 'face'> => {
  const cids = new Map<string, number>();
  const texts: Array<string> = [];
  const positioned = new Set<number>();
  let glyphs = new Uint16Array();
  let unicodeBytes = 0;
  const { copies, maxCodes } = program;
  let programBytes = copies?.bytes(0) ?? 0;
  // Stage pairs in first-use order; validation and content formatting may still refuse the call.
  const prepare = (units: ReadonlyArray<EncodedTextUnit>): PreparedCodes => {
    const fresh = new Map<string, number>();
    const additions: Array<EncodedTextUnit> = [];
    let bytes = unicodeBytes;
    let copied = programBytes;
    const codes = new Uint8Array(2 * units.length);
    for (const [index, unit] of units.entries()) {
      // The first glyph for a source uses the source string itself as its key unless the code is for a positioned mark.
      let key = unit.positioned === true ? markKey(unit.glyph) : unit.text;
      let cid = cids.get(key) ?? fresh.get(key);
      if (cid !== undefined && (cid <= texts.length ? glyphs[cid - 1] : additions[cid - texts.length - 1]?.glyph) !== unit.glyph) {
        key = alternateKey(unit.text, unit.glyph);
        cid = cids.get(key) ?? fresh.get(key);
      }
      if (cid === undefined) {
        cid = texts.length + additions.length + 1;
        if (cid > maxCodes) {
          throw new ResourceLimitError('font-character-codes', `the font exceeds ${String(maxCodes)} character codes`);
        }
        bytes += 2 * unit.text.length;
        if (bytes > 1_048_576) {
          throw new ResourceLimitError('font-unicode-bytes', 'the font exceeds 1 MiB of UTF-16 mapping bytes');
        }
        if (copies !== undefined) {
          copied += copies.bytes(unit.glyph);
          if (copied > copies.limit) {
            throw new ResourceLimitError('font-program-bytes', `the font's program would hold more than ${String(copies.limit)} bytes of glyph data`);
          }
        }
        fresh.set(key, cid);
        additions.push(unit);
      }
      codes[2 * index] = cid >> 8;
      codes[2 * index + 1] = cid & 0xff;
    }
    program.checkGlyphs(additions.map(unit => unit.glyph));
    return {
      codes,
      commit: (): void => {
        const count = texts.length + additions.length;
        if (count > glyphs.length) {
          const grown = new Uint16Array(Math.min(maxCodes, Math.max(count, glyphs.length * 2)));
          grown.set(glyphs);
          glyphs = grown;
        }
        for (const [key, cid] of fresh) {
          cids.set(key, cid);
        }
        for (const unit of additions) {
          glyphs[texts.length] = unit.glyph;
          if (unit.positioned === true) {
            positioned.add(texts.length + 1);
          }
          texts.push(unit.text);
        }
        unicodeBytes = bytes;
        programBytes = copied;
      },
    };
  };
  const scale = 1000 / font.unitsPerEm;
  // ISO 32000-1:2008, 9.7.4.3: a glyph's position vector, the vertical origin from the horizontal one, is half its width across and its vmtx origin up, as DW2 and W2 give it; the font's vertical metrics were checked when the vertical handle was made.
  const positionVector = (glyph: number): GlyphPositionVector => ({
    width: font.advanceWidth(glyph) * scale,
    vy: (font.verticalMetrics(glyph)?.originY ?? 0) * scale,
  });
  const record: FontRecord = {
    objectCount: program.objectCount,
    needsActualText: () => texts.includes(''),
    unitCount: () => texts.length,
    restore: (unitCount: number): void => {
      for (let index = unitCount; index < texts.length; index++) {
        const text = texts[index] ?? '';
        const glyph = glyphs[index] ?? 0;
        const key = positioned.delete(index + 1) ? markKey(glyph) : cids.get(text) === index + 1 ? text : alternateKey(text, glyph);
        cids.delete(key);
        unicodeBytes -= 2 * text.length;
        programBytes -= copies?.bytes(glyph) ?? 0;
      }
      if (unitCount < texts.length && unitCount <= glyphs.length / 4) {
        glyphs = glyphs.slice(0, unitCount);
      }
      texts.length = unitCount;
    },
    build: (numbers, taken, fractionDigits) =>
      program.build({ texts, glyphs: glyphs.subarray(0, texts.length), positionedMarks: positioned.size > 0 }, numbers, taken, fractionDigits),
  };
  return {
    record,
    face: (writingMode: WritingMode, selections: VerticalSelections | undefined): FontFace => ({
      font: record,
      writingMode,
      prepareGlyphs: (clusters: ReadonlyArray<GlyphCluster>) => {
        validateGlyphRun(clusters, font.glyphCount);
        const units = clusters.flatMap(cluster =>
          cluster.glyphs.map(glyph => ({ glyph: glyph.glyphId, text: cluster.glyphs.length === 1 ? cluster.text : '' })),
        );
        const prepared = prepare(units);
        let offset = 0;
        return {
          unitsPerEm: font.unitsPerEm,
          positionVector: writingMode === 'vertical' ? positionVector : undefined,
          clusters: clusters.map(cluster => {
            const codes = prepared.codes.subarray(offset, offset + 2 * cluster.glyphs.length);
            offset += codes.length;
            return { ...cluster, codes };
          }),
          commit: prepared.commit,
        };
      },
      prepareText: (text, placeMarks) => {
        const run = textRun(
          text,
          font,
          internals,
          placeMarks,
          program.glyphBounds,
          (codePoint, index) => {
            throw new MissingGlyphError(`the font maps no glyph to ${codePointLabel(codePoint)} at index ${String(index)}`, codePoint, index);
          },
          selections,
        );
        return { ...prepare(run.units), spans: run.spans };
      },
    }),
  };
};

/**
 * Embeds a font with TrueType outlines or CFF outlines in a document as a Type 0 font with Identity-H encoding, or Identity-V with `writingMode: 'vertical'` (ISO 32000-1:2008, 9.7), and returns its handle for content drawn in that document.
 * The font's objects are written once content shows text with it, and its program holds only the glyphs shown. Each distinct pair of original glyph ID and source text gets the next CID from 1, so the ToUnicode CMap retains distinct sources for a shared glyph; multi-glyph clusters use ActualText in content, and marks positioned by `show` have their own codes.
 * A TrueType font has a CIDFontType2 descendant and a CIDToGIDMap; its program keeps the glyphs shown, with the glyphs their composite descriptions place, under their original glyph IDs, and a font whose fsType forbids subsetting is embedded whole.
 * A CFF font has a CIDFontType0 descendant whose program is a CID-keyed CFF font in FontFile3 with Subtype CIDFontType0C (9.9, Table 126), in which glyph c draws CID c: a glyph shown under several CIDs is held once for each, and only the subroutines its glyphs reach are kept, renumbered. A name-keyed font is written CID-keyed. Such a font shows at most 65,534 pairs, and their charstrings, with .notdef's, may take at most the length of the font's `CFF ` table, past which content throws ResourceLimitError reason `font-program-bytes`.
 * A build walks each CFF glyph's charstring, and .notdef's, with the subroutines they call (Adobe Technical Note #5177) to find the subroutines to keep; for a CID-keyed font, when a walk stops before the end, at a charstring the note does not allow or past its step budget, the program keeps every subroutine whole under its own number instead, so no such charstring is refused; so does the program of a font keyed either way when the walks of one build together take more steps than 4,096 plus 64 for each byte of the charstrings and subroutines its glyphs can reach. A walk also gives the ink bounds `marks: 'place'` positions marks by, and a glyph whose walk stops has none. A name-keyed font is written CID-keyed, where the deprecated seac form of endchar would compose the glyphs that hold its StandardEncoding codes as CIDs, so content that first shows a glyph of it, or the font's .notdef, throws unless the walk reaches the glyph's end without that form: UnsupportedFeatureError reason `font-cff-seac` for that form or a call by a computed subroutine number, ResourceLimitError reason `font-charstring-steps` past the step budget, and ParseError reason `font-invalid` for any other stop.
 * Embedding the same font in the same document again with the same writing mode returns the same handle. A font's horizontal and vertical handles share one font record: their Type 0 fonts name one CIDFont, descriptor, program and ToUnicode CMap, so CIDs and every per-font limit are shared and the program holds the glyphs both drew; the vertical Type 0 font's CIDFont gains DW2 and W2 from the font's `vmtx` advance heights and vertical origins (9.7.4.3), and a document that uses only horizontal handles writes no vertical metrics.
 * A vertical handle reads the font's `GSUB` `vert` substitutions when it is made, for each script tag `show` can choose and the `language` option's language system, so that a malformed `GSUB` table or one past its limits throws here: ParseError reason `font-invalid` or `font-truncated`, or ResourceLimitError reason `max-vertical-lookups`, `max-coverage-records` or `max-vertical-substitutions`. It keeps eight selections over the substitutions the font's handle already keeps.
 * In a loaded document, appending content only records the characters it shows; the font's objects are built when the next call that may read the document starts, and a save raises a version below 1.3 (Table 126, FontFile2 and CIDFontType0C) with a catalog Version of 1.4 and the warning `version-raised`.
 * In a loaded document the first embedding lists the file's fonts, as `listFonts` does without reading content, so that no subset tag this writer chooses is one they hold; that is one operation under the document's limits.
 * Throws InvalidArgumentError for a document or font this library did not create or read or an unknown `writingMode`, with reason `layout-tag` for a `language` that is not an OpenType tag, and with reason `font-language` for a `language` with a horizontal handle or one other than that of the vertical handle already issued for the font; UnsupportedFeatureError reason `font-no-vertical-metrics` for a vertical handle of a font without `vhea` and `vmtx`, or whose glyphs have no vertical origin (a CFF font with neither `VORG` nor `OS/2`), since the default DW2 of 9.7.4.3 need not fit its design; UnsupportedFeatureError reason `font-cff-font-matrix` for a CFF font whose FontMatrix, or Top DICT and Font DICT FontMatrix together, scale its outlines otherwise than its `head` unitsPerEm within a thousandth or translate them, and `font-no-subsetting` for a CFF font whose fsType forbids subsetting, whatever `embeddingRights` says; and ValidationError reason `font-embedding-restricted` as `embeddingRights` describes. Nothing is recorded when it throws.
 */
export const embedFont = (document: PdfDocument | LoadedDocument, font: OpenTypeFont, options: EmbedFontOptions = {}): PdfFont => {
  const host = fontHostOf(document);
  if (host === undefined) {
    throw new InvalidArgumentError('the document was not made by createDocument or loadDocument');
  }
  const internals = openTypeInternalsOf(font);
  if (internals === undefined) {
    throw new InvalidArgumentError('the font was not read by parseOpenTypeFont');
  }
  // The widths are hmtx's at 1000 / unitsPerEm, so outlines a FontMatrix draws at another scale would not fit them.
  if (internals.outlines === 'cff' && !hasUnitsPerEmScale(internals.cff, font.unitsPerEm)) {
    throw new UnsupportedFeatureError("the CFF FontMatrix does not scale the outlines by the font's unitsPerEm, which the widths use", 'font-cff-font-matrix');
  }
  // OpenType 1.9.1, OS/2, fsType bit 8: "the font may not be subsetted prior to embedding"; a CFF font's program is always a subset whose glyph c is CID c.
  if (internals.outlines === 'cff' && font.embedding?.noSubsetting === true) {
    throw new UnsupportedFeatureError("the font's fsType forbids subsetting, and a font with CFF outlines is embedded only as a subset", 'font-no-subsetting');
  }
  const rights = options.embeddingRights ?? 'from-font';
  // A caller without type checking can pass any value.
  if (!RIGHTS.has(rights)) {
    throw new InvalidArgumentError(`embeddingRights ${shownValue(rights)} is neither 'from-font' nor 'granted'`);
  }
  const writingMode = options.writingMode ?? 'horizontal';
  if (!WRITING_MODES.has(writingMode)) {
    throw new InvalidArgumentError(`writingMode ${shownValue(writingMode)} is neither 'horizontal' nor 'vertical'`);
  }
  const { language } = options;
  const languageTag = tagOption(language, 'language');
  if (language !== undefined && writingMode === 'horizontal') {
    throw new InvalidArgumentError('a language system selects vertical alternates, which only a vertical handle applies', 'font-language');
  }
  // OpenType 1.9.1, OS/2, fsType: bit 1 is Restricted License embedding, which needs "explicit permission from the legal owner", and bit 9 allows only bitmaps to be embedded.
  const { embedding } = font;
  if (rights === 'from-font' && embedding !== undefined && (embedding.permission === 'restricted' || embedding.bitmapOnly)) {
    throw new ValidationError(
      `the font's fsType (${String(embedding.fsType)}) does not permit embedding its outlines; pass embeddingRights: 'granted' when the owner has permitted it`,
      'font-embedding-restricted',
    );
  }
  const existing = host.handles.get(font);
  if (writingMode === 'horizontal' && existing?.horizontal !== undefined) {
    return existing.horizontal;
  }
  if (writingMode === 'vertical' && existing?.vertical !== undefined) {
    // A tag shorter than four characters is padded with spaces, so `JAN` and `JAN ` name one language system.
    if (tagOption(existing.vertical.language, 'language') !== languageTag) {
      throw new InvalidArgumentError(
        `the font's vertical handle in this document selects language system ${shownValue(existing.vertical.language)}, not ${shownValue(language)}`,
        'font-language',
      );
    }
    return existing.vertical.handle;
  }
  let selections: VerticalSelections | undefined;
  if (writingMode === 'vertical') {
    // ISO 32000-1:2008, 9.7.4.3: without W2 a glyph takes DW2, by default a vertical origin 880 units above the baseline and an advance of 1000 down, which need not fit the font, so a font must give its own.
    if (font.verticalMetrics(0)?.originY === undefined) {
      throw new UnsupportedFeatureError(
        "the font has no vhea and vmtx tables, or no vertical origin for its glyphs, so its glyphs' vertical positions are unknown",
        'font-no-vertical-metrics',
      );
    }
    selections = verticalSelections(internals.verticalAlternates, language);
  }
  // ISO 32000-1:2008, 9.6.4: "Different subsets in the same PDF file shall have different tags." A loaded file's own fonts are listed once, on the first embedding, before content can show any font of this writer, and their tags are kept out of the ones this writer chooses.
  if ('page' in document && host.fonts.length === 0) {
    withDocumentOperation(document, () => {
      for (const entry of listFonts(document, { shownOn: false }).fonts) {
        if (entry.subset.state !== 'not-subset' && entry.subset.tag !== undefined) {
          host.existingTags.add(entry.subset.tag);
        }
      }
    });
  }
  let handles = existing;
  if (handles === undefined) {
    const created = createFontRecord(font, internals, internals.outlines === 'cff' ? cffFontProgram(font, internals) : trueTypeFontProgram(font, internals));
    handles = { ...created, horizontal: undefined, vertical: undefined };
    host.fonts.push(handles.record);
    host.handles.set(font, handles);
  }
  const handle: PdfFont = Object.freeze({ kind: 'PdfFont' });
  host.records.set(handle, handles.face(writingMode, selections));
  if (writingMode === 'vertical') {
    handles.vertical = { handle, language };
  } else {
    handles.horizontal = handle;
  }
  return handle;
};
