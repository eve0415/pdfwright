import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PrintingCondition } from './printingConditions.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { documentVersion } from '../document/documentVersion.ts';
import { createInheritedCache, effectiveResources } from '../document/loadedPage.ts';
import { PDF_X4_VERSION, PDF_X4_VERSION_NAME, versionNumber } from '../document/readStructure.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { PdfwrightError } from '../error/pdfwrightError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { parseIccProfile, refuseUnreadableTags } from '../icc/iccProfile.ts';
import { PDF_2_0, pdfTextString, decodeTextString } from '../metadata/documentInfo.ts';
import { latin1, nameOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries as Entries, pdfArray, pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { mustPropagate } from '../operation/operation.ts';
import { reachableObjects } from '../resourceGraph/reachableObjects.ts';

import { registeredPrintingConditions } from './printingConditions.ts';
import { rewriteUtf8Text } from './rewriteUtf8Text.ts';

/** Embeds a CMYK output profile and printing-condition identifier; conflicting intents are refused and PDF/X version handling defaults on, with ValidationError reasons `output-intent-conflict`, `color-space`, or, when lowering the version for PDF/X, `pdf-extensions` under ISO 32000-1:2008, 14.11.5, Table 365. */
export interface OutputIntentOptions {
  /** Output-class CMYK ICC profile of the intent, embedded unless an existing stream holding exactly these bytes is shared. */
  readonly outputProfile: Uint8Array;
  /** Identifier of the intended printing condition. */
  readonly outputConditionIdentifier: string;
  /** Description required for an unregistered condition, where one that reads back as empty is refused unless the identifier reads back as a registered one. */
  readonly info?: string;
  /** Human-readable condition, defaulting from the registry when known. */
  readonly outputCondition?: string;
  /** Registry URI for a registered condition. */
  readonly registryName?: string;
  /** Whether to refuse or replace a conflicting intent; defaults to refuse. */
  readonly existing?: 'refuse' | 'replace';
  /** Whether to write PDF version 1.6 in place of a higher catalog Version and header version, for PDF/X-4, rewriting the text strings a PDF 2.0 file stores as UTF-8 as UTF-16BE and refusing a catalog with Extensions; defaults to true. */
  readonly pdfx?: boolean;
}

/** Reports whether an output intent was added, updated, or replaced, the removed subtypes, and the profile reference under ISO 32000-1:2008, 14.11.5, Table 365. */
export interface OutputIntentChange {
  readonly action: 'added' | 'updated' | 'replaced';
  readonly removedSubtypes: ReadonlyArray<string>;
  /** The DestOutputProfile stream: a kept intent's, a page ICCBased space's that it shares, or a new one. */
  readonly profile: PdfReference;
}

interface ExistingIntent {
  readonly reference: PdfReference | undefined;
  readonly entries: PdfDictionaryEntries;
  readonly identifier: string | undefined;
  readonly profile: PdfReference | undefined;
  readonly matches: boolean;
  readonly subtype: string;
}

const key = (name: string): Uint8Array => pdfName(name).bytes;
const sameIdentity = (a: IccProfile, b: IccProfile): boolean => a.identity.every((byte, index) => byte === b.identity[index]);

interface ReadExistingInput {
  readonly internals: DocumentInternals;
  readonly catalog: PdfDictionaryEntries;
  readonly destination: IccProfile;
  readonly replacement: boolean;
  /** The PDF version of the document, which decides how the text string of a kept intent's identifier is decoded. */
  readonly version: number;
}

// A profile whose object cannot be read, or that cannot be decoded within the limits or parsed, differs from the destination, so under `replace` it is removed rather than read.
const sameProfile = (internals: DocumentInternals, value: PdfDirectObject | undefined, destination: IccProfile, replacement: boolean): boolean => {
  try {
    const stream = internals.objects.deref(value);
    if (stream?.kind !== 'stream') {
      return false;
    }
    const bytes = decodedData(internals, stream);
    if (typeof bytes === 'string') {
      throw new ValidationError(`output profile cannot be read: ${bytes}`, 'unreadable-resource');
    }
    return sameIdentity(parseIccProfile(bytes), destination);
  } catch (error: unknown) {
    if (replacement && error instanceof PdfwrightError && !mustPropagate(error)) {
      return false;
    }
    throw error;
  }
};

// ISO 32000-1:2008, 7.3.10: S may be an indirect reference to the name, and a reference that names no object, such as one to another generation, is the null object, so a reference the loader refuses gives no name.
// The subtype of an intent about to be removed is only reported, so one that cannot be read within the limits reads as other too; a kept intent's subtype decides what is written, so there the limit error stands.
const subtypeOf = (internals: DocumentInternals, value: PdfDirectObject | undefined, removed: boolean): string => {
  try {
    return nameOf(internals.objects.deref(value)) ?? 'other';
  } catch (error: unknown) {
    if (!mustPropagate(error) && (error instanceof ParseError || (removed && error instanceof PdfwrightError))) {
      return 'other';
    }
    throw error;
  }
};

// A full rewrite parses every object in use, so an object that cannot be parsed stops it. The objects that removed intents reference, directly or through other objects, are walked with a work list, each once, and those that cannot be parsed, or cannot be parsed within the limits, are listed for removal.
const unparsedBehind = (internals: DocumentInternals, intents: ReadonlyArray<ExistingIntent>): Array<PdfReference> => {
  const { objects } = internals;
  const seen = new Set<number>();
  const unparsed: Array<PdfReference> = [];
  const work: Array<PdfObject> = intents.map(intent => pdfDictionary(intent.entries));
  for (let value = work.pop(); value !== undefined; value = work.pop()) {
    if (value.kind === 'array') {
      // Pushed one by one: spreading a large array into push can exceed the engine's argument limit.
      for (const item of value.items) {
        work.push(item);
      }
    } else if (value.kind === 'dictionary' || value.kind === 'stream') {
      for (const [, item] of (value.kind === 'stream' ? value.dictionary : value.entries).entries()) {
        work.push(item);
      }
    } else if (value.kind === 'reference' && !seen.has(value.objectNumber) && objects.generationOf(value.objectNumber) === value.generation) {
      seen.add(value.objectNumber);
      try {
        work.push(objects.resolve(value.objectNumber, value.generation));
      } catch (error: unknown) {
        if (!(error instanceof PdfwrightError) || mustPropagate(error)) {
          throw error;
        }
        unparsed.push(value);
      }
    }
  }
  return unparsed;
};

const readExisting = ({ internals, catalog, destination, replacement, version }: ReadExistingInput): Array<ExistingIntent> => {
  const { objects } = internals;
  const intents = objects.deref(catalog.get(key('OutputIntents')));
  if (intents !== undefined && intents.kind !== 'array') {
    throw new ValidationError('OutputIntents is not an array', 'output-intent-conflict');
  }
  const existing: Array<ExistingIntent> = [];
  for (const item of intents?.kind === 'array' ? intents.items : []) {
    const value = objects.deref(item);
    if (value?.kind !== 'dictionary') {
      throw new ValidationError('an output intent is not a dictionary', 'output-intent-conflict');
    }
    const reference = item.kind === 'reference' ? item : undefined;
    const profileValue = value.entries.get(key('DestOutputProfile'));
    const profile = profileValue?.kind === 'reference' ? profileValue : undefined;
    const matches = sameProfile(internals, profileValue, destination, replacement);
    if (!matches && !replacement) {
      throw new ValidationError('an existing output intent names a different printing condition', 'output-intent-conflict');
    }
    const subtype = subtypeOf(internals, value.entries.get(key('S')), !matches);
    // Only a kept intent's identifier is compared with the new one, so the identifier of an intent about to be removed is not read.
    const identifierValue = matches ? objects.deref(value.entries.get(key('OutputConditionIdentifier'))) : undefined;
    const identifier = identifierValue?.kind === 'string' ? decodeTextString(identifierValue.bytes, version).text : undefined;
    existing.push({ reference, entries: value.entries, identifier, profile, matches, subtype });
  }
  return existing;
};

interface Prepared {
  readonly internals: DocumentInternals;
  readonly root: PdfReference;
  readonly catalog: PdfDictionaryEntries;
  readonly condition: PrintingCondition | undefined;
  readonly existing: ReadonlyArray<ExistingIntent>;
  /** The PDF version of the document before the call lowers it. */
  readonly version: number;
}

// pdfTextString writes ASCII or UTF-16BE, which every PDF version reads alike, so text is compared as it reads back once written, as checkPdfX4 reads it.
const writtenText = (value: string): string => {
  const written = pdfTextString(value);
  return written.kind === 'string' ? decodeTextString(written.bytes, 17).text : value;
};

const prepare = (document: LoadedDocument, options: OutputIntentOptions): Prepared => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable', 'unreadable-resource');
  }
  const destination = parseIccProfile(options.outputProfile);
  // checkPdfX4 reports an output profile with a malformed tag, so none is written.
  refuseUnreadableTags(destination);
  if (destination.header.profileClass !== 'output' || destination.header.colorSpace !== 'CMYK') {
    throw new ValidationError('the output intent needs an output-class CMYK ICC profile', 'color-space');
  }
  // The caller's text is encoded here, before the profile is written, so that text no text string can hold refuses the call with the document unchanged.
  for (const text of [options.outputConditionIdentifier, options.info, options.outputCondition, options.registryName]) {
    if (text !== undefined) {
      pdfTextString(text);
    }
  }
  const condition = registeredPrintingConditions.find(entry => entry.identifier === options.outputConditionIdentifier);
  // ISO 32000-1:2008, 14.11.5, Table 365: Info is required for a condition that is not a recognized standard, where it "shall be used for further human-readable identification", so one that reads back as empty is refused for an identifier that reads back as unregistered.
  const readBack = writtenText(options.outputConditionIdentifier);
  const empty =
    options.info !== undefined && writtenText(options.info).length === 0 && !registeredPrintingConditions.some(entry => entry.identifier === readBack);
  if (options.outputConditionIdentifier.length === 0 || (condition === undefined && options.info === undefined) || empty) {
    throw new ValidationError('an unregistered output condition needs an identifier and Info', 'output-intent-conflict');
  }
  const root = internals.structure.trailer.get(key('Root'));
  if (root?.kind !== 'reference') {
    throw new ValidationError('the document catalog is unavailable', 'unreadable-resource');
  }
  const catalog = document.get(root);
  if (catalog.kind !== 'dictionary') {
    throw new ValidationError('the document catalog is not a dictionary', 'unreadable-resource');
  }
  if (options.pdfx !== false && catalog.entries.has(key('Extensions'))) {
    throw new ValidationError('PDF extensions prevent PDF/X-4 version lowering', 'pdf-extensions');
  }
  const version = documentVersion(internals);
  const existing = readExisting({ internals, catalog: catalog.entries, destination, replacement: options.existing === 'replace', version });
  return { internals, root, catalog: catalog.entries, condition, existing, version };
};

interface NewEntriesInput {
  readonly options: OutputIntentOptions;
  readonly condition: PrintingCondition | undefined;
  readonly sameGts: ExistingIntent | undefined;
  readonly profile: PdfReference;
}

const describing = ['Info', 'OutputCondition', 'RegistryName'];

const newEntries = ({ options, condition, sameGts, profile }: NewEntriesInput): PdfDictionaryEntries => {
  const entries = new Entries(sameGts === undefined ? [] : [...sameGts.entries.entries()]);
  // ISO 32000-1:2008, Table 365: Info, OutputCondition and RegistryName describe the condition OutputConditionIdentifier names, so they are kept only while it is unchanged.
  const kept = sameGts !== undefined && sameGts.identifier === options.outputConditionIdentifier;
  if (!kept) {
    for (const name of describing) {
      entries.delete(key(name));
    }
  }
  entries.set(key('Type'), pdfName('OutputIntent'));
  entries.set(key('S'), pdfName('GTS_PDFX'));
  entries.set(key('DestOutputProfile'), profile);
  entries.set(key('OutputConditionIdentifier'), pdfTextString(options.outputConditionIdentifier));
  const setText = (name: string, explicit: string | undefined, fallback: string | undefined): void => {
    const value = explicit ?? (kept ? undefined : fallback);
    if (value !== undefined) {
      entries.set(key(name), pdfTextString(value));
    }
  };
  setText('Info', options.info, condition?.identifier);
  setText('OutputCondition', options.outputCondition, condition === undefined ? undefined : `${condition.designation} — ${condition.media}`);
  setText('RegistryName', options.registryName, condition === undefined ? undefined : 'http://www.color.org');
  return entries;
};

interface PlaceInput {
  readonly document: LoadedDocument;
  readonly prepared: Prepared;
  readonly sameGts: ExistingIntent | undefined;
  readonly removed: ReadonlyArray<ExistingIntent>;
  readonly profile: PdfReference;
  readonly options: OutputIntentOptions;
}

const place = ({ document, prepared, sameGts, removed, profile, options }: PlaceInput): boolean => {
  const { catalog, root, existing, internals, condition, version } = prepared;
  const unparsed = unparsedBehind(internals, removed);
  const entries = newEntries({ options, condition, sameGts, profile });
  const intentReference = sameGts?.reference;
  const updated = intentReference ?? document.object(pdfDictionary(entries));
  if (intentReference !== undefined) {
    document.set(intentReference, pdfDictionary(entries));
  }
  const items: Array<PdfDirectObject> = [updated];
  for (const intent of existing) {
    // ISO 32000-1:2008, Table 28 and 7.3.10: OutputIntents holds output intent dictionaries, each written directly or as an indirect reference.
    if (intent.matches && intent.subtype !== 'GTS_PDFX') {
      items.push(intent.reference ?? pdfDictionary(intent.entries));
    }
  }
  catalog.set(key('OutputIntents'), pdfArray(items));
  const catalogVersion = nameOf(internals.objects.deref(catalog.get(key('Version'))));
  const catalogLowered = options.pdfx !== false && catalogVersion !== undefined && versionNumber(catalogVersion) > PDF_X4_VERSION;
  if (catalogLowered) {
    catalog.set(key('Version'), pdfName(PDF_X4_VERSION_NAME));
  }
  document.set(root, pdfDictionary(catalog));
  // The version lowering writes is one that reads a string stored as UTF-8 as PDFDocEncoding (ISO 32000-1:2008, 7.9.2.2).
  const lowersText = options.pdfx !== false && version >= PDF_2_0;
  // Telling what else uses a removed intent's objects, and finding that text, walks the whole document.
  if (removed.length === 0 && !lowersText) {
    return catalogLowered;
  }
  // Intents may list one intent twice or share a profile, and a reference to a free object or another generation names no object (ISO 32000-1:2008, 7.3.10); delete refuses those, and an object stream that holds objects in use (7.5.7), which those objects still need, so each of them is kept.
  const remove = (reference: PdfReference): void => {
    try {
      document.delete(reference);
    } catch (error: unknown) {
      if (!(error instanceof InvalidArgumentError)) {
        throw error;
      }
    }
  };
  for (const intent of removed) {
    if (!intent.matches && intent.reference !== undefined) {
      remove(intent.reference);
    }
  }
  const reachable = reachableObjects(internals).objects;
  for (const intent of removed) {
    // An intent with the caller's profile can still be read, so one that something else references stays for it.
    for (const reference of [intent.matches ? intent.reference : undefined, intent.profile]) {
      if (reference !== undefined && !reachable.has(reference.objectNumber)) {
        remove(reference);
      }
    }
  }
  for (const reference of unparsed) {
    if (!reachable.has(reference.objectNumber)) {
      remove(reference);
    }
  }
  if (lowersText) {
    rewriteUtf8Text(internals, reachable);
  }
  return catalogLowered;
};

/** Writes a GTS_PDFX output intent (ISO 32000-1:2008, 14.11.5, Table 365) whose DestOutputProfile is the caller's output-class CMYK profile: a kept intent's profile stream, else the first stream of a page ICCBased colour space (8.6.5.5) in page order whose N is 4, whose entries are only Length, Filter, DecodeParms, DL, N and Alternate, and whose data decodes to exactly the profile's bytes, decoded and charged within the call, else a new stream; an existing intent with a different profile throws ValidationError `output-intent-conflict`, and one whose profile cannot be read throws, unless `existing` is `replace`, which removes both, keeping a profile object that other content uses or that is an object stream holding objects in use, and also removes each object that the removed intents reach, that cannot be parsed within the limits and that nothing else references, so that the document can still be saved. The intent written is the only GTS_PDFX one the file keeps: of several with the caller's profile, the first that names `outputConditionIdentifier`, or else the first, is updated and the others are removed, while intents of other subtypes with that profile stay. */
export const writeGtsPdfxOutputIntent = (document: LoadedDocument, options: OutputIntentOptions): OutputIntentChange =>
  withDocumentOperation(document, () => {
    const internals = internalsOf(document);
    if (internals === undefined) {
      return writeIntent(document, options);
    }
    // Reading the intents to remove can run out of the operation's budget after the profile is written, so every edit is undone on failure.
    const previous = internals.objects.fork();
    const version = internals.pdfX4VersionState();
    try {
      return writeIntent(document, options);
    } catch (error: unknown) {
      internals.objects.adopt(previous);
      internals.restorePdfX4VersionState(version);
      throw error;
    }
  });

// ISO 32000-1:2008, 7.3.8.2, Table 5 and 8.6.5.5, Table 66: the entries of a stream that holds its profile in its own data, whose N an output intent reads too; Alternate applies only where the stream is a colour space. A stream with any other entry, such as Range, Metadata or F, is not shared.
const sharedProfileKeys = new Set(['Length', 'Filter', 'DecodeParms', 'DL', 'N', 'Alternate']);

// A page or colour space that cannot be read, or a stream that cannot be decoded within the limits, gives no stream to share and leaves the call to embed the profile, as it did before it searched pages; an exhausted budget still ends the call.
const tolerated = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch (error: unknown) {
    if (error instanceof PdfwrightError && !mustPropagate(error)) {
      return undefined;
    }
    throw error;
  }
};

// ISO 32000-1:2008, 14.11.5, Table 365: DestOutputProfile is an ICC profile stream, which an ICCBased colour space (8.6.5.5) also names, so a page space whose stream holds exactly the profile, with N 4, is shared rather than embedded again. Only the ColorSpace resources of pages are searched, and a stream is decoded only when its N is 4, once however many pages name it.
const pageProfileStream = (internals: DocumentInternals, profile: Uint8Array): PdfReference | undefined => {
  const { objects } = internals;
  const cache = createInheritedCache();
  const seen = new Set<string>();
  // Pages that share a ColorSpace dictionary, as kids inheriting their Resources do (ISO 32000-1:2008, 7.7.3.4), search it once: an indirect one by its reference, which a parse made again under cache pressure keeps, and a direct one by its entries, which a parse of its holder makes anew and charges.
  const searchedReferences = new Set<string>();
  const searchedEntries = new WeakSet<PdfDictionaryEntries>();
  for (const entry of internals.pages) {
    const spaces = tolerated(() => {
      const value = effectiveResources(objects, entry, cache)?.get(key('ColorSpace'));
      if (value?.kind === 'reference') {
        const text = referenceKey(value);
        if (searchedReferences.has(text)) {
          return undefined;
        }
        searchedReferences.add(text);
      }
      return objects.deref(value);
    });
    if (spaces?.kind !== 'dictionary' || searchedEntries.has(spaces.entries)) {
      continue;
    }
    searchedEntries.add(spaces.entries);
    for (const [, value] of spaces.entries.entries()) {
      const found = tolerated(() => {
        const space = objects.deref(value);
        const stream = space?.kind === 'array' ? space.items[1] : undefined;
        if (space?.kind !== 'array' || nameOf(objects.deref(space.items[0])) !== 'ICCBased' || stream?.kind !== 'reference') {
          return undefined;
        }
        const text = referenceKey(stream);
        if (seen.has(text)) {
          return undefined;
        }
        seen.add(text);
        const object = objects.deref(stream);
        if (object?.kind !== 'stream' || [...object.dictionary.entries()].some(([name]) => !sharedProfileKeys.has(latin1(name)))) {
          return undefined;
        }
        const components = objects.deref(object.dictionary.get(key('N')));
        if (components?.kind !== 'integer' || components.value !== 4) {
          return undefined;
        }
        const bytes = decodedData(internals, object);
        return typeof bytes !== 'string' && sameBytes(bytes, profile) ? { ...stream } : undefined;
      });
      if (found !== undefined) {
        return found;
      }
    }
  }
  return undefined;
};

const writeIntent = (document: LoadedDocument, options: OutputIntentOptions): OutputIntentChange => {
  const prepared = prepare(document, options);
  const { existing, internals } = prepared;
  const retained = existing.filter(intent => intent.matches);
  const sameSubtype = retained.filter(intent => intent.subtype === 'GTS_PDFX');
  const sameGts = sameSubtype.find(intent => intent.identifier === options.outputConditionIdentifier) ?? sameSubtype[0];
  // The file names one PDF/X printing condition, the one written, so every other GTS_PDFX intent goes, except that a second reference to the one written is only not listed again.
  const relisted = (intent: ExistingIntent): boolean =>
    intent.reference !== undefined && sameGts?.reference !== undefined && referenceKey(intent.reference) === referenceKey(sameGts.reference);
  const removed = existing.filter(intent => !intent.matches || (intent.subtype === 'GTS_PDFX' && intent !== sameGts && !relisted(intent)));
  const reused = sameGts?.profile ?? retained.find(intent => intent.profile !== undefined)?.profile;
  const shared = reused === undefined ? pageProfileStream(internals, options.outputProfile) : undefined;
  const compressed = reused === undefined && shared === undefined ? deflateZlib(options.outputProfile) : undefined;
  const profile =
    reused ??
    shared ??
    document.object({
      kind: 'stream',
      dictionary: new Entries([
        [key('N'), pdfInteger(4)],
        [key('Filter'), pdfName('FlateDecode')],
      ]),
      data: compressed ?? new Uint8Array(),
    });
  if (reused !== undefined) {
    const stream = document.get(reused);
    if (stream.kind !== 'stream') {
      throw new ValidationError('the reused output profile is not a stream', 'unreadable-resource');
    }
    stream.dictionary.set(key('N'), pdfInteger(4));
    document.set(reused, stream);
  }
  const catalogLowered = place({ document, prepared, sameGts, removed, profile, options });
  internals.objects.requireFullRewrite('pdfx-preparation');
  if (options.pdfx !== false) {
    internals.lowerPdfX4Version(catalogLowered);
  }
  let action: OutputIntentChange['action'] = 'updated';
  if (removed.length > 0) {
    action = 'replaced';
  } else if (sameGts === undefined) {
    action = 'added';
  }
  return {
    action,
    removedSubtypes: removed.map(intent => intent.subtype),
    profile,
  };
};
