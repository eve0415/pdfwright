import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { GlyphOutline } from '../../font/fontFile/parseOpenTypeFont.ts';
import type { FontGlyph, FontModel } from '../../font/fontModel.ts';
import type { FontProvider } from '../../font/glyph/fontProvider.ts';
import type { PdfDirectObject, PdfReference, ReadonlyPdfDictionary } from '../../object/pdfObject.ts';
import type { PaintGlyphOutline } from './walkGeometry.ts';

import { holdDocument, nestHeld } from '../../document/documentHeld.ts';
import { heldBytesCap, internalsOf, processedBytesCap, withCappedDocumentOperation } from '../../document/documentInternals.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { FONT_CACHE_HELD } from '../../font/boundedFonts.ts';
import { drawFont } from '../../font/drawFont.ts';
import { FontCache } from '../../font/fontCache.ts';
import { MAX_COMPARED_FONT_STEPS } from '../../font/fontValueComparison.ts';
import { MAX_KEPT_FONTS } from '../../font/glyph/fontOutlineReader.ts';
import { FontProviderError } from '../../font/glyph/fontProvider.ts';
import { GLYPH_OUTLINE_HELD } from '../../font/glyph/glyphOutlineCache.ts';
import { writtenForm } from '../../font/writtenForm.ts';
import { latin1 } from '../../object/objectValues.ts';
import { ownedCopy } from '../../object/publicObject.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { currentMeter, pollStop } from '../../operation/operation.ts';

import { PaintGlyphOutlines } from './paintGlyphOutlines.ts';

const CALL = 'createGlyphOutlineReader';

// The default for `maxPathPoints`, walkGeometry's.
const MAX_PATH_POINTS = 16_777_216;

// A font addresses at most 65,536 glyphs: CIDs 0 to 65,535 (ISO 32000-1:2008, Annex C, Table C.1), and an OpenType program's maxp.numGlyphs is a uint16.
const MAX_CODES = 65_536;

// The largest code: four bytes, the longest code a CMap's codespace ranges define (ISO 32000-1:2008, 9.7.6.2).
const MAX_CODE = 0xff_ff_ff_ff;

// The largest code of each byte length, one to four.
const LARGEST_OF_LENGTH = [0xff, 0xff_ff, 0xff_ff_ff, 0xff_ff_ff_ff] as const;

// The most canonical forms of direct font dictionaries the reader keeps keys for, and the bytes of those forms.
const MAX_DIRECT_FORMS = MAX_KEPT_FONTS;
const MAX_DIRECT_FORM_BYTES = 4_194_304;

/** The options of `createGlyphOutlineReader`, which keep the names, meanings and defaults of `walkGeometry`'s; an option outside its type throws InvalidArgumentError. */
export interface GlyphOutlineReaderOptions {
  /** Gives a font program for a font whose own program cannot be drawn, as `walkGeometry`'s `fontProvider` does, asked once per font key and request in a call; what it throws propagates from the call unchanged. */
  readonly fontProvider?: FontProvider;
  /** The most bytes the decoded font programs the reader keeps may count, as `walkGeometry`'s `maxFontBytes`, by default 25,165,824 (24 MiB); a program that alone counts more is not kept, and its glyphs' outlines are unavailable for `not-kept`. */
  readonly maxFontBytes?: number;
  /** Supplies predefined CMaps other than Identity-H and Identity-V: without the font's Encoding CMap every code gives `font-unreadable`, and without a CMap it uses (usecmap) a code whose CID depends on it gives `cid-unknown`. */
  readonly cmapProvider?: CMapProvider;
  /** The bytes each call may process, as `walkGeometry`'s `maxProcessedBytes` caps a walk, under the document's own limit and any budget the call runs in; past it ResourceLimitError `max-processed-bytes` is thrown. Default: no cap, also when `null`. */
  readonly maxProcessedBytes?: number;
  /** The points of the outlines one call gives, counted once for each distinct code; past it ResourceLimitError `max-path-points` is thrown before the outline is given (CWE-770). Default 16,777,216. */
  readonly maxPathPoints?: number;
  /** The most bytes each call may hold at once as its holders count them, as `walkGeometry`'s `maxHeldBytes`, capped by the document's own `LoadOptions.maxHeldBytes`; past it ResourceLimitError `max-held-bytes` is thrown. Default: the document's cap alone, also when `null`. */
  readonly maxHeldBytes?: number;
}

/** A font of a loaded document: an indirect font dictionary, read as `Tf` reads one, or a font dictionary written directly, such as one `LoadedDocument.read` gives of a resource dictionary's Font entry. */
export type GlyphOutlineFont = PdfReference | { readonly kind: 'dictionary'; readonly entries: ReadonlyPdfDictionary };

/**
 * A code's outline as `walkGeometry` gives it to a glyph of that code under `glyphOutlines: 'read'` (`PaintGlyphOutline`), or why the reader has none where the walk would give no glyph:
 * - `type3`: every code of a Type 3 font, whose glyphs are content streams with no outline (ISO 32000-1:2008, 9.6.5);
 * - `not-a-code`: a code of a simple font past 255, since a simple font's codes are single bytes (9.6.1), or a code no string of one to four bytes reads as one code of a Type 0 font (9.7.6.2 and 9.7.6.3);
 * - `font-unreadable`: every code of a font whose strings cannot be split, such as a value that is not a font dictionary or a Type 0 font whose Encoding cannot be read or is a predefined CMap that was not supplied, where the walk shows the text no glyph and warns `font-unreadable`, or `cmap-unavailable` for the CMap.
 */
export type FontGlyphOutline = PaintGlyphOutline | { readonly kind: 'unavailable'; readonly reason: 'type3' | 'not-a-code' | 'font-unreadable' };

/** The outlines of the glyphs `codes` select in `font`, one entry for each distinct code, in the order the codes first came. */
export type GlyphOutlineReader = (font: GlyphOutlineFont, codes: Iterable<number>) => ReadonlyMap<number, FontGlyphOutline>;

type ReaderReason = Extract<FontGlyphOutline, { readonly kind: 'unavailable'; readonly reason: 'type3' | 'not-a-code' | 'font-unreadable' }>['reason'];

// One frozen value for each of the reader's own reasons, shared by every code given it.
const UNAVAILABLE = {
  type3: Object.freeze({ kind: 'unavailable', reason: 'type3' }),
  'not-a-code': Object.freeze({ kind: 'unavailable', reason: 'not-a-code' }),
  'font-unreadable': Object.freeze({ kind: 'unavailable', reason: 'font-unreadable' }),
} as const satisfies Record<ReaderReason, FontGlyphOutline>;

// The glyph a code selects, why it selects none, or the outline value a code takes without one.
type CodeGlyph = { readonly kind: 'glyph'; readonly glyph: FontGlyph } | { readonly kind: 'none'; readonly value: FontGlyphOutline };

const nonNegativeSafeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// The options as given, each checked against its type, as walkGeometry checks its own.
const readOptions = (options: GlyphOutlineReaderOptions | undefined): GlyphOutlineReaderOptions & { readonly maxPathPoints: number } => {
  // A caller without type checking can pass anything.
  const given: unknown = options;
  if (given === undefined) {
    return { maxPathPoints: MAX_PATH_POINTS };
  }
  if (typeof given !== 'object' || given === null || options === undefined) {
    throw new InvalidArgumentError(`${CALL}: options ${shownValue(given)} is not an object`);
  }
  const fontProvider: unknown = options.fontProvider;
  if (fontProvider !== undefined && typeof fontProvider !== 'function') {
    throw new InvalidArgumentError(`${CALL}: fontProvider ${shownValue(fontProvider)} is not a function`);
  }
  const maxFontBytes: unknown = options.maxFontBytes;
  if (maxFontBytes !== undefined && !nonNegativeSafeInteger(maxFontBytes)) {
    throw new InvalidArgumentError(`${CALL}: maxFontBytes ${shownValue(maxFontBytes)} is not a non-negative safe integer`);
  }
  const cmapProvider: unknown = options.cmapProvider;
  if (
    cmapProvider !== undefined &&
    (typeof cmapProvider !== 'object' || cmapProvider === null || !('cmap' in cmapProvider) || typeof cmapProvider.cmap !== 'function')
  ) {
    throw new InvalidArgumentError(`${CALL}: cmapProvider ${shownValue(cmapProvider)} is not an object with a cmap function`);
  }
  const maxPathPoints: unknown = options.maxPathPoints ?? MAX_PATH_POINTS;
  if (!nonNegativeSafeInteger(maxPathPoints)) {
    throw new InvalidArgumentError(`${CALL}: maxPathPoints ${shownValue(maxPathPoints)} is not a non-negative safe integer`);
  }
  return { ...options, maxPathPoints };
};

// The codes as given, read once, each checked, the distinct ones in the order they first came; past MAX_CODES codes read, InvalidArgumentError `glyph-code`.
const readCodes = (codes: Iterable<number>): ReadonlyArray<number> => {
  // A caller without type checking can pass anything.
  const given: unknown = codes;
  const iterator = typeof given === 'object' && given !== null && Symbol.iterator in given ? given[Symbol.iterator] : undefined;
  if (typeof iterator !== 'function') {
    throw new InvalidArgumentError(`${CALL}: codes ${shownValue(given)} is not iterable`, 'glyph-code', 'codes');
  }
  const distinct = new Set<number>();
  let read = 0;
  for (const code of codes) {
    read++;
    if (read > MAX_CODES) {
      throw new InvalidArgumentError(`${CALL}: codes holds more than ${String(MAX_CODES)} codes`, 'glyph-code', 'codes');
    }
    const value: unknown = code;
    if (!nonNegativeSafeInteger(value) || value > MAX_CODE) {
      throw new InvalidArgumentError(`${CALL}: code ${shownValue(value)} is not an integer from 0 to ${String(MAX_CODE)}`, 'glyph-code', 'codes');
    }
    distinct.add(value);
  }
  return [...distinct];
};

// The font argument as the reader reads it: a reference as written, or an owned copy of a direct dictionary.
const readFont = (font: GlyphOutlineFont): PdfDirectObject => {
  // A caller without type checking can pass anything.
  const given: unknown = font;
  if (typeof given === 'object' && given !== null && 'kind' in given) {
    if (given.kind === 'reference' && 'objectNumber' in given && 'generation' in given) {
      const { objectNumber, generation } = given;
      if (nonNegativeSafeInteger(objectNumber) && nonNegativeSafeInteger(generation)) {
        return { kind: 'reference', objectNumber, generation };
      }
    }
    if (
      font.kind === 'dictionary' &&
      'entries' in given &&
      typeof given.entries === 'object' &&
      given.entries !== null &&
      'entries' in given.entries &&
      typeof given.entries.entries === 'function'
    ) {
      return ownedCopy(font);
    }
  }
  throw new InvalidArgumentError(`${CALL}: font ${shownValue(given)} is neither a reference nor a font dictionary`);
};

// The big-endian bytes of `code` in `length` bytes.
const codeBytes = (code: number, length: number): Uint8Array => {
  const bytes = new Uint8Array(length);
  let rest = code;
  for (let at = length - 1; at >= 0; at--) {
    bytes[at] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return bytes;
};

// The glyph `code` selects in `model`, a font other than Type 3 whose strings can be split, splitting them under `codespace`, the count of the call.
const glyphOf = (model: FontModel, code: number, codespace: { checks: number }): CodeGlyph => {
  if (model.subtype !== 'Type0') {
    // ISO 32000-1:2008, 9.6.1: a simple font's glyphs are selected by single-byte codes.
    if (code > 0xff) {
      return { kind: 'none', value: UNAVAILABLE['not-a-code'] };
    }
    const split = model.glyphs(Uint8Array.of(code), 1, codespace);
    const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
    return glyph === undefined ? { kind: 'none', value: UNAVAILABLE['font-unreadable'] } : { kind: 'glyph', glyph };
  }
  // 9.7.6.2: the shortest string the CMap reads as one valid code of its whole length; failing that, 9.7.6.3: the shortest it reads as one invalid code consumed whole.
  for (const valid of [true, false]) {
    for (let length = 1; length <= 4; length++) {
      if (code > (LARGEST_OF_LENGTH[length - 1] ?? MAX_CODE)) {
        continue;
      }
      const split = model.glyphs(codeBytes(code, length), length, codespace);
      const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
      if (split.kind === 'glyphs' && split.glyphs.length === 1 && glyph !== undefined && glyph.bytes.length === length && (glyph.valid || !valid)) {
        return { kind: 'glyph', glyph };
      }
    }
  }
  return { kind: 'none', value: UNAVAILABLE['not-a-code'] };
};

// The keys of direct font dictionaries by their canonical written form, least recently used first, with the bytes of the forms they keep.
export class DirectKeys {
  private readonly keys = new Map<string, string>();
  private bytes = 0;
  private next = 0;

  // The key of the dictionary `value`, the same for every dictionary of the same canonical form while the form is kept; the steps past MAX_COMPARED_FONT_STEPS of the walk that writes the form are charged to the running operation, as a font cache charges them.
  keyOf(value: PdfDirectObject): string {
    const meter = currentMeter();
    const form = writtenForm(value, MAX_COMPARED_FONT_STEPS + meter.remaining);
    meter.charge(Math.max(0, form.right - MAX_COMPARED_FONT_STEPS));
    if (form.bytes === undefined) {
      return this.fresh();
    }
    const written = latin1(form.bytes);
    const known = this.keys.get(written);
    if (known !== undefined) {
      this.keys.delete(written);
      this.keys.set(written, known);
      return known;
    }
    const key = this.fresh();
    if (written.length > MAX_DIRECT_FORM_BYTES) {
      return key;
    }
    for (const [oldest] of this.keys) {
      if (this.keys.size < MAX_DIRECT_FORMS && this.bytes + written.length <= MAX_DIRECT_FORM_BYTES) {
        break;
      }
      this.keys.delete(oldest);
      this.bytes -= oldest.length;
    }
    this.keys.set(written, key);
    this.bytes += written.length;
    return key;
  }

  private fresh(): string {
    const key = `direct:glyph-outlines:${String(this.next)}`;
    this.next++;
    return key;
  }
}

/**
 * A reader of the outlines of the glyphs that codes select in the fonts of `document`, without a page: the reader gives each code what `walkGeometry` under `glyphOutlines: 'read'` gives a glyph of that code shown in the font (`PaintGlyphOutline`), read by the same code, or `type3`, `not-a-code` or `font-unreadable` where the walk would give no glyph (`FontGlyphOutline`).
 *
 * A font is an indirect font dictionary, keyed as `Tf` keys it, or a font dictionary written directly, which the reader copies and keys by its canonical written form, so that equal dictionaries, whichever object holds them, share what the reader keeps; the reader keeps the keys of 1,024 such forms and 4 MiB of their bytes, least recently used first, and a form seen again once dropped takes a new key. Anything else throws InvalidArgumentError.
 *
 * Codes are read once, before the call starts, each a safe integer from 0 to 4,294,967,295, and at most 65,536 a call, since a font addresses at most 65,536 glyphs (ISO 32000-1:2008, Annex C, Table C.1); any other throws InvalidArgumentError `glyph-code`. A code of a simple font is one byte (9.6.1), past 255 `not-a-code`. A code of a Type 0 font is the shortest big-endian string of one to four bytes that its CMap reads as one valid code of that length (9.7.6.2), failing that the shortest it reads as one invalid code consumed whole (9.7.6.3), whose CID is the notdef mapping or 0, and failing both `not-a-code`; under codespace ranges where one number is valid at two lengths, such as `<41>` and `<0041>`, the shorter is read. A code past the last glyph of the program gives glyph 0's outline, as the walk gives it. Every code of a Type 3 font gives `type3` without any outline read. The codes of one call split under one count of codespace checks, as a page's do.
 *
 * Each call is an operation on the document: it runs under the smaller of `maxProcessedBytes` and the document's own limit, inside any budget entry it is made in, and asks the document's `shouldStop` at its start, at every charge and before each code. Each outline given counts its points against `maxPathPoints` and is charged 16 processed bytes a point, once for each distinct code; reading charges as `walkGeometry` charges it. The font's model is loaded at each call without its ToUnicode CMap or its collection's UCS2 map, and dropped when the call returns. A `fontProvider` that throws makes the call throw what it threw.
 *
 * Kept between calls, until the reader is dropped: the decoded font programs the fonts embed, at most `maxFontBytes`, so that a program is decoded once for repeated calls; the outline cache, 4 MiB counted of outlines with their public copies, about 1.1 times that in memory; the entries of 1,024 fonts, about 2.8 MiB where their descriptors are written directly (see `walkGeometry`); for each of 1,024 fonts the objects its model and outlines read, at most 336 bytes each; and the keys of the direct dictionaries above. What is kept for a font is dropped when an edit made since its last call changed an object its model or its outlines read, which costs a processed byte for each entry of the document's edit log the check reads; an edit elsewhere leaves it in place. A program `fontProvider` gave, its answers, and the entry and outlines of a font it was asked for are released at the end of every call, so that each call asks the provider once per font key and request, as a walk does. The map a call returns keeps the copies it holds, about 56 bytes a point.
 *
 * Under a `maxHeldBytes`, each call counts what the document holds, the font model it loads at 1.15 times what it counts, the outline cache at 1.1 times what it counts, the font programs as they count, and the public copies its result holds, 320 bytes and 64 a point once for each copy the outline cache keeps and for every other copy, until it returns, as `walkGeometry` counts a text paint's. What the reader keeps from earlier calls gives way, to be read again when needed: it is dropped at the call's start when it does not fit, and the call's other holders, and a program the call reads, make it drop what they need room for.
 *
 * A document this library did not load and an option outside its type throw InvalidArgumentError, and so does a call of the reader made from inside one of its own calls, such as from its `fontProvider` or `cmapProvider` or the document's `shouldStop`, with reason `glyph-outline-reentry`, since a call keeps state of its own until it returns.
 */
export const createGlyphOutlineReader = (document: LoadedDocument, options?: GlyphOutlineReaderOptions): GlyphOutlineReader => {
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new InvalidArgumentError('the document was not loaded by loadDocument');
  }
  const settings = readOptions(options);
  const cap = processedBytesCap(CALL, settings);
  const maxHeldBytes = heldBytesCap(CALL, settings, parts);
  const outlines = new PaintGlyphOutlines(parts, settings.fontProvider, settings.maxFontBytes);
  const { reader } = outlines;
  const directKeys = new DirectKeys();

  const read = (value: PdfDirectObject, codes: ReadonlyArray<number>, holding: HeldBytes | undefined): ReadonlyMap<number, FontGlyphOutline> => {
    const key = value.kind === 'reference' ? `${String(value.objectNumber)}.${String(value.generation)}` : directKeys.keyOf(value);
    const fonts = new FontCache(parts, settings.cmapProvider, 'whole-call', 'glyph-outlines');
    const releaseFonts =
      holding === undefined
        ? undefined
        : fonts.holdIn(
            holding.elastic(
              'The font cache',
              bytes => {
                fonts.dropHeld(bytes);
              },
              'call',
              FONT_CACHE_HELD,
            ),
          );
    // The public copies the result holds, counted until the call returns as walkGeometry counts a text paint's: once for each copy the outline cache keeps, and for every other.
    const copiesHeld = holding?.account('The glyph outline copies');
    const copies = new Set<GlyphOutline>();
    let copiesBytes = 0;
    try {
      // A font cache made for the call gives each font its key's first identity, so the key is its instance key (`instanceKey`).
      reader.checkFont(key);
      return reader.recording(key, () => {
        const model = fonts.font(value, key);
        const result = new Map<number, FontGlyphOutline>();
        if (model.subtype === 'Type3') {
          for (const code of codes) {
            result.set(code, UNAVAILABLE.type3);
          }
          return result;
        }
        const codespace = { checks: 0 };
        // A font whose strings cannot be split, its Encoding CMap a predefined one not supplied included, gives every code `font-unreadable`, since the walk shows its text no glyph.
        const probe = model.glyphs(new Uint8Array(0), 0, codespace);
        if (probe.kind !== 'glyphs') {
          for (const code of codes) {
            result.set(code, UNAVAILABLE['font-unreadable']);
          }
          return result;
        }
        const font = drawFont(model);
        let points = 0;
        for (const code of codes) {
          pollStop();
          const found = glyphOf(model, code, codespace);
          result.set(
            code,
            found.kind === 'none'
              ? found.value
              : outlines.outline(
                  { font, glyph: found.glyph },
                  counted => {
                    if (points + counted > settings.maxPathPoints) {
                      throw new ResourceLimitError(
                        'max-path-points',
                        `the glyph outlines of the call have more than maxPathPoints (${String(settings.maxPathPoints)}) points`,
                      );
                    }
                    points += counted;
                  },
                  (kept, bytes) => {
                    if (kept === undefined || !copies.has(kept)) {
                      copiesHeld?.reserve(bytes);
                      copiesBytes += bytes;
                      if (kept !== undefined) {
                        copies.add(kept);
                      }
                    }
                  },
                ),
          );
        }
        return result;
      });
    } finally {
      copiesHeld?.release(copiesBytes);
      releaseFonts?.();
      fonts.releaseHeld();
    }
  };

  const call = (font: GlyphOutlineFont, codes: Iterable<number>): ReadonlyMap<number, FontGlyphOutline> => {
    const value = readFont(font);
    const distinct = readCodes(codes);
    try {
      return withCappedDocumentOperation(document, cap, () => {
        const held = new HeldBytes(maxHeldBytes === undefined ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: CALL });
        const unnest = nestHeld(parts, held);
        try {
          // The holders take through the ledger only while it has a bound, its own or that of a call it runs inside.
          const holding = held.limited ? held : undefined;
          const release = holding === undefined ? undefined : holdDocument(parts, holding);
          try {
            // What the reader keeps across calls gives way to the call's other holders, as a font cache does.
            const cache = holding?.elastic(
              'The glyph outline cache',
              () => {
                reader.dropOutlines();
              },
              'call',
              GLYPH_OUTLINE_HELD,
            );
            const programs = holding?.elastic(
              'The glyph outline programs',
              bytes => {
                reader.dropPrograms(bytes);
              },
              'call',
            );
            // What the reader kept from earlier calls is dropped when it does not fit the call's bound.
            const kept = Math.ceil((reader.outlineCacheBytes * GLYPH_OUTLINE_HELD.numerator) / GLYPH_OUTLINE_HELD.denominator) + reader.programBytes;
            if (programs !== undefined && !programs.fitsAfterDropping(kept)) {
              reader.dropKept();
            }
            reader.beginCall(cache === undefined || programs === undefined ? undefined : { outlines: cache, programs });
            try {
              return read(value, distinct, holding);
            } finally {
              reader.endCall();
            }
          } finally {
            release?.();
          }
        } finally {
          unnest();
        }
      });
    } catch (error: unknown) {
      // What fontProvider threw, carried out of the reader, as walkGeometry throws it.
      if (error instanceof FontProviderError) {
        throw error.error;
      }
      throw error;
    }
  };

  // Whether a call of the reader is running, so that a call from inside it is refused.
  let calling = false;

  return (font, codes) => {
    if (calling) {
      throw new InvalidArgumentError(`${CALL}: the reader was called from inside one of its own calls`, 'glyph-outline-reentry');
    }
    calling = true;
    try {
      return call(font, codes);
    } finally {
      calling = false;
    }
  };
};
