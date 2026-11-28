import type { ColorSource, ColorTransform } from '../color/createColorTransform.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { EncodingTable } from '../font/encoding/simpleEncodings.ts';
import type { Descriptor } from '../font/fontDescriptor.ts';
import type { PdfStream } from '../font/fontValues.ts';
import type { PdfFunctionReader } from '../function/pdfFunction.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { CarrierSeen, ResourceCarrier } from './resourceCarriers.ts';
import type { ColorEntryState, RewriteColorOptions, ShadingUse, TextFont, TextUse } from './rewriteContent.ts';
import type { ConvertedCmykFunction } from './stitchCmykFunction.ts';

import { createColorTransform } from '../color/createColorTransform.ts';
import { readContent } from '../content/contentOperations.ts';
import { pageContent } from '../content/pageContent.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodeStream } from '../filter/decodeStream.ts';
import { decodedData } from '../font/fontValues.ts';
import { simpleGlyphNames } from '../font/simpleFont.ts';
import { createPdfFunctionReader } from '../function/pdfFunction.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReal } from '../object/pdfObject.ts';
import { walkResources } from '../resourceGraph/walkResources.ts';

import { combineContentStreams } from './combinedContent.ts';
import { deleteDiscarded, discardedFunctionObjects } from './discardedObjects.ts';
import { checkConversionRefusals } from './preflight.ts';
import { CarrierReplacement, carrierSeen, directFontKey, pageHolderKey, referenceKey, resourceCarriers } from './resourceCarriers.ts';
import { contentUses } from './rewriteContent.ts';
import { sampleCmykFunction } from './sampleCmykFunction.ts';
import { resolveSourceSpace } from './sourceSpace.ts';
import { stitchCmykFunction, writeCmykFunction } from './stitchCmykFunction.ts';

export interface ShadingConversionReport {
  readonly shadings: number;
  readonly approximations: ReadonlyArray<{ readonly maxDeltaE2000: number }>;
}

interface ShadingContext {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly options: RewriteColorOptions;
  readonly intent?: RenderingIntent | undefined;
}

interface ShadingUsage {
  readonly indirect: Map<number, RenderingIntent>;
  readonly direct: Map<string, RenderingIntent>;
  readonly activeForms: Set<number>;
  /** The form, pattern and glyph scans already made, by stream, the scope its names resolve in, the intent it starts with, whether that intent is unknown and the Type 3 font it starts with; another scan with the same key records the same uses, so it is skipped. Every part is a resource of the document or one of a few values rather than a name content chooses, so each stream is scanned a number of times bounded by the document's resources however many paths and names reach it. */
  readonly scanned: Set<string>;
  /** Whether any page or carrier names a shading, without which the content of the patterns that content paints with and of the glyphs it shows cannot use one. */
  readonly shaded: boolean;
  /** The glyph names of each Type 3 font that text shows, by character code, keyed by the font's identity. */
  readonly glyphNames: Map<string, EncodingTable>;
  /** Pattern and glyph content that scans found painted or shown and have yet to scan, which is scanned from a list rather than by recursion so that patterns and glyphs nested to any depth do not deepen the call stack. */
  readonly pending: Array<UsageStream>;
  /** The streams, by object number, the CharProcs dictionaries, by object number or by the font dictionary that holds one directly, and the indirect Differences arrays and Encodings, by object number, that scans have read. */
  readonly read: Set<number | PdfObject>;
  /** The glyph procedures, by object number, that start with something other than d0, which scans skip without reading them again. */
  readonly shapes: Set<number>;
  /** The document's maxDecodedBytes, the most steps that reading again may take: a step is a byte of a stream read again, an entry of a CharProcs dictionary walked again, or an item of a Differences array walked again or held by a font stored directly in a Font category. */
  readonly maxRereads: number;
  rereads: number;
  /** The objects that scans look up, by `referenceKey`, each read once for a conversion, because the parsed object cache parses an object too large for it again on each lookup: the categories, graphics states, forms, fonts, patterns and d0 glyph procedures that scans reach, so a conversion keeps each object of the document at most once. */
  readonly objects: Map<string, PdfObject | undefined>;
}

const newUsage = (maxRereads: number, shaded: boolean): ShadingUsage => ({
  indirect: new Map(),
  direct: new Map(),
  activeForms: new Set(),
  scanned: new Set(),
  shaded,
  glyphNames: new Map(),
  pending: [],
  read: new Set(),
  shapes: new Set(),
  maxRereads,
  rereads: 0,
  objects: new Map(),
});

/** `value`, or the object it refers to, read once for each conversion. */
const lookUp = (usage: ShadingUsage, internals: DocumentInternals, value: PdfDirectObject | undefined): PdfObject | undefined => {
  if (value?.kind !== 'reference') {
    return value;
  }
  const key = referenceKey(value);
  if (usage.objects.has(key)) {
    return usage.objects.get(key);
  }
  const object = internals.objects.deref(value);
  usage.objects.set(key, object);
  return object;
};

// A stream is scanned once for every scan key that reaches it, which the document's resources bound, but one stream can sit behind many keys, so every read after the first is charged and the reads of one conversion stay within maxDecodedBytes steps beyond reading each stream once.
const step = (usage: ShadingUsage, steps: number): void => {
  usage.rereads += steps;
  if (usage.rereads > usage.maxRereads) {
    throw new ResourceLimitError(`reading content again for the shading scan takes more than maxDecodedBytes (${String(usage.maxRereads)}) steps`);
  }
};

/** Records that a scan reads `read`, which costs `steps` when a scan read it before. */
const readAgain = (usage: ShadingUsage, read: number | PdfObject, steps: number): void => {
  if (usage.read.has(read)) {
    step(usage, steps);
  }
  usage.read.add(read);
};

/** The decoded data of `stream`, with its Filter and DecodeParms looked up once for the conversion, or the reason it cannot be decoded, as `decodedData` gives it. */
const scanData = (usage: ShadingUsage, internals: DocumentInternals, stream: PdfStream): Uint8Array | string => {
  try {
    return decodeStream(stream, {
      maxDecodedBytes: internals.maxDecodedBytes,
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; the scan of the data reports what it lacks.
      },
      deref: value => lookUp(usage, internals, value),
    });
  } catch (error) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return error.message;
    }
    throw error;
  }
};

const readStream = (usage: ShadingUsage, internals: DocumentInternals, reference: PdfReference, stream: PdfStream, what: string): Uint8Array => {
  const data = scanData(usage, internals, stream);
  if (typeof data === 'string') {
    throw new ValidationError(`${what} cannot be read: ${data}`, 'color-operator');
  }
  readAgain(usage, reference.objectNumber, data.length);
  return data;
};

/** The content of glyph procedure `glyph` when it starts with d0, or undefined. The procedure is looked up once for the conversion, and one that starts with d1 is not kept. */
const glyphContent = (usage: ShadingUsage, internals: DocumentInternals, glyph: PdfDirectObject | undefined): Uint8Array | undefined => {
  const procedure = glyph?.kind !== 'reference' || usage.shapes.has(glyph.objectNumber) ? undefined : lookUp(usage, internals, glyph);
  if (glyph?.kind !== 'reference' || procedure?.kind !== 'stream') {
    return undefined;
  }
  const data = readStream(usage, internals, glyph, procedure, 'Type 3 glyph');
  // A glyph that starts with d1 describes only a shape and takes its colour from the text that shows it, so it is read once.
  const [first] = readContent(data, internals.maxNesting);
  if (first?.operator !== 'd0') {
    usage.shapes.add(glyph.objectNumber);
    usage.objects.delete(referenceKey(glyph));
    return undefined;
  }
  return data;
};

interface ShadingPlan {
  readonly reference: PdfReference | undefined;
  readonly shading: Extract<PdfObject, { kind: 'dictionary' }>;
  readonly sampled: ConvertedCmykFunction;
  readonly background: PdfDirectObject | undefined;
  readonly discarded: ReadonlyArray<PdfReference>;
}

interface DirectShadingPlan {
  readonly page: PdfReference;
  readonly resources: PdfDictionaryEntries;
  readonly name: Uint8Array;
  readonly shading: ShadingPlan;
}

interface CarrierShadingPlan {
  readonly carrier: ResourceCarrier;
  readonly resources: PdfDictionaryEntries;
  readonly name: Uint8Array;
  readonly shading: ShadingPlan;
}

interface PatternShadingPlan {
  readonly pattern: PdfReference;
  readonly shading: ShadingPlan;
}

const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const FUNCTION = pdfName('Function').bytes;
const DOMAIN = pdfName('Domain').bytes;
const BACKGROUND = pdfName('Background').bytes;
const RESOURCES = pdfName('Resources').bytes;
const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const FONT = pdfName('Font').bytes;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

// A scope is a page or form reference, or a carrier key, which for an indirect carrier is the same `referenceKey`. Scopes and names can both contain spaces, so the name is written in hexadecimal, which has none, and the key's last space separates the two.
const useKey = (scope: string, name: Uint8Array): string => `${scope} ${hex(name)}`;

const rememberIntent = <Key>(values: Map<Key, RenderingIntent>, key: Key, intent: RenderingIntent): void => {
  const previous = values.get(key);
  if (previous !== undefined && previous !== intent) {
    throw new ValidationError('one shading is used with different rendering intents', 'color-space');
  }
  values.set(key, intent);
};

const recordShadingUses = (
  input: { context: ShadingContext; scope: string; uses: ReadonlyArray<ShadingUse>; startUnknown: boolean },
  usage: ShadingUsage,
): void => {
  const { context, scope, uses, startUnknown } = input;
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const category = lookUp(usage, internals, context.resources.get(SHADING));
  if (category?.kind !== 'dictionary') {
    return;
  }
  for (const use of uses) {
    if (startUnknown && use.inherited) {
      continue;
    }
    const value = category.entries.get(use.name);
    if (value?.kind === 'reference') {
      rememberIntent(usage.indirect, value.objectNumber, use.intent);
    } else if (value?.kind === 'dictionary') {
      rememberIntent(usage.direct, useKey(scope, use.name), use.intent);
    }
  }
};

interface UsageStream {
  readonly context: ShadingContext;
  /** Which resource dictionary the content's names resolve in: the scope of the page, carrier or form whose own Resources `context.resources` is, under which a direct shading the content paints is recorded. */
  readonly resourceScope: string;
  readonly bytes: Uint8Array;
  readonly usage: ShadingUsage;
  readonly initialState?: ColorEntryState | undefined;
  /** The content starts with an intent this scan does not know, the intent of the text-showing operator that shows a Type 3 glyph or of the start of the stream that paints with a tiling pattern, so a use that keeps it is not recorded here; the scan from that operator or stream records it. */
  readonly startUnknown: boolean;
  /** The key of the page or carrier whose own resource dictionary `context.resources` is, as `directFontKey` takes it. */
  readonly holder: string;
  /** The holder of the resource dictionary in which Tf selected the font that `initialState` holds. */
  readonly fontHolder: string;
  /** The page the content is painted on, whose resources the glyphs of a Type 3 font without Resources name. */
  readonly page: UsagePage;
  /** The content is a glyph of a Type 3 font without Resources that content whose names do not resolve in the page's resources shows; that content is scanned once however many pages reach it, so the glyph's names resolve in the resources of pages it was not scanned for. */
  readonly namesOtherPages?: boolean | undefined;
}

interface UsagePage {
  readonly resources: PdfDictionaryEntries;
  readonly scope: string;
  readonly holder: string;
}

/** The holder of the resource dictionary in which Tf selected `font`, for content scanned as `stream`: the one it started with when `font` is the font it started with, else its own, because the content selected it. Holders that share one indirect Resources share its dictionary, so the dictionary does not tell them apart. */
const fontHolderOf = (stream: UsageStream, font: TextFont | undefined): string => (font === stream.initialState?.font ? stream.fontHolder : stream.holder);

/** The Type 3 font content starts with, for scan keys: its identity when it is a font whose glyphs scans follow, and one text for every other font or name, whose text a scan does not follow. */
const fontKey = (stream: UsageStream, font: TextFont | undefined): string => (font === undefined ? '-' : (shownType3(stream, font)?.identity ?? '-'));

const PAINT_TYPE = pdfName('PaintType').bytes;

const integerIs = (value: PdfObject | undefined, expected: number): boolean => value?.kind === 'integer' && value.value === expected;

// ISO 32000-1:2008, 8.7.3.1: a tiling pattern's cell is painted after the reader "Installs the graphics state that was in effect at the beginning of the pattern’s parent content stream", the stream whose scn or SCN chose it, so its content starts with the state `stream` started with.
const queuePatterns = (stream: UsageStream, names: ReadonlyArray<Uint8Array>): void => {
  const { context, usage } = stream;
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const category = usage.shaded ? lookUp(usage, internals, context.resources.get(PATTERN)) : undefined;
  if (category?.kind !== 'dictionary') {
    return;
  }
  for (const name of names) {
    const reference = category.entries.get(name);
    const pattern = reference?.kind === 'reference' ? lookUp(usage, internals, reference) : undefined;
    // ISO 32000-1:2008, Table 75: a coloured tiling pattern (PaintType 1) specifies its colours in its content stream.
    if (
      reference?.kind !== 'reference' ||
      pattern?.kind !== 'stream' ||
      !integerIs(lookUp(usage, internals, pattern.dictionary.get(PATTERN_TYPE)), 1) ||
      !integerIs(lookUp(usage, internals, pattern.dictionary.get(PAINT_TYPE)), 1)
    ) {
      continue;
    }
    const own = lookUp(usage, internals, pattern.dictionary.get(RESOURCES));
    const resources = own?.kind === 'dictionary' ? own.entries : context.resources;
    const patternScope = own?.kind === 'dictionary' ? referenceKey(reference) : stream.resourceScope;
    const key = [
      referenceKey(reference),
      'pattern',
      patternScope,
      stream.initialState?.intent ?? 'relativeColorimetric',
      String(stream.startUnknown),
      fontKey(stream, stream.initialState?.font),
    ].join(' ');
    if (usage.scanned.has(key)) {
      continue;
    }
    usage.scanned.add(key);
    const data = readStream(usage, internals, reference, pattern, 'tiling pattern content');
    usage.pending.push({
      context: { document: context.document, resources, options: context.options },
      resourceScope: patternScope,
      bytes: data,
      initialState: stream.initialState,
      usage,
      startUnknown: stream.startUnknown,
      holder: own?.kind === 'dictionary' ? referenceKey(reference) : stream.holder,
      fontHolder: stream.fontHolder,
      page: stream.page,
    });
  }
};

const CHAR_PROCS = pdfName('CharProcs').bytes;
const TYPE3 = pdfName('Type3').bytes;

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, index) => byte === right[index]);

interface ShownType3 {
  readonly entries: PdfDictionaryEntries;
  readonly identity: string;
  readonly carrier: string;
  readonly holder: string;
  /** The font is stored directly in a direct Font category, so `identity` is that of the holder whose resources hold it, and holders that share those resources each have one. */
  readonly heldDirectly: boolean;
}

/** The font dictionary a text use shows, with the keys that tell it apart and name its carrier, or undefined when it is not a Type 3 font that `resourceCarriers` can list. */
const shownType3 = (stream: UsageStream, font: TextFont): ShownType3 | undefined => {
  const internals = internalsOf(stream.context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const holder = fontHolderOf(stream, font);
  const categoryValue = font.kind === 'resource' ? font.resources.get(FONT) : undefined;
  const { usage } = stream;
  const category = lookUp(usage, internals, categoryValue);
  let value: PdfDirectObject | undefined = font.kind === 'state' ? font.font : undefined;
  if (font.kind === 'resource' && category?.kind === 'dictionary') {
    value = category.entries.get(font.name);
  }
  const object = lookUp(usage, internals, value);
  const entries = object?.kind === 'dictionary' ? object.entries : undefined;
  const subtype = lookUp(usage, internals, entries?.get(SUBTYPE));
  if (value === undefined || entries === undefined || subtype?.kind !== 'name' || !sameBytes(subtype.bytes, TYPE3)) {
    return undefined;
  }
  if (value.kind === 'reference') {
    return { entries, identity: referenceKey(value), carrier: referenceKey(value), holder, heldDirectly: false };
  }
  // ISO 32000-1:2008, Table 58: a graphics state's Font entry names its font by an indirect reference, so only a Font category stores one directly.
  if (font.kind !== 'resource') {
    return undefined;
  }
  const identity = directFontKey(categoryValue?.kind === 'reference' ? referenceKey(categoryValue) : holder, font.name);
  const resources = entries.get(RESOURCES);
  return {
    entries,
    identity,
    carrier: resources?.kind === 'reference' ? referenceKey(resources) : identity,
    holder,
    heldDirectly: categoryValue?.kind !== 'reference',
  };
};

const ENCODING = pdfName('Encoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
// ISO 32000-1:2008, 9.6.6.3: a Type 3 font's glyph names come from its Encoding alone, so its font descriptor is not read for them.
const NO_DESCRIPTOR = { dictionary: undefined, symbolic: false, nonsymbolic: false, missingWidth: 0 } as const satisfies Descriptor;
const NULL = { kind: 'null' } as const satisfies PdfDirectObject;

/**
 * The glyph names of a Type 3 font by character code, read once per font identity.
 * ISO 32000-1:2008, 9.6.6.1: they come from the Differences array of the font's encoding dictionary, which fonts can share, so a walk of it costs a step per item when that array, or the Encoding that holds it, is an indirect object that a scan walked before, and every walk costs them for a font stored directly in a direct Font category, which holders that share one Resources dictionary each reach as a font of their own.
 */
const glyphNamesOf = (stream: UsageStream, font: ShownType3): EncodingTable => {
  const internals = internalsOf(stream.context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const { usage } = stream;
  const known = usage.glyphNames.get(font.identity);
  if (known !== undefined) {
    return known;
  }
  const encodingValue = font.entries.get(ENCODING);
  const encoding = lookUp(usage, internals, encodingValue);
  const differencesValue = encoding?.kind === 'dictionary' ? encoding.entries.get(DIFFERENCES) : undefined;
  const differences = lookUp(usage, internals, differencesValue);
  if (differences?.kind === 'array') {
    const items = differences.items.length;
    if (differencesValue?.kind === 'reference') {
      readAgain(usage, differencesValue.objectNumber, items);
    } else if (encodingValue?.kind === 'reference') {
      readAgain(usage, encodingValue.objectNumber, items);
    } else if (font.heldDirectly) {
      step(usage, items);
    }
  }
  // The Encoding is handed over with the parts the scan looked up in place of their references, so that reading it looks nothing up again.
  let read: PdfDirectObject | undefined = encoding?.kind === 'name' ? encoding : undefined;
  if (encoding?.kind === 'dictionary') {
    const entries = new PdfDictionaryEntries();
    const base = lookUp(usage, internals, encoding.entries.get(BASE_ENCODING));
    if (base?.kind === 'name') {
      entries.set(BASE_ENCODING, base);
    }
    if (differences?.kind === 'array') {
      const items = differences.items.map(item => {
        const value = lookUp(usage, internals, item);
        return value?.kind === 'integer' || value?.kind === 'name' ? value : NULL;
      });
      entries.set(DIFFERENCES, pdfArray(items));
    }
    read = { kind: 'dictionary', entries };
  }
  const shown = new PdfDictionaryEntries(read === undefined ? [] : [[ENCODING, read]]);
  const { names } = simpleGlyphNames({ source: internals, font: shown, subtype: 'Type3', descriptor: NO_DESCRIPTOR });
  usage.glyphNames.set(font.identity, names);
  return names;
};

// ISO 32000-1:2008, 9.6.5 and Table 112: a glyph procedure runs with the Resources of the font that shows it, or, when the font has none, with those of the page on which it is used; it starts in the graphics state of the text-showing operator. 9.6.6.3: the font's Encoding names the procedure in CharProcs that each character code shows.
const queueGlyphs = (stream: UsageStream, uses: ReadonlyArray<TextUse>): void => {
  const { context, usage, page } = stream;
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  for (const use of usage.shaded ? uses : []) {
    const font = shownType3(stream, use.font);
    const glyphs = font === undefined ? undefined : lookUp(usage, internals, font.entries.get(CHAR_PROCS));
    if (font === undefined || glyphs?.kind !== 'dictionary') {
      continue;
    }
    const own = lookUp(usage, internals, font.entries.get(RESOURCES));
    const resources = own?.kind === 'dictionary' ? own.entries : page.resources;
    const scope = own?.kind === 'dictionary' ? font.carrier : page.scope;
    const startUnknown = stream.startUnknown && use.inherited;
    // A scan of the page's own content and one of content shared by pages read the same page resources, but only the second can stand for other pages, so they are keyed apart.
    const namesOtherPages = own?.kind !== 'dictionary' && stream.resourceScope !== page.scope;
    const names = glyphNamesOf(stream, font);
    for (let code = 0; code < 256; code++) {
      const name = ((use.codes[code >> 3] ?? 0) & (1 << (code % 8))) === 0 ? undefined : names[code];
      const glyph = name === undefined ? undefined : glyphs.entries.get(Uint8Array.from(name, character => character.codePointAt(0) ?? 0));
      if (glyph?.kind !== 'reference') {
        continue;
      }
      const key = [referenceKey(glyph), 'glyph', font.identity, scope, use.entry.intent, String(startUnknown), String(namesOtherPages)].join(' ');
      const data = usage.scanned.has(key) ? undefined : glyphContent(usage, internals, glyph);
      usage.scanned.add(key);
      if (data === undefined) {
        continue;
      }
      usage.pending.push({
        context: { document: context.document, resources, options: context.options },
        resourceScope: scope,
        bytes: data,
        initialState: use.entry,
        usage,
        startUnknown,
        holder: own?.kind === 'dictionary' ? font.carrier : page.holder,
        fontHolder: font.holder,
        page,
        namesOtherPages,
      });
    }
  }
};

const scanUsageStream = (stream: UsageStream): void => {
  const { context, resourceScope, bytes, usage, initialState, startUnknown } = stream;
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  // A scan records where content paints and shows, which colours do not change, so it reads the content without converting them, and reading content again costs what parsing it does.
  const { shadingUses, patternUses, formUses, textUses } = contentUses(context.document, bytes, {
    resources: context.resources,
    options: context.options,
    initialState,
    lookUp: value => lookUp(usage, internals, value),
  });
  // A glyph whose names resolve in the resources of whichever page shows it can paint a different shading on each page that reaches the content showing it, which is scanned for one of them.
  if (stream.namesOtherPages === true && shadingUses.length + patternUses.length + formUses.length + textUses.length > 0) {
    throw new UnsupportedFeatureError(
      'a Type 3 glyph that names page resources and paints shadings, patterns, forms or text is shown from content with resources of its own',
    );
  }
  // A direct shading belongs to the resource dictionary the content's names resolve in, which for a form without Resources is not the form's own.
  recordShadingUses({ context, scope: resourceScope, uses: shadingUses, startUnknown }, usage);
  queuePatterns(stream, patternUses);
  queueGlyphs(stream, textUses);
  const category = lookUp(usage, internals, context.resources.get(XOBJECT));
  if (category?.kind !== 'dictionary') {
    return;
  }
  for (const use of formUses) {
    const reference = category.entries.get(use.name);
    if (reference?.kind !== 'reference') {
      continue;
    }
    const form = lookUp(usage, internals, reference);
    if (form?.kind !== 'stream') {
      continue;
    }
    const subtype = lookUp(usage, internals, form.dictionary.get(SUBTYPE));
    if (subtype?.kind !== 'name' || new TextDecoder('latin1').decode(subtype.bytes) !== 'Form') {
      continue;
    }
    if (usage.activeForms.has(reference.objectNumber)) {
      throw new ResourceLimitError('recursive form shading walk is unsupported');
    }
    const own = lookUp(usage, internals, form.dictionary.get(RESOURCES));
    const resources = own?.kind === 'dictionary' ? own.entries : context.resources;
    const formScope = own?.kind === 'dictionary' ? referenceKey(reference) : resourceScope;
    const inherited = startUnknown && use.inherited;
    const key = [referenceKey(reference), formScope, use.entry.intent, String(inherited), fontKey(stream, use.entry.font)].join(' ');
    if (usage.scanned.has(key)) {
      continue;
    }
    usage.scanned.add(key);
    const data = scanData(usage, internals, form);
    if (typeof data === 'string') {
      return invalid(`form content cannot be read: ${data}`);
    }
    readAgain(usage, reference.objectNumber, data.length);
    usage.activeForms.add(reference.objectNumber);
    try {
      scanUsageStream({
        context: { document: context.document, resources, options: context.options },
        resourceScope: formScope,
        bytes: data,
        initialState: use.entry,
        usage,
        startUnknown: inherited,
        holder: own?.kind === 'dictionary' ? referenceKey(reference) : stream.holder,
        fontHolder: fontHolderOf(stream, use.entry.font),
        page: stream.page,
      });
    } finally {
      usage.activeForms.delete(reference.objectNumber);
    }
  }
};

/** Scans `stream` and then the pattern and glyph content that scans find it paints with or shows. */
const scanPainted = (stream: UsageStream): void => {
  scanUsageStream(stream);
  for (let next = stream.usage.pending.pop(); next !== undefined; next = stream.usage.pending.pop()) {
    scanUsageStream(next);
  }
};

/**
 * The decoded content streams of a carrier that set colours of their own: an appearance stream, a coloured tiling pattern and the d0 glyphs of a Type 3 font.
 * A glyph starts in the graphics state of the text that shows it, so a scan from its own start knows only what the glyph itself selects.
 * A form is not listed, because it starts in the graphics state at the place that paints it, unless `seen` records that an annotation also names it as an appearance, which starts in the default graphics state.
 */
const carrierStreams = (usage: ShadingUsage, internals: DocumentInternals, carrier: ResourceCarrier, seen: CarrierSeen): Array<Uint8Array> => {
  const { owner } = carrier;
  const appearance =
    carrier.role === 'appearance' || (carrier.role === 'form' && owner.kind === 'object' && seen.appearances.has(owner.reference.objectNumber));
  const streams: Array<Uint8Array> = [];
  for (const object of carrier.objects) {
    if (object.kind === 'stream' && owner.kind === 'object') {
      // ISO 32000-1:2008, Table 75: a coloured tiling pattern (PaintType 1) specifies its colours in its content stream.
      const coloured = carrier.role === 'tiling-pattern' && integerIs(internals.objects.deref(object.dictionary.get(PAINT_TYPE)), 1);
      if (appearance || coloured) {
        streams.push(readStream(usage, internals, owner.reference, object, `${appearance ? 'appearance' : 'tiling-pattern'} content`));
      }
      continue;
    }
    if (carrier.role !== 'type3' || object.kind !== 'dictionary') {
      continue;
    }
    const value = object.entries.get(CHAR_PROCS);
    const glyphs = internals.objects.deref(value);
    // Fonts that share a CharProcs dictionary walk it once each, and every walk after the first costs a step for each entry it examines.
    const walk = value?.kind === 'reference' ? value.objectNumber : object;
    const walked = usage.read.has(walk);
    usage.read.add(walk);
    for (const [, glyph] of glyphs?.kind === 'dictionary' ? glyphs.entries.entries() : []) {
      if (walked) {
        step(usage, 1);
      }
      const data = glyphContent(usage, internals, glyph);
      if (data !== undefined) {
        streams.push(data);
      }
    }
  }
  return streams;
};

const collectUsage = (document: LoadedDocument, options: RewriteColorOptions): ShadingUsage => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  if (options.intent !== undefined && options.intent !== 'document') {
    return newUsage(internals.maxDecodedBytes, false);
  }
  const seenCarriers = carrierSeen();
  const carriers: Array<{ readonly carrier: ResourceCarrier; readonly page: UsagePage }> = [];
  const pages: Array<{ readonly entry: PageEntry; readonly page: UsagePage }> = [];
  for (let index = 0; index < document.pageCount; index++) {
    const entry = internals.pages[index];
    if (entry === undefined) {
      return invalid('page entry is missing');
    }
    const resources = document.page(index).resources();
    const page = { resources, scope: referenceKey(entry.reference), holder: pageHolderKey(index) };
    pages.push({ entry, page });
    // A page can reach more carriers than one call takes arguments, so they are appended one at a time.
    for (const carrier of resourceCarriers(internals, { index, reference: entry.reference, resources }, seenCarriers)) {
      carriers.push({ carrier, page });
    }
  }
  const shaded = carriers.some(({ carrier }) => carrier.resources.has(SHADING)) || pages.some(({ page }) => page.resources.has(SHADING));
  const usage = newUsage(internals.maxDecodedBytes, shaded);
  for (const { entry, page } of pages) {
    const content = pageContent(internals, entry);
    if (content.problems.length > 0) {
      return invalid(`page content cannot be read: ${content.problems.join('; ')}`);
    }
    scanPainted({
      context: { document, resources: page.resources, options },
      resourceScope: page.scope,
      bytes: combineContentStreams(content.streams),
      usage,
      startUnknown: false,
      holder: page.holder,
      fontHolder: page.holder,
      page,
    });
  }
  // Carrier content is scanned on its own, and the patterns and glyphs that content paints with or shows are followed, only when a page or carrier names a shading, so documents without one do not pay for parsing every glyph. A carrier that names none can still reach a page's shading through a glyph of a Type 3 font without Resources. Any carrier's content can paint a carrier another page listed, and a later page can add a font to a carrier an earlier page listed, so the check and the scan cover every page's carriers. A carrier is scanned as part of the first page that lists it.
  if (!shaded) {
    return usage;
  }
  for (const { carrier, page } of carriers) {
    for (const bytes of carrierStreams(usage, internals, carrier, seenCarriers)) {
      scanPainted({
        context: { document, resources: carrier.resources, options },
        resourceScope: carrier.key,
        bytes,
        usage,
        startUnknown: carrier.role === 'type3' || carrier.role === 'tiling-pattern',
        holder: carrier.key,
        fontHolder: carrier.key,
        page,
      });
    }
  }
  return usage;
};

const numeric = (value: PdfDirectObject): number => {
  if (value.kind === 'integer') {
    return value.value;
  }
  if (value.kind === 'real') {
    return typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator);
  }
  return invalid('shading function has a nonnumeric value');
};

const arrayNumbers = (value: PdfDirectObject | undefined, expected: number): Array<number> => {
  if (value?.kind !== 'array' || value.items.length !== expected) {
    return invalid('shading numeric array has the wrong length');
  }
  return value.items.map(item => numeric(item));
};

const decodedFunction = (document: LoadedDocument, value: PdfObject): PdfObject => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const object = value.kind === 'stream' ? value : internals.objects.deref(value);
  if (object === undefined) {
    return invalid('shading function is missing');
  }
  if (object.kind !== 'stream') {
    return object;
  }
  const data = decodedData(internals, object);
  if (typeof data === 'string') {
    return invalid(`shading function cannot be decoded: ${data}`);
  }
  const decoded: PdfStream = { kind: 'stream', dictionary: object.dictionary, data };
  return decoded;
};

const functionReader = (document: LoadedDocument): PdfFunctionReader => createPdfFunctionReader(item => decodedFunction(document, item));

const evaluator = (document: LoadedDocument, value: PdfDirectObject, channels: number): ((input: ReadonlyArray<number>) => Array<number>) => {
  const read = functionReader(document);
  if (value.kind !== 'array') {
    return read(value);
  }
  if (value.items.length !== channels) {
    return invalid('shading Function array disagrees with its colour space');
  }
  const functions = value.items.map(item => read(item));
  return input => functions.map(fn => fn(input)[0] ?? 0);
};

const transformFor = (context: ShadingContext, source: ColorSource): ColorTransform => {
  const intent =
    context.options.intent === undefined || context.options.intent === 'document' ? (context.intent ?? 'relativeColorimetric') : context.options.intent;
  return createColorTransform(source, context.options.outputProfile, {
    intent,
    blackPointCompensation: context.options.blackPointCompensation !== false,
    lut8LabEncoding: context.options.lut8LabEncoding ?? 'icc',
  });
};

const backgroundFor = (value: PdfDirectObject | undefined, channels: number, transform: ColorTransform): PdfDirectObject | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const input = arrayNumbers(value, channels);
  const output = new Float64Array(4);
  transform.convert(Float64Array.from(input), output);
  return pdfArray([...output].map(component => pdfReal(component)));
};

const stitchedShading = (context: ShadingContext, source: PdfObject, transform: ColorTransform): ConvertedCmykFunction => {
  const read = functionReader(context.document);
  return stitchCmykFunction(context.document, source, child => {
    const decoded = decodedFunction(context.document, child);
    if (decoded.kind !== 'dictionary' && decoded.kind !== 'stream') {
      return invalid('stitching subfunction is invalid');
    }
    const fn = read(decoded);
    const { domain } = fn;
    if (domain.length !== 2) {
      return invalid('stitching subfunction must take one input');
    }
    const evaluate = (input: ReadonlyArray<number>): Float64Array => {
      const output = new Float64Array(4);
      transform.convert(Float64Array.from(fn(input)), output);
      return output;
    };
    return sampleCmykFunction({ dimensions: 1, domain, evaluate, destination: context.options.outputProfile, minimumGrid: 2, midpointTolerance: 0.5 });
  });
};

const sampledShading = (config: {
  context: ShadingContext;
  value: PdfDirectObject;
  transform: ColorTransform;
  channels: number;
  dimensions: number;
  domain: ReadonlyArray<number>;
}): ConvertedCmykFunction => {
  const { context, value, transform, channels, dimensions, domain } = config;
  const sourceFunction = decodedFunction(context.document, value);
  let entries: PdfDictionaryEntries | undefined;
  if (sourceFunction.kind === 'dictionary') {
    ({ entries } = sourceFunction);
  } else if (sourceFunction.kind === 'stream') {
    ({ dictionary: entries } = sourceFunction);
  }
  const functionType = entries?.get(pdfName('FunctionType').bytes);
  if (functionType?.kind === 'integer' && functionType.value === 3 && dimensions === 1) {
    return stitchedShading(context, sourceFunction, transform);
  }
  const fn = evaluator(context.document, value, channels);
  const evaluate = (values: ReadonlyArray<number>): Float64Array => {
    const output = new Float64Array(4);
    transform.convert(Float64Array.from(fn(values)), output);
    return output;
  };
  return sampleCmykFunction({ dimensions, domain, evaluate, destination: context.options.outputProfile, grid: 65, minimumGrid: 2, midpointTolerance: 0.5 });
};

const discardedFunctions = (document: LoadedDocument, functionValue: PdfDirectObject): Array<PdfReference> => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  return discardedFunctionObjects(internals, functionValue);
};

const planShading = (
  context: ShadingContext,
  reference: PdfReference | undefined,
  shading: Extract<PdfObject, { kind: 'dictionary' }>,
): ShadingPlan | undefined => {
  const type = shading.entries.get(SHADING_TYPE);
  if (type?.kind !== 'integer' || type.value < 1 || type.value > 3) {
    return undefined;
  }
  const color = shading.entries.get(COLOR_SPACE);
  if (color === undefined) {
    return invalid('shading ColorSpace is missing');
  }
  const space = resolveSourceSpace(context.document, color, {
    resources: context.resources,
    sourceRgbProfile: context.options.sourceRgbProfile,
    options: { iccGray: context.options.iccGray ?? 'convert' },
  });
  if (space.kind !== 'rgb' && space.kind !== 'gray') {
    return undefined;
  }
  const channels = space.kind === 'rgb' ? 3 : 1;
  const dimensions = type.value === 1 ? 2 : 1;
  const domain =
    shading.entries.get(DOMAIN) === undefined
      ? Array.from({ length: dimensions }, () => [0, 1]).flat()
      : arrayNumbers(shading.entries.get(DOMAIN), dimensions * 2);
  const functionValue = shading.entries.get(FUNCTION);
  if (functionValue === undefined) {
    return invalid('function shading has no Function');
  }
  const transform = transformFor(context, space.source);
  const sampled = sampledShading({ context, value: functionValue, transform, channels, dimensions, domain });
  return {
    reference,
    shading,
    sampled,
    background: backgroundFor(shading.entries.get(BACKGROUND), channels, transform),
    discarded: discardedFunctions(context.document, functionValue),
  };
};

const scanResources = (context: ShadingContext, plans: Map<number, ShadingPlan>, usage: ShadingUsage): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const planReference = (value: PdfDirectObject): void => {
    if (value.kind !== 'reference' || plans.has(value.objectNumber)) {
      return;
    }
    const shading = internals.objects.deref(value);
    if (shading?.kind !== 'dictionary') {
      return;
    }
    const planned = planShading({ ...context, intent: usage.indirect.get(value.objectNumber) }, value, shading);
    if (planned !== undefined) {
      plans.set(value.objectNumber, planned);
    }
  };
  const category = internals.objects.deref(context.resources.get(SHADING));
  if (category?.kind === 'dictionary') {
    for (const [, value] of category.entries.entries()) {
      planReference(value);
    }
  }
  const patterns = internals.objects.deref(context.resources.get(PATTERN));
  if (patterns?.kind !== 'dictionary') {
    return;
  }
  for (const [, value] of patterns.entries.entries()) {
    const pattern = internals.objects.deref(value);
    if (pattern?.kind !== 'dictionary') {
      continue;
    }
    const type = pattern.entries.get(PATTERN_TYPE);
    if (type?.kind !== 'integer' || type.value !== 2) {
      continue;
    }
    const shading = pattern.entries.get(SHADING);
    if (shading !== undefined) {
      planReference(shading);
    }
  }
};

const directPatternPlans = (context: ShadingContext, plans: Map<number, PatternShadingPlan>): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const category = internals.objects.deref(context.resources.get(PATTERN));
  if (category?.kind !== 'dictionary') {
    return;
  }
  for (const [, value] of category.entries.entries()) {
    if (value.kind !== 'reference' || plans.has(value.objectNumber)) {
      continue;
    }
    const pattern = internals.objects.deref(value);
    if (pattern?.kind !== 'dictionary') {
      continue;
    }
    const type = pattern.entries.get(PATTERN_TYPE);
    if (type?.kind !== 'integer' || type.value !== 2) {
      continue;
    }
    const direct = pattern.entries.get(SHADING);
    if (direct?.kind !== 'dictionary') {
      continue;
    }
    const shading = planShading(context, undefined, direct);
    if (shading !== undefined) {
      plans.set(value.objectNumber, { pattern: value, shading });
    }
  }
};

const directPagePlans = (context: ShadingContext, page: PdfReference, usage: ShadingUsage): Array<DirectShadingPlan> => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const category = internals.objects.deref(context.resources.get(SHADING));
  if (category?.kind !== 'dictionary') {
    return [];
  }
  const plans: Array<DirectShadingPlan> = [];
  for (const [name, value] of category.entries.entries()) {
    if (value.kind !== 'dictionary') {
      continue;
    }
    const shading = planShading({ ...context, intent: usage.direct.get(useKey(referenceKey(page), name)) }, undefined, value);
    if (shading !== undefined) {
      plans.push({ page, resources: context.resources, name, shading });
    }
  }
  return plans;
};

const carrierShadingPlans = (
  context: ShadingContext,
  page: { index: number; reference: PdfReference },
  state: { seen: CarrierSeen; usage: ShadingUsage },
): Array<CarrierShadingPlan> => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const plans: Array<CarrierShadingPlan> = [];
  for (const carrier of resourceCarriers(internals, { ...page, resources: context.resources }, state.seen)) {
    const shadings = internals.objects.deref(carrier.resources.get(SHADING));
    if (shadings?.kind !== 'dictionary') {
      continue;
    }
    for (const [name, entry] of shadings.entries.entries()) {
      if (entry.kind !== 'dictionary') {
        continue;
      }
      const shading = planShading(
        { document: context.document, resources: carrier.resources, options: context.options, intent: state.usage.direct.get(useKey(carrier.key, name)) },
        undefined,
        entry,
      );
      if (shading !== undefined) {
        plans.push({ carrier, resources: carrier.resources, name, shading });
      }
    }
  }
  return plans;
};

const convertedDictionary = (document: LoadedDocument, plan: ShadingPlan): PdfDictionaryEntries => {
  const functionReference = writeCmykFunction(document, plan.sampled);
  const dictionary = new PdfDictionaryEntries(plan.shading.entries.entries());
  dictionary.set(COLOR_SPACE, pdfName('DeviceCMYK'));
  dictionary.set(FUNCTION, functionReference);
  if (plan.background !== undefined) {
    dictionary.set(BACKGROUND, plan.background);
  }
  return dictionary;
};

const applyDirectPages = (document: LoadedDocument, plans: ReadonlyArray<DirectShadingPlan>): Array<PdfReference> => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const grouped = new Map<number, Array<DirectShadingPlan>>();
  for (const plan of plans) {
    const list = grouped.get(plan.page.objectNumber) ?? [];
    list.push(plan);
    grouped.set(plan.page.objectNumber, list);
  }
  const discarded: Array<PdfReference> = [];
  for (const group of grouped.values()) {
    const [first] = group;
    if (first === undefined) {
      continue;
    }
    const page = document.get(first.page);
    if (page.kind !== 'dictionary') {
      return invalid('page is not a dictionary');
    }
    const category = internals.objects.deref(first.resources.get(SHADING));
    if (category?.kind !== 'dictionary') {
      return invalid('Shading resources are missing');
    }
    const mapped = new PdfDictionaryEntries(category.entries.entries());
    for (const plan of group) {
      mapped.set(plan.name, { kind: 'dictionary', entries: convertedDictionary(document, plan.shading) });
      discarded.push(...plan.shading.discarded);
    }
    const resources = new PdfDictionaryEntries(first.resources.entries());
    const oldShadings = resources.get(SHADING);
    if (oldShadings?.kind === 'reference') {
      discarded.push(oldShadings);
    }
    resources.set(SHADING, pdfDictionary(mapped));
    const oldResources = page.entries.get(RESOURCES);
    if (oldResources?.kind === 'reference') {
      discarded.push(oldResources);
    }
    page.entries.set(RESOURCES, pdfDictionary(resources));
    document.set(first.page, page);
  }
  return discarded;
};

const applyDirectCarriers = (document: LoadedDocument, plans: ReadonlyArray<CarrierShadingPlan>, seen: CarrierSeen): Array<PdfReference> => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const grouped = new Map<string, Array<CarrierShadingPlan>>();
  for (const plan of plans) {
    const list = grouped.get(plan.carrier.key) ?? [];
    list.push(plan);
    grouped.set(plan.carrier.key, list);
  }
  const discarded: Array<PdfReference> = [];
  const replacement = new CarrierReplacement(document, seen);
  for (const group of grouped.values()) {
    const [first] = group;
    if (first === undefined) {
      continue;
    }
    const category = internals.objects.deref(first.resources.get(SHADING));
    if (category?.kind !== 'dictionary') {
      return invalid('carrier Shading resources are missing');
    }
    const mapped = new PdfDictionaryEntries(category.entries.entries());
    for (const plan of group) {
      mapped.set(plan.name, { kind: 'dictionary', entries: convertedDictionary(document, plan.shading) });
      discarded.push(...plan.shading.discarded);
    }
    const resources = new PdfDictionaryEntries(first.resources.entries());
    const oldShadings = resources.get(SHADING);
    if (oldShadings?.kind === 'reference') {
      discarded.push(oldShadings);
    }
    resources.set(SHADING, pdfDictionary(mapped));
    replacement.replace(first.carrier, resources);
  }
  for (const reference of replacement.finish()) {
    discarded.push(reference);
  }
  return discarded;
};

/** Converts function, axial and radial shading functions while preserving geometry and stops. ISO 32000-1:2008, 8.7.4.5.2–4 and Tables 79–81 define their domains, coordinates and functions. A direct shading is converted in page resources and in the own resources of every form, tiling pattern, Type 3 font and appearance stream a page reaches, but not in a soft-mask group or what only it reaches. With the `document` intent, a shading is sampled with the rendering intent in force where content paints it, where the d0 glyphs of a Type 3 font start with the intent of the text that shows them and a coloured tiling pattern with the intent its parent content stream starts with, and one that content paints with different intents throws ValidationError `color-space`. When a page or carrier names a shading, annotation appearances, coloured tiling patterns and d0 glyphs are also scanned from their own start. A d0 glyph of a Type 3 font without Resources takes its names from the resources of the page on which it is used (ISO 32000-1:2008, Table 112), so one that paints a shading, pattern, form or text throws UnsupportedFeatureError when content whose names do not resolve in the page's resources shows it, such as a form, pattern or appearance with Resources of its own, which is scanned once however many pages reach it. A form, pattern or glyph is scanned once for each Type 3 font, resource scope, starting intent and known or unknown start that reaches it; each read of a stream after its first costs a step per decoded byte, each walk of a CharProcs dictionary after its first a step per entry, each walk of a shown font's Differences array a step per item when an indirect object holds the array or its Encoding and a scan walked it before, or when the font is stored directly in a direct Font category, a glyph that starts with d1 is read once, and more than the document's maxDecodedBytes steps throw ResourceLimitError. */
export const convertShadings = (document: LoadedDocument, options: RewriteColorOptions): ShadingConversionReport => {
  checkConversionRefusals(document, options.outputProfile);
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const usage = collectUsage(document, options);
  const plans = new Map<number, ShadingPlan>();
  const patternPlans = new Map<number, PatternShadingPlan>();
  const direct: Array<DirectShadingPlan> = [];
  const carrierDirect: Array<CarrierShadingPlan> = [];
  const seenCarriers = carrierSeen();
  for (let page = 0; page < document.pageCount; page++) {
    const entry = internals.pages[page];
    if (entry === undefined) {
      return invalid('page entry is missing');
    }
    const effective = document.page(page).resources();
    // Plans are appended one at a time, because a page can hold more of them than one call takes arguments.
    for (const plan of directPagePlans({ document, resources: effective, options }, entry.reference, usage)) {
      direct.push(plan);
    }
    for (const plan of carrierShadingPlans(
      { document, resources: effective, options },
      { index: page, reference: entry.reference },
      { seen: seenCarriers, usage },
    )) {
      carrierDirect.push(plan);
    }
    const resources: PdfDirectObject = { kind: 'dictionary', entries: effective };
    const unreadable = walkResources(internals, entry, {
      resources,
      visit: visit => {
        scanResources({ document, resources: visit.resources, options }, plans, usage);
        directPatternPlans({ document, resources: visit.resources, options }, patternPlans);
      },
    });
    if (unreadable.length > 0) {
      throw new ValidationError('shading resources cannot be read', 'unreadable-resource');
    }
  }
  const discarded: Array<PdfReference> = [];
  for (const plan of plans.values()) {
    if (plan.reference === undefined) {
      return invalid('indirect shading reference is missing');
    }
    document.set(plan.reference, { kind: 'dictionary', entries: convertedDictionary(document, plan) });
    discarded.push(...plan.discarded);
  }
  for (const plan of patternPlans.values()) {
    const pattern = document.get(plan.pattern);
    if (pattern.kind !== 'dictionary') {
      return invalid('shading pattern is missing');
    }
    const dictionary = new PdfDictionaryEntries(pattern.entries.entries());
    dictionary.set(SHADING, pdfDictionary(convertedDictionary(document, plan.shading)));
    document.set(plan.pattern, pdfDictionary(dictionary));
    discarded.push(...plan.shading.discarded);
  }
  for (const reference of [...applyDirectPages(document, direct), ...applyDirectCarriers(document, carrierDirect, seenCarriers)]) {
    discarded.push(reference);
  }
  if (plans.size > 0 || patternPlans.size > 0 || direct.length > 0 || carrierDirect.length > 0) {
    deleteDiscarded(document, internals, discarded);
    internals.objects.requireFullRewrite('color-conversion');
  }
  const all = [
    ...plans.values(),
    ...[...patternPlans.values()].map(item => item.shading),
    ...direct.map(item => item.shading),
    ...carrierDirect.map(item => item.shading),
  ];
  const approximations = all.flatMap(plan => {
    const functions = plan.sampled.kind === 'sampled' ? [plan.sampled] : plan.sampled.functions;
    return functions.filter(item => item.maxDeltaE2000 > 0.5).map(item => ({ maxDeltaE2000: item.maxDeltaE2000 }));
  });
  return { shadings: all.length, approximations };
};
