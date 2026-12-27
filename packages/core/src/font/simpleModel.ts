import type { Matrix } from '../number/matrix.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { EncodingTable } from './encoding/simpleEncodings.ts';
import type { FontEncodingSummary, FontGlyph, FontString, Rectangle, Type3Parts, VerticalExtent } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { LoadContext } from './loadContext.ts';
import type { Loaded, ModelParts } from './modelParts.ts';
import type { SimpleWidths } from './simpleFont.ts';
import type { Standard14Metrics } from './standard14.ts';
import type { ProcedureSummary } from './type3Procedures.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { dictionaryOf, latin1, latin1Bytes, numbersOf, presentValue } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { embeddedTablesOf, noteProgram } from './embeddedTables.ts';
import { glyphNameText } from './encoding/glyphNames.ts';
import { isPredefinedEncodingName } from './encoding/simpleEncodings.ts';
import { capHeight, readDescriptor, verticalExtent } from './fontDescriptor.ts';
import { withoutSubsetTag } from './fontValues.ts';
import { laterWith } from './loadContext.ts';
import {
  GLYPH_STORE_BYTES,
  NAME_BYTES,
  PROCEDURE_BYTES,
  SIMPLE_GLYPH_BYTES,
  STRING_GLYPH_STORE_BYTES,
  STRING_SIMPLE_GLYPH_BYTES,
  Taken,
  WIDTH_BYTES,
} from './modelBytes.ts';
import { THOUSANDTH } from './modelParts.ts';
import { simpleGlyphNames, simpleWidths } from './simpleFont.ts';
import { standard14Metrics } from './standard14.ts';
import { normalised, readProcedure } from './type3Procedures.ts';

const ENCODING = pdfName('Encoding').bytes;
const FONT_MATRIX = pdfName('FontMatrix').bytes;
const FONT_BBOX = pdfName('FontBBox').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const RESOURCES = pdfName('Resources').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;

const fontMatrixOf = (context: LoadContext, dictionary: PdfDictionaryEntries): Matrix => {
  const [a, b, c, d, e, f] = numbersOf(context.source, dictionary.get(FONT_MATRIX), 6) ?? [];
  const complete = a !== undefined && b !== undefined && c !== undefined && d !== undefined && e !== undefined && f !== undefined;
  if (complete) {
    return [a, b, c, d, e, f];
  }
  context.warnings.push({ code: 'font-unreadable', detail: 'the Type 3 FontMatrix is not an array of six numbers' });
  return THOUSANDTH;
};

// Table 112, FontBBox: "If all four elements of the rectangle are zero, a conforming reader shall make no assumptions about glyph sizes based on the font bounding box."
const fontBBoxOf = (context: LoadContext, dictionary: PdfDictionaryEntries): Rectangle | undefined => {
  const [x1, y1, x2, y2] = numbersOf(context.source, dictionary.get(FONT_BBOX), 4) ?? [];
  const complete = x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined;
  return complete && [x1, y1, x2, y2].some(value => value !== 0) ? normalised([x1, y1, x2, y2]) : undefined;
};

const standardWidths = (metrics: Standard14Metrics | undefined, names: EncodingTable): SimpleWidths => {
  if (metrics === undefined) {
    return undefined;
  }
  return {
    width: code => {
      const name = names[code];
      return name === undefined ? undefined : metrics.width(name);
    },
    entries: 0,
    problems: [],
    widest: 0,
  };
};

// A standard 14 font without a descriptor takes its vertical extent from the FontBBox of its bundled metrics.
const extentWithMetrics = (extent: VerticalExtent, metrics: Standard14Metrics | undefined): VerticalExtent =>
  extent.estimated && metrics !== undefined ? { descent: metrics.bbox[1], ascent: metrics.bbox[3], estimated: false } : extent;

// The length of a simple font's codes, single bytes (ISO 32000-1:2008, 9.6.1), as CMap `codeLengths` gives lengths.
const SINGLE_BYTE = 1;

// ISO 32000-1:2008, Table 111, Encoding: "a name or dictionary"; Table 114 gives the dictionary's BaseEncoding and Differences.
// A name other than the three predefined encodings is `other`, StandardEncoding included: Annex D, Table D.1, "Conforming readers shall not have a predefined encoding named StandardEncoding".
const simpleEncoding = (source: FontSource, value: PdfDirectObject | undefined, differences: number): FontEncodingSummary => {
  const encoding = presentValue(source.objects.deref(value));
  if (encoding === undefined) {
    return { kind: 'font-program' };
  }
  if (encoding.kind === 'name') {
    const text = latin1(encoding.bytes);
    const name = isPredefinedEncodingName(text) ? text : 'other';
    return { kind: 'named', name, bytes: encoding.bytes };
  }
  if (encoding.kind !== 'dictionary') {
    return { kind: 'unreadable', reason: 'the Encoding entry is not a name or a dictionary' };
  }
  const base = source.objects.deref(encoding.entries.get(BASE_ENCODING));
  return { kind: 'differences', base: base?.kind === 'name' ? base.bytes : undefined, differences };
};

/** The parts of the model of a font of any subtype but Type0, Type3 included. */
export const simpleModel = (context: LoadContext, loaded: Loaded): ModelParts => {
  const { source } = context;
  const { dictionary, subtype } = loaded;
  const descriptor = readDescriptor(source, dictionary);
  noteProgram(context, descriptor.dictionary);
  const input = { source, font: dictionary, subtype, descriptor };
  const { names, encoding, differences, glyphIndexNames, kept: keptNames, problems } = simpleGlyphNames(input);
  context.held(keptNames.names * NAME_BYTES + keptNames.characters);
  for (const detail of problems) {
    context.warnings.push({ code: 'font-unreadable', detail });
  }
  // Table 111 exempts the standard 14 fonts from Widths, and their widths then come from the bundled AFM metrics by glyph name; a Widths array, when present, is used as it is, and the metrics fill in what is damaged in it.
  const standard = subtype === 'Type1' && loaded.baseFont !== undefined ? standard14Metrics(latin1(loaded.baseFont)) : undefined;
  const metricWidths = standardWidths(standard, names);
  const widths = simpleWidths(input, metricWidths?.width) ?? metricWidths;
  for (const detail of widths?.problems ?? ['the font has no Widths array that holds a number']) {
    context.warnings.push({ code: 'widths-unknown', detail });
  }
  context.held((widths?.entries ?? 0) * WIDTH_BYTES);
  const glyphMatrix = subtype === 'Type3' ? fontMatrixOf(context, dictionary) : THOUSANDTH;
  const charProcs = dictionaryOf(source.objects.deref(dictionary.get(CHAR_PROCS)));
  const type3: Type3Parts | undefined =
    subtype === 'Type3'
      ? {
          charProcs,
          resources: dictionary.get(RESOURCES),
          // The shape of the Type 3 fonts Chromium prints, whose glyph `g0` is taken to be the source font's .notdef glyph as a house rule, since the file does not say so: a FontDescriptor, and every Differences name `g` followed by uppercase hexadecimal digits, the source font's glyph index.
          chromium: glyphIndexNames && descriptor.dictionary !== undefined,
          fontBBox: fontBBoxOf(context, dictionary),
          widest: Math.abs((widths?.widest ?? 0) * glyphMatrix[0]),
        }
      : undefined;
  const fontName = loaded.baseFont === undefined ? undefined : withoutSubsetTag(latin1(loaded.baseFont));
  const procedures = new Map<string, ProcedureSummary | undefined>();
  // A Type 3 glyph's procedure, read once per name; undefined when the name has none. 9.6.5: "If the name is not present as a key in CharProcs, no glyph shall be painted".
  const procedureOf = (name: string): ProcedureSummary | undefined => {
    if (!procedures.has(name)) {
      const summary = laterWith(context.recording, () => {
        const procedure = source.objects.deref(charProcs?.get(latin1Bytes(name)));
        return procedure?.kind === 'stream' ? readProcedure(source, procedure, context.streamHeld) : undefined;
      });
      procedures.set(name, summary);
      context.held(PROCEDURE_BYTES);
    }
    return procedures.get(name);
  };
  const glyphOf = (code: number): FontGlyph => {
    const name = names[code];
    const summary = type3 === undefined || name === undefined ? undefined : procedureOf(name);
    const missing = type3 !== undefined && (summary === undefined || (type3.chromium && name === 'g0'));
    const width = widths?.width(code);
    return {
      bytes: Uint8Array.of(code),
      code,
      valid: true,
      cid: undefined,
      gid: undefined,
      glyphName: name,
      notdef: name === '.notdef' || missing,
      empty: summary?.paints === false,
      type3Box: summary?.box,
      encodingText: name === undefined ? undefined : glyphNameText(name, fontName),
      // Table 112: Type 3 widths "shall be interpreted in glyph space as specified by FontMatrix"; "If FontMatrix specifies a rotation, only the horizontal component of the transformed width shall be used."
      width: width === undefined ? undefined : width * glyphMatrix[0],
      vertical: undefined,
      wordSpace: code === 32,
      cmapUnavailable: undefined,
    };
  };
  // A map rather than an array indexed by code, whose storage would follow the highest code shown rather than the glyphs kept, made when the first glyph is kept.
  let glyphs: Map<number, FontGlyph> | undefined;
  context.residency.onDrop.push(() => {
    glyphs = undefined;
  });
  // A glyph made for the string alone, outside `glyphs`, is taken through `taken` before it is made.
  const glyphFor = (store: Map<number, FontGlyph>, code: number, taken: Taken | undefined): FontGlyph => {
    let glyph = store.get(code);
    if (glyph === undefined) {
      if (store === glyphs) {
        glyph = glyphOf(code);
        context.held(SIMPLE_GLYPH_BYTES);
      } else {
        taken?.take(store.size === 0 ? STRING_GLYPH_STORE_BYTES + STRING_SIMPLE_GLYPH_BYTES : STRING_SIMPLE_GLYPH_BYTES);
        glyph = glyphOf(code);
      }
      store.set(code, glyph);
    }
    return glyph;
  };
  const kept = subtype === 'TrueType' ? descriptor.dictionary : undefined;
  return {
    descriptor: kept,
    codeLengths: SINGLE_BYTE,
    parts: {
      descendant: undefined,
      encoding: simpleEncoding(source, dictionary.get(ENCODING), differences),
      glyphEncoding: encoding,
      writingMode: 0,
      glyphMatrix,
      verticalExtent: extentWithMetrics(verticalExtent(source, descriptor.dictionary, subtype === 'Type3' ? dictionary.get(FONT_BBOX) : undefined), standard),
      capHeight: capHeight(source, descriptor.dictionary),
      collectionMap: undefined,
      type3,
      ...embeddedTablesOf(context, kept),
      glyphs: (string, maxGlyphs, _codespace, held): FontString => {
        if (string.length > maxGlyphs) {
          throw new ResourceLimitError('max-glyphs', `the shown string exceeds its remaining glyph budget (${String(maxGlyphs)})`);
        }
        let store = context.residency.kept ? glyphs : new Map<number, FontGlyph>();
        if (store === undefined) {
          store = new Map();
          glyphs = store;
          context.held(GLYPH_STORE_BYTES);
        }
        const taken = held === undefined || store === glyphs ? undefined : new Taken(held);
        const shown =
          taken === undefined
            ? [...string].map(code => glyphFor(store, code, undefined))
            : taken.during(() => [...string].map(code => glyphFor(store, code, taken)));
        return { kind: 'glyphs', glyphs: shown, held: taken?.bytes ?? 0 };
      },
    },
  };
};
