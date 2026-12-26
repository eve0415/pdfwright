import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { FontModel, FontSubtype, FontWarning } from './fontModel.ts';
import type { LoadContext } from './loadContext.ts';
import type { Loaded } from './modelParts.ts';

import { dictionaryOf, nameOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';

import { compositeModel } from './compositeModel.ts';
import { embeddedTablesOf } from './embeddedTables.ts';
import { ESTIMATED_EXTENT } from './fontDescriptor.ts';
import { COMPOSITE_FONT_BYTES, FONT_BYTES } from './modelBytes.ts';
import { directBytes, withoutMetricArrays } from './modelDictionaries.ts';
import { THOUSANDTH } from './modelParts.ts';
import { simpleModel } from './simpleModel.ts';
import { checkToUnicodeLengths, readToUnicode, toUnicodeTextOf } from './toUnicode.ts';

const SUBTYPE = pdfName('Subtype').bytes;
const BASE_FONT = pdfName('BaseFont').bytes;

const subtypeOf = (name: string | undefined): FontSubtype =>
  name === 'Type0' || name === 'Type1' || name === 'MMType1' || name === 'TrueType' || name === 'Type3' ? name : 'other';

/** Loads the font `value` gives, as `context` reads and counts it; damage becomes a warning on the model. */
export const loadFont = (
  context: LoadContext,
  value: PdfDirectObject,
  { key, identity, identitySerial, reads, loadRevision }: Pick<FontModel, 'key' | 'identity' | 'identitySerial' | 'reads' | 'loadRevision'>,
): FontModel => {
  const { source } = context;
  const reference = value.kind === 'reference' ? value : undefined;
  const dictionary = dictionaryOf(source.objects.deref(value));
  if (dictionary === undefined) {
    const reason = 'the font is not a dictionary';
    context.held(FONT_BYTES);
    const empty = new PdfDictionaryEntries();
    return {
      key,
      reference,
      dictionary: empty,
      written: empty,
      subtype: 'other',
      descendant: undefined,
      baseFont: undefined,
      writingMode: 0,
      glyphMatrix: THOUSANDTH,
      verticalExtent: ESTIMATED_EXTENT,
      capHeight: undefined,
      toUnicode: 'absent',
      encoding: { kind: 'unreadable', reason },
      glyphEncoding: undefined,
      collectionMap: undefined,
      type3: undefined,
      ...embeddedTablesOf(context),
      warnings: [{ code: 'font-unreadable', detail: reason }],
      identity,
      identitySerial,
      reads,
      loadRevision,
      toUnicodeText: () => undefined,
      glyphs: () => ({ kind: 'undecodable', reason }),
    };
  }
  const baseFont = source.objects.deref(dictionary.get(BASE_FONT));
  const subtypeName = nameOf(source.objects.deref(dictionary.get(SUBTYPE)));
  const subtype = subtypeOf(subtypeName);
  const loaded: Loaded = {
    key,
    reference,
    dictionary,
    subtype,
    baseFont: baseFont?.kind === 'name' ? baseFont.bytes : undefined,
    ...readToUnicode(context, dictionary),
  };
  const { parts, descriptor, codeLengths } = subtype === 'Type0' ? compositeModel(context, loaded) : simpleModel(context, loaded);
  checkToUnicodeLengths(context, loaded.toUnicode, codeLengths);
  if (context.counts) {
    context.held(
      (subtype === 'Type0' ? COMPOSITE_FONT_BYTES : FONT_BYTES) +
        directBytes(context, dictionary, parts.descendant?.dictionary, [parts.type3?.charProcs, descriptor]),
    );
  }
  const fields = {
    key,
    reference,
    subtype,
    baseFont: loaded.baseFont,
    toUnicode: loaded.toUnicodeState,
    toUnicodeText: toUnicodeTextOf(context, loaded.toUnicode),
    identity,
    identitySerial,
    reads,
    loadRevision,
    ...parts,
    ...withoutMetricArrays(context, { dictionary, descendant: parts.descendant, direct: reference === undefined }),
  };
  const own = context.warnings.filter(warning => typeof warning !== 'function');
  if (own.length === context.warnings.length) {
    return { ...fields, warnings: own };
  }
  return {
    ...fields,
    get warnings(): ReadonlyArray<FontWarning> {
      return context.warnings.flatMap(warning => (typeof warning === 'function' ? [...warning()] : [warning]));
    },
  };
};
