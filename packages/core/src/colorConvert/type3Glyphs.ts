import type { DocumentInternals } from '../document/documentInternals.ts';
import type { EncodingTable } from '../font/encoding/simpleEncodings.ts';
import type { Descriptor } from '../font/fontDescriptor.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';

import { hexText } from '../bytes/hexText.ts';
import { simpleGlyphNames } from '../font/simpleFont.ts';
import { dictionaryOf, latin1Bytes, nameEquals } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { readContentByteSpans } from '../parse/contentOperations.ts';

// ISO 32000-1:2008, 9.6.6.3: a Type 3 font's glyph names come from its Encoding alone, so its font descriptor is not read for them.
export const NO_DESCRIPTOR: Descriptor = { dictionary: undefined, symbolic: false, nonsymbolic: false, missingWidth: 0 };

/** Whether something paints with the fill and with the stroke colour in force where it is painted. */
export interface Paints {
  readonly fill: boolean;
  readonly stroke: boolean;
}

const SHAPE_FILL = new Set(['f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'BI', 'Tj', 'TJ', "'", '"']);
const SHAPE_STROKE = new Set(['S', 's', 'B', 'B*', 'b', 'b*', 'Tj', 'TJ', "'", '"']);

/** What a d1 glyph paints with the colours of the text that shows it: its paths, inline image masks and text, and the names of the XObjects its Do operators paint, which its resources decide. */
export interface Shape {
  readonly paints: Paints;
  readonly names: ReadonlyArray<Uint8Array>;
}

// ISO 32000-1:2008, Table 113: a d1 glyph "specifies only shape", which its paths, image masks and anything it paints draw in the colours of the text that shows it; what text in it paints is not followed, so it counts as painting with both.
// An inline image that names a colour space is no mask, which a d1 glyph alone may paint, and where its data ends depends on the resources the name is looked up in, so content that holds one counts as painting with both whatever resources it is read with.
export const shapeOf = (bytes: StreamBytes, maxNesting: number): Shape => {
  let fill = false;
  let stroke = false;
  let spaces = 0;
  const names = new Map<string, Uint8Array>();
  const components: SpaceComponents = space => {
    spaces += space.kind === 'name' ? 1 : 0;
    return undefined;
  };
  for (const { operator, operands } of readContentByteSpans(bytes, maxNesting, undefined, components)) {
    if (spaces > 0) {
      return { paints: { fill: true, stroke: true }, names: [] };
    }
    fill ||= SHAPE_FILL.has(operator);
    stroke ||= SHAPE_STROKE.has(operator);
    const [name] = operands;
    if (operator === 'Do' && name?.kind === 'name') {
      names.set(hexText(name.bytes), name.bytes);
    }
  }
  return { paints: { fill, stroke }, names: [...names.values()] };
};

/** The procedure that glyph `name` of a Type 3 font names in `charProcs`, or null for a code without a name or whose name is not a key there, which paints nothing (ISO 32000-1:2008, 9.6.5 b). */
export const glyphProcedure = (charProcs: PdfDictionaryEntries, name: string | undefined): PdfReference | null => {
  const value = name === undefined ? undefined : charProcs.get(latin1Bytes(name));
  return value?.kind === 'reference' ? value : null;
};

type LookUp = (value: PdfDirectObject | undefined) => PdfObject | undefined;

const SUBTYPE = pdfName('Subtype').bytes;
const RESOURCES = pdfName('Resources').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;

/** The parts of a Type 3 font that say what its glyphs paint (ISO 32000-1:2008, 9.6.5, Table 112). */
export interface Type3Font {
  readonly entries: PdfDictionaryEntries;
  readonly charProcs: PdfDictionaryEntries;
  /** Its own Resources, or none for a font that takes the page's. */
  readonly resources: PdfDictionaryEntries | undefined;
}

/** The font that `value` is or refers to, or undefined when it is not a Type 3 font with glyphs. */
export const type3Font = (lookUp: LookUp, value: PdfDirectObject | undefined): Type3Font | undefined => {
  const entries = dictionaryOf(lookUp(value));
  if (entries === undefined || !nameEquals(lookUp(entries.get(SUBTYPE)), 'Type3')) {
    return undefined;
  }
  const charProcs = lookUp(entries.get(CHAR_PROCS));
  const resources = lookUp(entries.get(RESOURCES));
  return {
    entries,
    charProcs: charProcs?.kind === 'dictionary' ? charProcs.entries : new PdfDictionaryEntries(),
    resources: resources?.kind === 'dictionary' ? resources.entries : undefined,
  };
};

/** The glyph names of `font` by character code, whose Differences array is charged each time it is read. */
export const type3GlyphNames = (internals: DocumentInternals, { entries }: Type3Font): EncodingTable =>
  simpleGlyphNames({ source: internals, font: entries, subtype: 'Type3', descriptor: NO_DESCRIPTOR }).names;
