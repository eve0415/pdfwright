import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PrintingCondition } from './printingConditions.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { versionNumber } from '../document/readStructure.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { PdfwrightError } from '../error/pdfwrightError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { decodedData } from '../font/fontValues.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { pdfTextString, readTextString, readTextStringBeforePdf20, textStringBeforePdf20 } from '../metadata/documentInfo.ts';
import { PdfDictionaryEntries as Entries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfString } from '../object/pdfObject.ts';
import { reachableObjects } from '../resourceGraph/reachableObjects.ts';

import { registeredPrintingConditions } from './printingConditions.ts';

/** Embeds a CMYK output profile and printing-condition identifier; conflicting intents are refused and PDF/X version handling defaults on, with ValidationError reasons `output-intent-conflict`, `color-space`, or, when lowering the version for PDF/X, `pdf-extensions` under ISO 32000-1:2008, 14.11.5, Table 365. */
export interface OutputIntentOptions {
  /** Output-class CMYK ICC profile embedded in the intent. */
  readonly outputProfile: Uint8Array;
  /** Identifier of the intended printing condition. */
  readonly outputConditionIdentifier: string;
  /** Description required for an unregistered condition. */
  readonly info?: string;
  /** Human-readable condition, defaulting from the registry when known. */
  readonly outputCondition?: string;
  /** Registry URI for a registered condition. */
  readonly registryName?: string;
  /** Whether to refuse or replace a conflicting intent; defaults to refuse. */
  readonly existing?: 'refuse' | 'replace';
  /** Whether to write PDF version 1.6 in place of a higher catalog Version and header version, for PDF/X-4, refusing a catalog with Extensions and, in a PDF 2.0 file, re-encoding the UTF-8 text strings of the Info dictionary and of the descriptions kept from an existing intent as UTF-16BE; defaults to true. */
  readonly pdfx?: boolean;
}

/** Reports whether an output intent was added, updated, or replaced, the removed subtypes, and the embedded profile reference under ISO 32000-1:2008, 14.11.5, Table 365. */
export interface OutputIntentChange {
  readonly action: 'added' | 'updated' | 'replaced';
  readonly removedSubtypes: ReadonlyArray<string>;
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
const nameOf = (value: PdfObject | undefined): string | undefined => (value?.kind === 'name' ? new TextDecoder('latin1').decode(value.bytes) : undefined);
const sameIdentity = (a: IccProfile, b: IccProfile): boolean => a.identity.every((byte, index) => byte === b.identity[index]);

interface ReadExistingInput {
  readonly internals: DocumentInternals;
  readonly catalog: PdfDictionaryEntries;
  readonly destination: IccProfile;
  readonly replacement: boolean;
  readonly pdf20: boolean;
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
    if (replacement && error instanceof PdfwrightError) {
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
    if (error instanceof ParseError || (removed && error instanceof PdfwrightError)) {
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
        if (!(error instanceof PdfwrightError)) {
          throw error;
        }
        unparsed.push(value);
      }
    }
  }
  return unparsed;
};

const readExisting = ({ internals, catalog, destination, replacement, pdf20 }: ReadExistingInput): Array<ExistingIntent> => {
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
    const identifier = identifierValue?.kind === 'string' ? (pdf20 ? readTextString : readTextStringBeforePdf20)(identifierValue.bytes).text : undefined;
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
  /** Whether the input is a PDF 2.0 file, whose text strings may be UTF-8. */
  readonly pdf20: boolean;
}

const prepare = (document: LoadedDocument, options: OutputIntentOptions): Prepared => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable', 'unreadable-resource');
  }
  const destination = parseIccProfile(options.outputProfile);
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
  if (options.outputConditionIdentifier.length === 0 || (condition === undefined && options.info === undefined)) {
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
  // ISO 32000-1:2008, 7.7.2, Table 28: the catalog Version is the document's version when it is later than the header's, and 7.9.2.2 has no UTF-8, so the text of a file before PDF 2.0 is read without it.
  const catalogVersion = nameOf(catalog.entries.get(key('Version')));
  const pdf20 = Math.max(versionNumber(internals.structure.headerVersion), catalogVersion === undefined ? 0 : versionNumber(catalogVersion)) >= 20;
  const existing = readExisting({ internals, catalog: catalog.entries, destination, replacement: options.existing === 'replace', pdf20 });
  return { internals, root, catalog: catalog.entries, condition, existing, pdf20 };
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

// ISO 32000-1:2008, 7.9.2.2 has text strings in PDFDocEncoding or UTF-16BE only, so the text kept from a PDF 2.0 file, which may be UTF-8, is re-encoded for the PDF 1.6 file PDF/X-4 writes.
// The re-encoded string is written into the dictionary itself, since an indirect one may be shared, as the lookup of an Indexed colour space for instance, and the objects it replaces are listed; one that cannot be read is left for the save to report, and one with no UTF-16BE form that reads the same is left as stored.
/** Whether any text was re-encoded, and the indirect objects whose place it took. */
interface LoweredText {
  readonly changed: boolean;
  readonly replaced: Array<PdfReference>;
}

const lowerText = (internals: DocumentInternals, entries: PdfDictionaryEntries, names: ReadonlyArray<Uint8Array>): LoweredText => {
  const replaced: Array<PdfReference> = [];
  let changed = false;
  for (const name of names) {
    const stored = entries.get(name);
    let value: PdfObject | undefined;
    try {
      value = internals.objects.deref(stored);
    } catch (error: unknown) {
      if (!(error instanceof PdfwrightError)) {
        throw error;
      }
    }
    const bytes = value?.kind === 'string' ? textStringBeforePdf20(value.bytes) : undefined;
    if (value?.kind === 'string' && bytes !== undefined && bytes !== value.bytes) {
      entries.set(name, pdfString(bytes, 'hex'));
      changed = true;
      if (stored?.kind === 'reference') {
        replaced.push(stored);
      }
    }
  }
  return { changed, replaced };
};

const DATES = new Set(['CreationDate', 'ModDate']);

// ISO 32000-1:2008, 14.3.3: "The value associated with any key not specifically mentioned in Table 317 shall be a text string", and so are the Table 317 entries other than the two dates and Trapped, a name.
const lowerInfoText = (document: LoadedDocument, internals: DocumentInternals): Array<PdfReference> => {
  const stored = internals.objects.trailer(internals.structure.trailer).get(key('Info'));
  let info: PdfObject | undefined;
  try {
    info = internals.objects.deref(stored);
  } catch (error: unknown) {
    if (!(error instanceof PdfwrightError)) {
      throw error;
    }
  }
  if (stored === undefined || info?.kind !== 'dictionary') {
    return [];
  }
  const entries = new Entries([...info.entries.entries()]);
  const names = [...entries.entries()].flatMap(([name]) => (DATES.has(new TextDecoder('latin1').decode(name)) ? [] : [name]));
  const { changed, replaced } = lowerText(internals, entries, names);
  if (changed && stored.kind === 'reference') {
    document.set(stored, pdfDictionary(entries));
  } else if (changed) {
    internals.objects.setTrailerEntry(key('Info'), pdfDictionary(entries));
  }
  return replaced;
};

interface PlaceInput {
  readonly document: LoadedDocument;
  readonly prepared: Prepared;
  readonly sameGts: ExistingIntent | undefined;
  readonly profile: PdfReference;
  readonly options: OutputIntentOptions;
}

const place = ({ document, prepared, sameGts, profile, options }: PlaceInput): boolean => {
  const { catalog, root, existing, internals, condition, pdf20 } = prepared;
  const unparsed = unparsedBehind(
    internals,
    existing.filter(intent => !intent.matches),
  );
  const entries = newEntries({ options, condition, sameGts, profile });
  // The text is re-encoded only from a PDF 2.0 file: a file before PDF 2.0 is left with the bytes it already holds.
  const catalogVersion = nameOf(catalog.get(key('Version')));
  const lowering = options.pdfx !== false && pdf20;
  const replacedText = lowering ? [...lowerText(internals, entries, describing.map(key)).replaced, ...lowerInfoText(document, internals)] : [];
  const intentReference = sameGts?.reference;
  const updated = intentReference ?? document.object(pdfDictionary(entries));
  if (intentReference !== undefined) {
    document.set(intentReference, pdfDictionary(entries));
  }
  // Each other kept intent goes into the same file, so its text strings, which Table 365 gives as OutputConditionIdentifier and the descriptions, are re-encoded too: in a copy written back to its object, once for an object the array lists twice and never over the GTS_PDFX intent written above.
  const loweredIntents = new Set(intentReference === undefined ? [] : [intentReference.objectNumber]);
  const keptEntries = (intent: ExistingIntent): PdfDictionaryEntries => {
    const copy = new Entries([...intent.entries.entries()]);
    const { changed, replaced } = lowerText(internals, copy, ['OutputConditionIdentifier', ...describing].map(key));
    replacedText.push(...replaced);
    if (changed && intent.reference !== undefined) {
      document.set(intent.reference, pdfDictionary(copy));
    }
    return copy;
  };
  const items: Array<PdfDirectObject> = [updated];
  for (const intent of existing) {
    // ISO 32000-1:2008, Table 28 and 7.3.10: OutputIntents holds output intent dictionaries, each written directly or as an indirect reference.
    const { reference } = intent;
    if (!intent.matches || intent === sameGts) {
      continue;
    }
    if (reference === undefined) {
      items.push(pdfDictionary(lowering ? keptEntries(intent) : intent.entries));
      continue;
    }
    if (lowering && !loweredIntents.has(reference.objectNumber)) {
      loweredIntents.add(reference.objectNumber);
      keptEntries(intent);
    }
    items.push(reference);
  }
  catalog.set(key('OutputIntents'), pdfArray(items));
  const catalogLowered = options.pdfx !== false && catalogVersion !== undefined && versionNumber(catalogVersion) > 16;
  if (catalogLowered) {
    catalog.set(key('Version'), pdfName('1.6'));
  }
  document.set(root, pdfDictionary(catalog));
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
  for (const intent of existing) {
    if (!intent.matches && intent.reference !== undefined) {
      remove(intent.reference);
    }
  }
  const reachable = reachableObjects(internals).objects;
  for (const intent of existing) {
    if (!intent.matches && intent.profile !== undefined && !reachable.has(intent.profile.objectNumber)) {
      remove(intent.profile);
    }
  }
  for (const reference of [...unparsed, ...replacedText]) {
    if (!reachable.has(reference.objectNumber)) {
      remove(reference);
    }
  }
  return catalogLowered;
};

/** Writes a GTS_PDFX output intent (ISO 32000-1:2008, 14.11.5, Table 365) whose DestOutputProfile is the caller's output-class CMYK profile; an existing intent with a different profile throws ValidationError `output-intent-conflict`, and one whose profile cannot be read throws, unless `existing` is `replace`, which removes both, keeping a profile object that other content uses or that is an object stream holding objects in use, and also removes each object that the removed intents reach, that cannot be parsed within the limits and that nothing else references, so that the document can still be saved. */
export const writeGtsPdfxOutputIntent = (document: LoadedDocument, options: OutputIntentOptions): OutputIntentChange => {
  const prepared = prepare(document, options);
  const { existing, internals } = prepared;
  const retained = existing.filter(intent => intent.matches);
  const sameGts = retained.find(intent => intent.subtype === 'GTS_PDFX');
  const reused = retained.find(intent => intent.profile !== undefined)?.profile;
  const compressed = reused === undefined ? deflateZlib(options.outputProfile) : undefined;
  const profile =
    reused ??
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
  const catalogLowered = place({ document, prepared, sameGts, profile, options });
  const removed = existing.filter(intent => !intent.matches);
  internals.objects.requireFullRewrite('color-conversion');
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
