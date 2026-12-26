import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { CMap } from './cmap/cmap.ts';
import type { UnicodeText } from './cmap/codeMappings.ts';
import type { FontGlyph, FontModel } from './fontModel.ts';
import type { LoadContext } from './loadContext.ts';
import type { Loaded } from './modelParts.ts';

import { presentValue } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

import { MAX_TO_UNICODE_UNITS } from './cmap/parseCMap.ts';
import { cmapWarnings } from './loadContext.ts';

const TO_UNICODE = pdfName('ToUnicode').bytes;

/** ISO 32000-1:2008, 9.10.3: a ToUnicode CMap is a stream; any other value is not defined there and reads as unreadable. */
export const readToUnicode = (context: LoadContext, dictionary: PdfDictionaryEntries): Pick<Loaded, 'toUnicode' | 'toUnicodeState'> => {
  const value = dictionary.get(TO_UNICODE);
  if (value === undefined || context.unicodeMaps === 'skip') {
    return { toUnicode: undefined, toUnicodeState: 'absent' };
  }
  // The resolver reads the CMap through the document, not through this font's source, and keeps it as first parsed; the stream's own object is what an edit that replaces it with another kind of value changes.
  if (value.kind === 'reference') {
    context.recording?.reads.add(value.objectNumber);
  }
  const result = context.cmaps.stream(value);
  if (result.kind !== 'cmap' && presentValue(context.source.objects.deref(value)) === undefined) {
    return { toUnicode: undefined, toUnicodeState: 'absent' };
  }
  const loaded: Pick<Loaded, 'toUnicode' | 'toUnicodeState'> =
    result.kind === 'cmap' ? { toUnicode: result.cmap, toUnicodeState: 'present' } : { toUnicode: undefined, toUnicodeState: 'unreadable' };
  if (!context.includeToUnicodeWarnings) {
    return loaded;
  }
  if (result.kind !== 'cmap') {
    context.warnings.push({
      code: 'to-unicode-unreadable',
      detail: result.kind === 'unreadable' ? result.reason : `the CMap ${result.name} is not available`,
    });
    return loaded;
  }
  const { cmap, problems } = result;
  if (!problems.empty) {
    context.warnings.push(() =>
      cmapWarnings(context, problems, problem => ({
        code: problem.kind === 'range-overflow' ? 'to-unicode-range-overflow' : 'to-unicode-unreadable',
        detail: problem.detail,
      })),
    );
  }
  const { truncated } = cmap;
  if (truncated > 0) {
    context.warnings.push({
      code: 'to-unicode-unreadable',
      detail: `${String(truncated)} ${truncated === 1 ? 'destination is' : 'destinations are'} longer than ${String(MAX_TO_UNICODE_UNITS)} code units and cut to ${truncated === 1 ? 'its' : 'their'} first ${String(MAX_TO_UNICODE_UNITS)}`,
    });
  }
  return loaded;
};

// The processed bytes reading one code's ToUnicode text charges: 2 for each UTF-16 code unit of the text and 96 for the string's headers and the entry that keeps it.
// Measured in Node 26 over 8,192 to 65,536 distinct codes of one bfrange, and over 16,384 codes mapped one bfchar each or by bfranges of two codes, a text of one two-byte code unit held at most 84 bytes with its entry and a text of 512, flattened or not, at most 1,113 bytes: at most 0.86 and 0.99 bytes held for each byte charged.
const TEXT_UNIT_BYTES = 2;
const TEXT_ENTRY_BYTES = 96;
const MISS_BYTES = 80;

// The lengths in bytes that `lengths`, as CMap `codeLengths` gives them, holds.
const byteLengths = (lengths: number): ReadonlyArray<number> => [1, 2, 3, 4].filter(length => (lengths & (1 << (length - 1))) !== 0);

// The text a ToUnicode CMap maps a code to. ISO 32000-1:2008, 9.10.3 has the CMap map the font's codes, and codes of different lengths are different codes (9.7.6.2), but some producers write the 1-byte codes of a simple font as 2-byte codes, or the reverse, and other readers look a code up by its value alone. So where the CMap maps no code of the code's length, a code of another length with the same value, the shortest first, gives the text.
const unicodeTextOf = (cmap: CMap, { code, bytes }: FontGlyph): UnicodeText | undefined => {
  if (cmap.unicodeLengths === 0 || (cmap.unicodeLengths & (1 << (bytes.length - 1))) !== 0) {
    return cmap.unicodeText({ value: code, length: bytes.length });
  }
  for (const length of byteLengths(cmap.unicodeLengths)) {
    const text = cmap.unicodeText({ value: code, length });
    if (text !== undefined) {
      return text;
    }
  }
  return undefined;
};

/** Warns of a ToUnicode CMap that maps codes, but none of a length the font's codes have, so that every text it gives is found by value alone (`unicodeTextOf`). */
export const checkToUnicodeLengths = (context: LoadContext, cmap: CMap | undefined, codeLengths: number): void => {
  const mapped = cmap?.unicodeLengths ?? 0;
  if (!context.includeToUnicodeWarnings || mapped === 0 || codeLengths === 0 || (mapped & codeLengths) !== 0) {
    return;
  }
  context.warnings.push({
    code: 'to-unicode-unreadable',
    detail: `the CMap maps codes of length ${byteLengths(mapped).join(' or ')} and the font's codes have length ${byteLengths(codeLengths).join(' or ')}, so they are matched by value`,
  });
};

/** Each distinct code's ToUnicode text, charged when first asked for and built then from a string destination. While the model is kept, the text is kept with it and reported to `held` at the bytes it was charged; a code the CMap does not map is kept as null, uncharged, and reported at MISS_BYTES: measured in Node 26 over 1,000 to 1,000,000 distinct codes of one to four bytes, such an entry held at most 73 bytes. Once the model is dropped, the texts are emptied and each read builds and charges its text again. */
export const toUnicodeTextOf = (context: LoadContext, cmap: CMap | undefined): FontModel['toUnicodeText'] => {
  const kept = new Map<number, string | null>();
  context.residency.onDrop.push(() => {
    kept.clear();
  });
  return glyph => {
    if (cmap === undefined) {
      return undefined;
    }
    // Codes of different lengths are different codes (9.7.6.2), so the key carries the length, 1 to 4, below the value.
    const key = glyph.code * 4 + glyph.bytes.length - 1;
    const found = kept.get(key);
    if (found !== undefined) {
      return found ?? undefined;
    }
    const mapped = unicodeTextOf(cmap, glyph);
    if (mapped === undefined) {
      if (context.residency.kept) {
        kept.set(key, null);
        context.held(MISS_BYTES);
      }
      return undefined;
    }
    const charge = TEXT_UNIT_BYTES * mapped.units + TEXT_ENTRY_BYTES;
    currentMeter().charge(charge);
    const text = mapped.text();
    if (context.residency.kept) {
      kept.set(key, text);
      context.held(charge);
    }
    return text;
  };
};
