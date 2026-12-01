import type { FontRecord, PdfFont } from '../../document/fontRecord.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { PdfDocument } from '../../document/pdfDocument.ts';
import type { TrueTypeFont } from '../fontFile/parseTrueTypeFont.ts';
import type { TrueTypeInternals } from '../fontFile/trueTypeInternals.ts';

import { fontHostOf } from '../../document/fontRecord.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { ValidationError } from '../../error/validationError.ts';
import { trueTypeInternalsOf } from '../fontFile/trueTypeInternals.ts';

import { fontObjects } from './fontObjects.ts';
import { createGlyphCheck } from './glyphClosure.ts';
import { textUnits } from './textUnits.ts';

/** Settings for `embedFont`. */
export interface EmbedFontOptions {
  /**
   * `from-font`, the default, refuses a font whose `OS/2` fsType is Restricted License embedding or bitmap embedding only with ValidationError reason `font-embedding-restricted`, as OpenType's OS/2 chapter says writers "must not embed fonts which are not licensed to permit embedding"; a font without `OS/2` is embedded.
   * `granted` states that the font's owner has given the permission those rights require, and embeds the font whatever fsType says.
   */
  readonly embeddingRights?: 'from-font' | 'granted';
}

// Identity-H gives two-byte codes, and CID 0 is .notdef, which content never shows (ISO 32000-1:2008, 9.7.5.2, Table 118).
const MAX_CHARACTER_CODES = 65_535;

const RIGHTS = new Set<string>(['from-font', 'granted']);

const codePointLabel = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

const createFontRecord = (font: TrueTypeFont, internals: TrueTypeInternals): FontRecord => {
  const cids = new Map<string, number>();
  const texts: Array<string> = [];
  const glyphs: Array<number> = [];
  // Each glyph's composite description is checked when text first shows it, so a malformed glyph refuses that text before anything is recorded and never reaches a later build.
  const check = createGlyphCheck(internals, font.glyphCount);
  return {
    encode: (text: string): Uint8Array => {
      const units = textUnits(text, font);
      const fresh = new Map<string, number>();
      for (const unit of units) {
        if (unit.glyph === 0) {
          throw new ValidationError(`the font maps no glyph to ${codePointLabel(unit.codePoint)} at index ${String(unit.index)}`);
        }
        if (!cids.has(unit.text)) {
          fresh.set(unit.text, unit.glyph);
        }
      }
      if (texts.length + fresh.size > MAX_CHARACTER_CODES) {
        throw new ResourceLimitError(
          'font-character-codes',
          `the text would give the font ${String(texts.length + fresh.size)} distinct characters, more than the ${String(MAX_CHARACTER_CODES)} two-byte codes hold`,
        );
      }
      check(fresh.values());
      const codes = new Uint8Array(2 * units.length);
      for (const [index, unit] of units.entries()) {
        let cid = cids.get(unit.text);
        if (cid === undefined) {
          texts.push(unit.text);
          glyphs.push(unit.glyph);
          cid = texts.length;
          cids.set(unit.text, cid);
        }
        codes[2 * index] = cid >> 8;
        codes[2 * index + 1] = cid & 0xff;
      }
      return codes;
    },
    unitCount: () => texts.length,
    restore: (unitCount: number): void => {
      for (const text of texts.splice(unitCount)) {
        cids.delete(text);
      }
      glyphs.splice(unitCount);
    },
    build: (numbers, taken, fractionDigits) => fontObjects(font, internals, { texts, glyphs }, numbers, taken, fractionDigits),
  };
};

/**
 * Embeds a TrueType font in a document as a Type 0 font with Identity-H encoding and a CIDFontType2 descendant (ISO 32000-1:2008, 9.7), and returns its handle for content drawn in that document.
 * The font's objects are written once content shows text with it, and its program holds only the glyphs shown, with the glyphs their composite descriptions place, under their original glyph IDs; a font whose fsType forbids subsetting is embedded whole. Each distinct character, or character and the variation selector after it, gets the next CID from 1, so the ToUnicode CMap gives every one its own text.
 * Embedding the same font in the same document again returns the same handle. A loaded document's objects are built again on each append that shows new characters, and a save raises a catalog Version below 1.3 to 1.3 with the warning `version-raised` (Table 126, FontFile2).
 * Throws InvalidArgumentError for a document or font this library did not create or read, and ValidationError reason `font-embedding-restricted` as `embeddingRights` describes.
 */
export const embedFont = (document: PdfDocument | LoadedDocument, font: TrueTypeFont, options: EmbedFontOptions = {}): PdfFont => {
  const host = fontHostOf(document);
  if (host === undefined) {
    throw new InvalidArgumentError('the document was not made by createDocument or loadDocument');
  }
  const internals = trueTypeInternalsOf(font);
  if (internals === undefined) {
    throw new InvalidArgumentError('the font was not read by parseTrueTypeFont');
  }
  const rights = options.embeddingRights ?? 'from-font';
  // A caller without type checking can pass any value.
  if (!RIGHTS.has(rights)) {
    throw new InvalidArgumentError(`embeddingRights ${JSON.stringify(rights)} is neither 'from-font' nor 'granted'`);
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
  if (existing !== undefined) {
    return existing;
  }
  const handle: PdfFont = Object.freeze({ kind: 'PdfFont' });
  const record = createFontRecord(font, internals);
  host.records.set(handle, record);
  host.fonts.push(record);
  host.handles.set(font, handle);
  return handle;
};
