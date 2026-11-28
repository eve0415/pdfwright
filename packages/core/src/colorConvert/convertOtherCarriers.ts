import type { ContentOperand } from '../content/contentOperations.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../font/fontValues.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { NamedInlineImage } from './inlineResources.ts';
import type { OverprintNames, RewriteColorOptions } from './rewriteContent.ts';

import { createColorTransform } from '../color/createColorTransform.ts';
import { readContent } from '../content/contentOperations.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { decodedData } from '../font/fontValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';
import { walkResources } from '../resourceGraph/walkResources.ts';

import { deleteDiscarded } from './discardedObjects.ts';
import { addInlineXObjects } from './inlineResources.ts';
import { addOverprintStates, chooseOverprintNames } from './overprintResources.ts';
import { checkConversionRefusals } from './preflight.ts';
import { referenceKey } from './resourceCarriers.ts';
import { rewriteContentColors } from './rewriteContent.ts';

export interface OtherCarrierReport {
  readonly annotations: number;
  readonly appearances: number;
  readonly patterns: number;
  readonly glyphs: number;
}

interface StreamPlan {
  readonly reference: PdfReference;
  readonly stream: PdfStream;
  readonly data: Uint8Array;
  readonly resources: PdfDictionaryEntries;
  readonly names: OverprintNames;
  readonly overprintAdjustments: number;
  readonly inlineImages: ReadonlyArray<NamedInlineImage>;
  readonly kind: 'appearance' | 'pattern' | 'glyph';
}

interface AnnotationPlan {
  readonly reference: PdfReference;
  readonly dictionary: PdfDictionaryEntries;
  readonly discarded: ReadonlyArray<PdfReference>;
}

/** A glyph's converted content, the decoded length of its source, the names its content holds, its `resourcesText` for the categories that indirect objects hold, by their keys, and the `resourcesText` of each resource dictionary it has been converted with. */
interface GlyphResult {
  readonly bytes: Uint8Array;
  readonly length: number;
  readonly names: ReadonlyArray<Uint8Array>;
  readonly texts: Map<string, string | undefined>;
  readonly converted: Set<string>;
}

interface Scan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  readonly streams: Map<number, StreamPlan>;
  readonly glyphs: Map<number, GlyphResult>;
  /** The names each colour space object looks up, by `referenceKey`, as `spaceNames` gives them. */
  readonly spaceNames: Map<string, ReadonlyArray<Uint8Array> | undefined>;
  /** A number for each distinct `valueText` that comparing resources has read, and the number of each value read, as `valueNumber` gives them. */
  readonly valueNumbers: Map<string, number>;
  readonly numberedValues: WeakMap<PdfDirectObject, number>;
  readonly annotations: Array<AnnotationPlan>;
  /** Steps that converting glyphs again has taken, a step for each byte of a glyph converted after its first conversion. */
  reconverted: number;
}

const RESOURCES = pdfName('Resources').bytes;
const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const FONT = pdfName('Font').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const DEFAULT_SPACES = ['DefaultRGB', 'DefaultGray', 'DefaultCMYK'].map(name => pdfName(name).bytes);
const GLYPH_OVERPRINT_NAMES = { off: 'PWOPM0', on: 'PWOPM1' } as const satisfies OverprintNames;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const ANNOTS = pdfName('Annots').bytes;
const AP = pdfName('AP').bytes;
const MK = pdfName('MK').bytes;

const dictionaryOf = (value: PdfDirectObject | PdfStream | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

const numberOf = (value: PdfDirectObject): number => {
  if (value.kind === 'integer') {
    return value.value;
  }
  if (value.kind === 'real' && typeof value.value === 'number') {
    return value.value;
  }
  throw new ValidationError('annotation colour component is not numeric', 'color-space');
};

const nameOf = (value: PdfObject | undefined): string | undefined => (value?.kind === 'name' ? new TextDecoder('latin1').decode(value.bytes) : undefined);

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, index) => byte === right[index]);

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

const collectNames = (value: ContentOperand, names: Map<string, Uint8Array>): void => {
  if (value.kind === 'name') {
    names.set(latin1(value.bytes), value.bytes);
  } else if (value.kind === 'array') {
    for (const item of value.items) {
      collectNames(item, names);
    }
  } else if (value.kind === 'dictionary') {
    for (const [, item] of value.entries.entries()) {
      collectNames(item, names);
    }
  }
};

/** Each name that a glyph's operands and inline image parameters hold, once. */
const contentNames = (scan: Scan, bytes: Uint8Array): ReadonlyArray<Uint8Array> => {
  const names = new Map<string, Uint8Array>();
  for (const operation of readContent(bytes, scan.internals.maxNesting)) {
    for (const operand of [...operation.operands, ...(operation.inlineImage?.parameters ?? [])]) {
      collectNames(operand, names);
    }
  }
  return [...names.values()];
};

/** The names that resolving colour space `value` looks up in the ColorSpace category, following the positions `resolveSourceSpace` reads: the value itself when it is a name, and the base, alternate or underlying space of an Indexed, Separation, DeviceN or Pattern array. Undefined past the resolver's nesting limit. */
const spaceNames = (scan: Scan, value: PdfObject | undefined, depth: number): ReadonlyArray<Uint8Array> | undefined => {
  if (depth > 32) {
    return undefined;
  }
  if (value?.kind === 'reference') {
    const key = referenceKey(value);
    if (scan.spaceNames.has(key)) {
      return scan.spaceNames.get(key);
    }
    const names = spaceNames(scan, scan.internals.objects.deref(value), depth + 1);
    scan.spaceNames.set(key, names);
    return names;
  }
  if (value?.kind === 'name') {
    return [value.bytes];
  }
  if (value?.kind !== 'array') {
    return [];
  }
  const family = nameOf(scan.internals.objects.deref(value.items[0]));
  if (family === 'Indexed' || family === 'I' || family === 'Pattern') {
    return spaceNames(scan, value.items[1], depth + 1);
  }
  return family === 'Separation' || family === 'DeviceN' ? spaceNames(scan, value.items[2], depth + 1) : [];
};

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

/** Text that two values share exactly when `deepEqual` in strict mode finds them equal: without following references, with dictionary entries in key order. */
const valueText = (value: PdfDirectObject | undefined): string => {
  switch (value?.kind) {
    case undefined: {
      return '-';
    }
    case 'null': {
      return 'n';
    }
    case 'boolean': {
      return value.value ? 't' : 'f';
    }
    case 'integer': {
      return `i${String(value.value)}`;
    }
    case 'real': {
      return `r${String(typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator))}`;
    }
    case 'name': {
      return `/${hex(value.bytes)}`;
    }
    case 'invalid': {
      return `!${hex(value.bytes)}`;
    }
    case 'string': {
      return `${value.encoding === 'hex' ? 'h' : 'l'}${hex(value.bytes)}`;
    }
    case 'reference': {
      return `R${String(value.objectNumber)}.${String(value.generation)}`;
    }
    case 'array': {
      return `[${value.items.map(item => valueText(item)).join(',')}]`;
    }
    case 'dictionary': {
      return `<${[...value.entries.entries()]
        .map(([key, item]) => `${hex(key)}:${valueText(item)}`)
        .toSorted()
        .join(',')}>`;
    }
  }
};

/** Text that two values share exactly when their `valueText` is the same, read once for each value: the document's objects are parsed once and kept, and a value parsed again as part of an object that was dropped from that cache is read again once, which costs no more than parsing it did. */
const valueNumber = (scan: Scan, value: PdfDirectObject | undefined): string => {
  if (value === undefined) {
    return '-';
  }
  const known = scan.numberedValues.get(value);
  if (known !== undefined) {
    return String(known);
  }
  const text = valueText(value);
  const number = scan.valueNumbers.get(text) ?? scan.valueNumbers.size;
  scan.valueNumbers.set(text, number);
  scan.numberedValues.set(value, number);
  return String(number);
};

/** The part of `resourcesText` for ColorSpace category `spaces`, read for a glyph whose content holds `names`; undefined past the colour space resolver's nesting limit. */
const spacesText = (scan: Scan, names: ReadonlyArray<Uint8Array>, spaces: PdfDictionaryEntries | undefined): string | undefined => {
  const parts: Array<string> = [];
  const pending = [...names, ...DEFAULT_SPACES];
  const read = new Set<string>();
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const key = hex(name);
    if (read.has(key)) {
      continue;
    }
    read.add(key);
    const value = spaces?.get(name);
    parts.push(`${key}:${valueNumber(scan, value)}`);
    const inner = spaceNames(scan, value, 0);
    if (inner === undefined) {
      return undefined;
    }
    for (const innerName of inner) {
      pending.push(innerName);
    }
  }
  return parts.join(',');
};

/** The part of `resourcesText` for ExtGState category `states`, read for a glyph whose content holds `names`. */
const statesText = (scan: Scan, names: ReadonlyArray<Uint8Array>, states: PdfDictionaryEntries | undefined): string =>
  names.map(name => `${hex(name)}:${valueNumber(scan, states?.get(name))}`).join(',');

/** What `read` gives for category `key` of `resources`, kept for `glyph` by the category's reference when an indirect object holds it, which reads alike wherever it is named, so it is read once for each glyph rather than once for each font or page that names it. */
const categoryText = (
  scan: Scan,
  input: { glyph: Omit<GlyphResult, 'converted'>; resources: PdfDictionaryEntries; key: Uint8Array },
  read: (category: PdfDictionaryEntries | undefined) => string | undefined,
): string | undefined => {
  const { glyph, resources, key } = input;
  const value = resources.get(key);
  const known = value?.kind === 'reference' ? `${hex(key)} ${referenceKey(value)}` : undefined;
  if (known !== undefined && glyph.texts.has(known)) {
    return glyph.texts.get(known);
  }
  const category = scan.internals.objects.deref(value);
  const text = read(category?.kind === 'dictionary' ? category.entries : undefined);
  if (known !== undefined) {
    glyph.texts.set(known, text);
  }
  return text;
};

// Converting a glyph reads two categories of its resources: ColorSpace, where the colour spaces its operators and inline images name, the DeviceRGB default, and the names inside those colour spaces resolve, and ExtGState, where the states that gs selects resolve. Its XObject names only name generated image XObjects, which a glyph is refused for. Dictionaries that hold equal values for every such name therefore convert the glyph alike.
/** Text that two resource dictionaries share exactly when they hold equal values, compared without following references, for every name converting `glyph` reads in them; undefined past the colour space resolver's nesting limit, where no two dictionaries are taken to convert it alike. */
const resourcesText = (scan: Scan, glyph: Omit<GlyphResult, 'converted'>, resources: PdfDictionaryEntries): string | undefined => {
  const spaces = categoryText(scan, { glyph, resources, key: COLOR_SPACE }, category => spacesText(scan, glyph.names, category));
  const states = categoryText(scan, { glyph, resources, key: EXT_G_STATE }, category => statesText(scan, glyph.names, category));
  return spaces === undefined ? undefined : `${spaces}|${states ?? ''}`;
};

/** Plans the conversion of one content stream with `resources`. A glyph is converted again with each resource dictionary whose `resourcesText` it has not been converted with, because each font that shares a glyph, and each page whose resources a font without Resources reads, can name different resources; the texts are kept in a set, so each lookup costs the size of what the glyph names. Each conversion of a glyph after its first costs a step for each byte of the glyph, and more than maxDecodedBytes such steps throw ResourceLimitError, so the work of converting glyphs again stays within that of converting maxDecodedBytes of content once. */
const planStream = (scan: Scan, input: { reference: PdfReference; resources: PdfDictionaryEntries; kind: StreamPlan['kind'] }): void => {
  const { reference, resources, kind } = input;
  const earlier = kind === 'glyph' ? scan.glyphs.get(reference.objectNumber) : undefined;
  if (earlier === undefined && scan.streams.has(reference.objectNumber)) {
    return;
  }
  const stream = scan.internals.objects.deref(reference);
  if (stream?.kind !== 'stream') {
    throw new ValidationError(`${kind} is not a stream`, 'color-space');
  }
  const own = scan.internals.objects.deref(stream.dictionary.get(RESOURCES));
  const effective = own?.kind === 'dictionary' ? own.entries : resources;
  const text = earlier === undefined ? undefined : resourcesText(scan, earlier, effective);
  if (text !== undefined && earlier?.converted.has(text) === true) {
    return;
  }
  if (earlier !== undefined) {
    scan.reconverted += earlier.length;
    if (scan.reconverted > scan.internals.maxDecodedBytes) {
      throw new ResourceLimitError(
        `converting Type 3 glyphs again for other resources takes more than maxDecodedBytes (${String(scan.internals.maxDecodedBytes)}) steps`,
      );
    }
  }
  const bytes = decodedData(scan.internals, stream);
  if (typeof bytes === 'string') {
    throw new ValidationError(`${kind} content cannot be read: ${bytes}`, 'color-operator');
  }
  // A converted glyph that needs overprint states is refused below, so the names those states would take never reach its content and are not looked for.
  const names = kind === 'glyph' ? GLYPH_OVERPRINT_NAMES : chooseOverprintNames(scan.document, effective);
  const rewritten = rewriteContentColors(scan.document, bytes, { resources: effective, options: scan.options, overprintNames: names });
  if (rewritten.bytes.length > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError(`converted ${kind} exceeds maxDecodedBytes`);
  }
  // ISO 32000-1:2008, Table 112: glyph descriptions look names up in the font's Resources, or the page's when the font has none, never in the glyph stream, so a glyph cannot name the overprint states or image XObjects its conversion would add.
  if (kind === 'glyph' && rewritten.overprintAdjustments > 0) {
    throw new ValidationError('a converted Type 3 glyph would need overprint states that its font cannot name', 'overprint-mode-change');
  }
  if (kind === 'glyph' && rewritten.newInlineImages.length > 0) {
    throw new ValidationError('a converted Type 3 glyph would need an image XObject that its font cannot name', 'color-operator');
  }
  // One glyph stream can be written only once, so resources that convert it differently are refused before anything is written.
  if (earlier !== undefined) {
    if (!sameBytes(earlier.bytes, rewritten.bytes)) {
      throw new ValidationError('a Type 3 glyph converts differently with the resources of each font or page that uses it', 'color-operator');
    }
    if (text !== undefined) {
      earlier.converted.add(text);
    }
    return;
  }
  if (kind === 'glyph') {
    const glyph = { bytes: rewritten.bytes, length: bytes.length, names: contentNames(scan, bytes), texts: new Map<string, string | undefined>() };
    const first = resourcesText(scan, glyph, effective);
    scan.glyphs.set(reference.objectNumber, { ...glyph, converted: new Set(first === undefined ? [] : [first]) });
  }
  if (rewritten.operators === 0 && rewritten.overprintAdjustments === 0) {
    return;
  }
  scan.streams.set(reference.objectNumber, {
    reference,
    stream,
    data: deflateZlib(rewritten.bytes),
    resources: effective,
    names,
    overprintAdjustments: rewritten.overprintAdjustments,
    inlineImages: rewritten.newInlineImages,
    kind,
  });
};

const planPatternResources = (scan: Scan, resources: PdfDictionaryEntries): void => {
  const category = scan.internals.objects.deref(resources.get(PATTERN));
  if (category?.kind !== 'dictionary') {
    return;
  }
  for (const [, entry] of category.entries.entries()) {
    if (entry.kind !== 'reference') {
      continue;
    }
    const value = scan.internals.objects.deref(entry);
    if (value?.kind !== 'stream') {
      continue;
    }
    const patternType = value.dictionary.get(PATTERN_TYPE);
    const paintType = value.dictionary.get(PAINT_TYPE);
    // ISO 32000-1:2008, Table 75: a coloured tiling pattern specifies its colours in its content stream.
    if (patternType?.kind !== 'integer' || patternType.value !== 1) {
      continue;
    }
    if (paintType?.kind !== 'integer' || paintType.value !== 1) {
      continue;
    }
    planStream(scan, { reference: entry, resources, kind: 'pattern' });
  }
};

// ISO 32000-1:2008, Table 112: the glyph descriptions of a Type 3 font without Resources look names up in the resource dictionary of the page on which the font is used, so `page` is that page's, whichever resource dictionary selected the font.
const planFontGlyphs = (scan: Scan, entry: PdfDirectObject | undefined, page: PdfDictionaryEntries): void => {
  const dictionary = dictionaryOf(scan.internals.objects.deref(entry));
  if (dictionary === undefined || nameOf(scan.internals.objects.deref(dictionary.get(SUBTYPE))) !== 'Type3') {
    return;
  }
  const own = scan.internals.objects.deref(dictionary.get(RESOURCES));
  const effective = own?.kind === 'dictionary' ? own.entries : page;
  const glyphs = scan.internals.objects.deref(dictionary.get(CHAR_PROCS));
  if (glyphs?.kind !== 'dictionary') {
    return;
  }
  for (const [, glyph] of glyphs.entries.entries()) {
    if (glyph.kind !== 'reference') {
      continue;
    }
    const stream = scan.internals.objects.deref(glyph);
    if (stream?.kind !== 'stream') {
      continue;
    }
    const bytes = decodedData(scan.internals, stream);
    if (typeof bytes === 'string') {
      throw new ValidationError(`Type 3 glyph cannot be read: ${bytes}`, 'color-operator');
    }
    const [first] = readContent(bytes, scan.internals.maxNesting);
    if (first?.operator === 'd0') {
      planStream(scan, { reference: glyph, resources: effective, kind: 'glyph' });
    }
  }
};

const planGlyphs = (scan: Scan, resources: PdfDictionaryEntries, page: PdfDictionaryEntries): void => {
  const category = scan.internals.objects.deref(resources.get(FONT));
  for (const [, entry] of category?.kind === 'dictionary' ? category.entries.entries() : []) {
    planFontGlyphs(scan, entry, page);
  }
  // ISO 32000-1:2008, Table 58: a graphics state's Font entry is an array whose first element is an indirect reference to a font dictionary.
  const states = scan.internals.objects.deref(resources.get(EXT_G_STATE));
  for (const [, value] of states?.kind === 'dictionary' ? states.entries.entries() : []) {
    const font = scan.internals.objects.deref(dictionaryOf(scan.internals.objects.deref(value))?.get(FONT));
    if (font?.kind === 'array') {
      planFontGlyphs(scan, font.items[0], page);
    }
  }
};

const annotationColor = (scan: Scan, value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  // ISO 32000-1:2008, Table 164: three annotation colour components mean DeviceRGB; four mean DeviceCMYK.
  if (value?.kind !== 'array' || value.items.length !== 3) {
    return undefined;
  }
  const rgb = value.items.map(item => numberOf(item));
  if (rgb.every(component => component === 0) && scan.options.pureBlack !== 'convert') {
    return pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(0), pdfInteger(1)]);
  }
  const intent = scan.options.intent === undefined || scan.options.intent === 'document' ? 'relativeColorimetric' : scan.options.intent;
  const transform = createColorTransform({ kind: 'icc', profile: scan.options.sourceRgbProfile }, scan.options.outputProfile, {
    intent,
    blackPointCompensation: scan.options.blackPointCompensation !== false,
    lut8LabEncoding: scan.options.lut8LabEncoding ?? 'icc',
  });
  const result = new Float64Array(4);
  transform.convert(Float64Array.from(rgb), result);
  return pdfArray([...result].map(component => pdfReal(component)));
};

const replaceColor = (scan: Scan, dictionary: PdfDictionaryEntries, key: Uint8Array): boolean => {
  const converted = annotationColor(scan, dictionary.get(key));
  if (converted === undefined) {
    return false;
  }
  dictionary.set(key, converted);
  return true;
};

const planAppearances = (scan: Scan, dictionary: PdfDictionaryEntries, resources: PdfDictionaryEntries): void => {
  const appearances = scan.internals.objects.deref(dictionary.get(AP));
  if (appearances?.kind !== 'dictionary') {
    return;
  }
  for (const state of ['N', 'R', 'D']) {
    const entry = appearances.entries.get(pdfName(state).bytes);
    if (entry?.kind === 'reference') {
      const object = scan.internals.objects.deref(entry);
      if (object?.kind === 'stream') {
        planStream(scan, { reference: entry, resources, kind: 'appearance' });
        continue;
      }
    }
    const variants = scan.internals.objects.deref(entry);
    if (variants?.kind !== 'dictionary') {
      continue;
    }
    for (const [, appearance] of variants.entries.entries()) {
      if (appearance.kind === 'reference') {
        planStream(scan, { reference: appearance, resources, kind: 'appearance' });
      }
    }
  }
};

const planAnnotations = (scan: Scan, page: PdfReference, resources: PdfDictionaryEntries): void => {
  const owner = scan.internals.objects.deref(page);
  const pageDictionary = dictionaryOf(owner);
  const annotations = scan.internals.objects.deref(pageDictionary?.get(ANNOTS));
  if (annotations?.kind !== 'array') {
    return;
  }
  for (const entry of annotations.items) {
    if (entry.kind !== 'reference') {
      continue;
    }
    const annotation = scan.internals.objects.deref(entry);
    if (annotation?.kind !== 'dictionary') {
      continue;
    }
    planAppearances(scan, annotation.entries, resources);
    const dictionary = new PdfDictionaryEntries(annotation.entries.entries());
    let changed = replaceColor(scan, dictionary, pdfName('C').bytes);
    changed = replaceColor(scan, dictionary, pdfName('IC').bytes) || changed;
    const oldMk = dictionary.get(MK);
    const mk = scan.internals.objects.deref(oldMk);
    const discarded: Array<PdfReference> = [];
    if (mk?.kind === 'dictionary') {
      const mapped = new PdfDictionaryEntries(mk.entries.entries());
      const background = replaceColor(scan, mapped, pdfName('BG').bytes);
      const border = replaceColor(scan, mapped, pdfName('BC').bytes);
      if (background || border) {
        if (oldMk?.kind === 'reference') {
          discarded.push(oldMk);
        }
        dictionary.set(MK, pdfDictionary(mapped));
        changed = true;
      }
    }
    if (changed) {
      scan.annotations.push({ reference: entry, dictionary, discarded });
    }
  }
};

const apply = (scan: Scan): OtherCarrierReport => {
  const discarded: Array<PdfReference> = [];
  for (const plan of scan.streams.values()) {
    const dictionary = new PdfDictionaryEntries(plan.stream.dictionary.entries());
    dictionary.set(FILTER, pdfName('FlateDecode'));
    dictionary.delete(DECODE_PARMS);
    if (plan.overprintAdjustments > 0 || plan.inlineImages.length > 0) {
      const resources = new PdfDictionaryEntries(plan.resources.entries());
      if (plan.overprintAdjustments > 0) {
        addOverprintStates(scan.document, resources, plan.names);
      }
      addInlineXObjects(scan.document, resources, plan.inlineImages);
      const oldResources = dictionary.get(RESOURCES);
      if (oldResources?.kind === 'reference') {
        discarded.push(oldResources);
      }
      dictionary.set(RESOURCES, pdfDictionary(resources));
    }
    scan.document.set(plan.reference, { kind: 'stream', dictionary, data: plan.data });
  }
  for (const plan of scan.annotations) {
    scan.document.set(plan.reference, pdfDictionary(plan.dictionary));
    discarded.push(...plan.discarded);
  }
  if (scan.streams.size > 0 || scan.annotations.length > 0) {
    deleteDiscarded(scan.document, scan.internals, discarded);
    scan.internals.objects.requireFullRewrite('color-conversion');
  }
  const kinds = [...scan.streams.values()].map(plan => plan.kind);
  return {
    annotations: scan.annotations.length,
    appearances: kinds.filter(kind => kind === 'appearance').length,
    patterns: kinds.filter(kind => kind === 'pattern').length,
    glyphs: kinds.filter(kind => kind === 'glyph').length,
  };
};

/**
 * Converts colours in annotation appearances and arrays, coloured tiling patterns, and the d0 glyphs of Type 3 fonts in Font resources or selected by a graphics state.
 * A glyph is read with its font's Resources, or with the page's when the font has none.
 * Throws ValidationError `color-operator` before writing anything when the resources of the fonts or pages that use a glyph convert it differently, or when a converted glyph would need an image XObject, and `overprint-mode-change` when it would need overprint states.
 * A glyph that fonts or pages share is converted again for each resource dictionary whose entries for the names it reads differ, references compared by the object they name; each conversion after its first costs a step per byte of the glyph, and more than the document's maxDecodedBytes steps throw ResourceLimitError before anything is written.
 */
export const convertOtherCarriers = (document: LoadedDocument, options: RewriteColorOptions): OtherCarrierReport => {
  checkConversionRefusals(document, options.outputProfile);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const scan: Scan = {
    document,
    internals,
    options,
    streams: new Map(),
    glyphs: new Map(),
    spaceNames: new Map(),
    valueNumbers: new Map(),
    numberedValues: new WeakMap(),
    annotations: [],
    reconverted: 0,
  };
  for (let page = 0; page < document.pageCount; page++) {
    const entry = internals.pages[page];
    if (entry === undefined) {
      throw new ValidationError('page entry is missing', 'color-space');
    }
    const effective = document.page(page).resources();
    const resources: PdfDirectObject = pdfDictionary(effective);
    const unreadable = walkResources(internals, entry, {
      resources,
      visit: visit => {
        planPatternResources(scan, visit.resources);
        planGlyphs(scan, visit.resources, effective);
      },
    });
    if (unreadable.length > 0) {
      throw new ValidationError('painted resources cannot be read', 'unreadable-resource');
    }
    planAnnotations(scan, entry.reference, effective);
  }
  return apply(scan);
};
