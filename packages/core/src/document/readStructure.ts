import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { HeaderLocation } from '../xref/locate.ts';
import type { HeaderMismatch } from '../xref/objectIndex.ts';
import type { SectionChain } from '../xref/sectionChain.ts';
import type { AttemptLog, LoadLog } from './loadLog.ts';
import type { StoreContext } from './objectStore.ts';

import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { passesObjectLimit } from '../error/objectLimit.ts';
import { ParseError } from '../error/parseError.ts';
import { unreadable } from '../error/unreadable.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { refuseEncryption } from '../xref/encryption.ts';
import { loadHolders } from '../xref/loadHeld.ts';
import { hasDataAfter, locateStartxref, locatedEofEnd } from '../xref/locate.ts';
import { COMPRESSED, IN_FILE, ObjectIndex, validateHeaders } from '../xref/objectIndex.ts';
import { reconstructIndex } from '../xref/recover.ts';
import { readSectionChain, searchOrder } from '../xref/sectionChain.ts';

import { ObjectStore } from './objectStore.ts';

/**
 * How the file's structure was read. `intact`: as written, with no load warnings other than `dangling-reference`, `resources-missing`, `generation-mismatch`, `page-count-mismatch` and `xref-entry-length` for 19-byte entries, and `warnings-truncated` when there are more than 1,024 of them.
 * `tolerated`: as written, with at least one other load warning, whether or not it is among the 1,024 kept. `reconstructed`: the cross-reference data was rebuilt by scanning the file.
 * It describes the cross-reference data and the objects read while loading, the catalog and the page tree; a deviation found in an object read later is added to the warnings without changing it. Under `headerValidation: 'on-read'` it describes the entries of the objects read while loading, and an entry found later not to hold its object throws at that read without changing it.
 */
export type StructureStatus = 'intact' | 'tolerated' | 'reconstructed';

/** A copy of the parsed header, cross-reference sections, effective trailer, and structural status; reconstructed files have no section list under ISO 32000-1:2008, 7.5.4–7.5.8. */
export interface DocumentStructure {
  readonly status: StructureStatus;
  readonly headerOffset: number;
  readonly headerVersion: string;
  /** Cross-reference sections, newest first; empty when reconstructed. */
  readonly sections: ReadonlyArray<{ readonly kind: 'classic' | 'stream'; readonly offset: number; readonly hybridStream?: number }>;
  /** Format of the section startxref names; undefined when reconstructed. */
  readonly lastSectionKind: 'classic' | 'stream' | undefined;
  readonly linearized: boolean;
  /** The effective trailer: the newest section's, or the one a reconstruction chose. */
  readonly trailer: PdfDictionaryEntries;
}

export interface LoadSession {
  readonly source: ByteSource;
  readonly log: LoadLog;
  readonly options: Omit<StoreContext, 'warn' | 'names'> & {
    readonly recovery: 'refuse-ambiguous' | 'latest';
    readonly maxRecoveredObjects: number;
    readonly headerValidation: 'all' | 'on-read';
  };
  readonly names: Map<string, Uint8Array>;
}

/** A version such as 1.7 as a number such as 17, for comparison; 0 when the text is not a version. */
export const versionNumber = (text: string): number => {
  const match = /^(\d+)\.(\d+)$/u.exec(text);
  return match === null ? 0 : Number(match[1]) * 10 + Number(match[2]);
};

/** The version PDF/X-4 version lowering writes, as a header and a catalog Version spell it (ISO 15930-7:2010 is based on PDF 1.6). */
export const PDF_X4_VERSION_NAME = '1.6';
/** That version as `versionNumber` writes it: a later one is lowered to it, and text strings are read as it holds them. */
export const PDF_X4_VERSION: number = versionNumber(PDF_X4_VERSION_NAME);

/** Where the newest cross-reference section's trailer is, for copying it into an update; absent when reconstructed. */
export interface SaveBase {
  readonly trailerStart: number;
  readonly trailerEnd: number;
  /** Offset the section chain's offsets are relative to: the header position when they were read relative to it, else 0. */
  readonly shift: number;
  /** Offsets of the cross-reference streams the chain was read from, by object number; a rewrite never writes them. */
  readonly xrefStreams: ReadonlyMap<number, number>;
}

export interface ReadStructure {
  readonly store: ObjectStore;
  readonly structure: DocumentStructure;
  readonly base?: SaveBase;
  /** The objects reconstruction found but could not read, in the order of their warnings, which a save reports as left out whether or not their warnings were kept. */
  readonly unreadableObjects?: ReadonlyArray<number>;
}

const ROOT = pdfName('Root').bytes;
const SIZE = pdfName('Size').bytes;
const PAGES = pdfName('Pages').bytes;
const LINEARIZED = pdfName('Linearized').bytes;

// The most distinct names the document shares arrays for, each of at most 127 bytes, so that what it holds for them across its reads is bounded; the names past them are arrays of their own, equal by their bytes.
const MAX_DOCUMENT_NAMES = 4096;

// The most object numbers a refusal names, so that a file with many ambiguous objects does not decide how long the message is.
const NAMED_OBJECTS = 10;

const contextOf = (session: LoadSession, warn: (warning: LoadWarning) => void): StoreContext => ({
  ...session.options,
  warn,
  names: session.names,
  maxNames: MAX_DOCUMENT_NAMES,
});

const logged = (session: LoadSession): StoreContext =>
  contextOf(session, warning => {
    session.log.warn(warning);
  });

const checkEntryLengths = (chain: SectionChain, log: AttemptLog): void => {
  for (const { section } of chain.sections) {
    if (section.kind !== 'classic') {
      continue;
    }
    const irregular = section.entryLengths.filter(length => length !== 20 && length !== 19);
    // 19-byte entries (a lone LF) are read silently by every common reader; other lengths are reported by some.
    if (irregular.length > 0) {
      log.warn({ code: 'xref-entry-length', detail: `cross-reference entries of ${irregular.join(', ')} bytes instead of 20`, offset: section.offset });
    } else if (section.entryLengths.includes(19)) {
      log.note({ code: 'xref-entry-length', detail: 'cross-reference entries of 19 bytes instead of 20', offset: section.offset });
    }
  }
};

/** The file's linearization parameter dictionary, or undefined when its first object is not one (ISO 32000-1:2008, Annex F: it is the first indirect object in the file). */
export const linearizationDictionary = (store: ObjectStore): { readonly objectNumber: number; readonly entries: PdfDictionaryEntries } | undefined => {
  let first: number | undefined;
  let offset = Number.POSITIVE_INFINITY;
  for (const number of store.index.inUse()) {
    const entry = store.index.get(number);
    if (entry.type === IN_FILE && entry.location < offset) {
      offset = entry.location;
      first = number;
    }
  }
  const value = first === undefined ? undefined : store.load(first)?.value;
  return first !== undefined && value?.kind === 'dictionary' && value.entries.has(LINEARIZED) ? { objectNumber: first, entries: value.entries } : undefined;
};

const linearized = (store: ObjectStore): boolean => {
  try {
    return linearizationDictionary(store) !== undefined;
  } catch (error: unknown) {
    // The probe reads one object nothing may refer to; one there that cannot be read or passes a limit on one object is not the linearization dictionary, and it is refused if something reads it.
    if ((unreadable(error) && !(error instanceof GenerationMismatchError)) || passesObjectLimit(error)) {
      return false;
    }
    throw error;
  }
};

const hasCatalog = (store: ObjectStore, trailer: PdfDictionaryEntries): boolean => {
  const root = trailer.get(ROOT);
  if (root?.kind !== 'reference') {
    return false;
  }
  try {
    const catalog = store.resolve(root.objectNumber, root.generation);
    return catalog.kind === 'dictionary' && catalog.entries.has(PAGES);
  } catch (error: unknown) {
    if (error instanceof ParseError && !(error instanceof GenerationMismatchError)) {
      return false;
    }
    throw error;
  }
};

interface ShiftAttempt {
  readonly header: HeaderLocation;
  readonly startxref: number;
  readonly shift: number;
}

/** Reads, with any warnings discarded, what loading reads of a store past the catalog, so that a reading whose header checks wait for the reads is refused when one of those reads finds an entry that does not hold its object. */
export type LoadPathProbe = (store: ObjectStore, trailer: PdfDictionaryEntries) => void;

const mismatchError = (mismatch: HeaderMismatch): ParseError =>
  new ParseError(`object ${String(mismatch.objectNumber)} is not at its cross-reference offset`, mismatch.offset);

// One reading of the section chain, with every offset the file gives moved by `shift`; a ParseError means this reading does not describe the file.
// A bounded load lets go of the entries of the sections once the reading ends, and of its index too when the reading throws, so that a later reading or a reconstruction does not count them.
const readWithShift = (session: LoadSession, attempt: ShiftAttempt, log: AttemptLog, probe: LoadPathProbe | undefined): ReadStructure => {
  const holders = loadHolders();
  const entries = holders?.entries.rawBytes ?? 0;
  const index = holders?.index.rawBytes ?? 0;
  try {
    return readSections(session, attempt, log, probe);
  } catch (error: unknown) {
    holders?.index.release(holders.index.rawBytes - index);
    throw error;
  } finally {
    holders?.entries.release(holders.entries.rawBytes - entries);
  }
};

const readSections = (session: LoadSession, attempt: ShiftAttempt, log: AttemptLog, probe: LoadPathProbe | undefined): ReadStructure => {
  const { header, shift } = attempt;
  const { warn } = log;
  const chain = readSectionChain(session.source, { startxref: attempt.startxref, shift }, contextOf(session, warn));
  const sections = searchOrder(chain);
  refuseEncryption(sections.map(section => section.trailer));
  checkEntryLengths(chain, log);
  const index = ObjectIndex.fromSections(sections, shift);
  for (const number of index.inUse()) {
    const entry = index.get(number);
    if (entry.type === COMPRESSED && index.get(entry.location).type !== IN_FILE) {
      throw new ParseError(`object ${String(number)} names object stream ${String(entry.location)}, which is not in the file`, 0);
    }
  }
  // An update may reuse the number of an older cross-reference stream for an ordinary object, so a stream is known by its number and its offset.
  const xrefStreams = new Map<number, number>();
  for (const { section, hybrid } of chain.sections) {
    if (section.kind === 'stream') {
      xrefStreams.set(section.objectNumber, section.offset);
    }
    if (hybrid !== undefined) {
      xrefStreams.set(hybrid.objectNumber, hybrid.offset);
    }
  }
  const mismatch = validateHeaders(
    session.source,
    index,
    {
      skip: xrefStreams,
      offsetZero: objectNumber => {
        warn({ code: 'xref-entry-offset-zero', detail: `the in-use entry of object ${String(objectNumber)} has offset 0 and is read as free`, objectNumber });
      },
      headers: session.options.headerValidation,
    },
    session.options,
  );
  if (mismatch !== undefined) {
    throw mismatchError(mismatch);
  }
  const [newest] = chain.sections;
  const trailer = newest?.section.trailer;
  const store = new ObjectStore(session.source, index, contextOf(session, warn));
  if (trailer === undefined || !hasCatalog(store, trailer)) {
    throw new ParseError('the trailer has no Root that resolves to a document catalog', 0);
  }
  const size = trailer.get(SIZE);
  // ISO 32000-1:2008, Table 15, Size: objects numbered beyond it "shall be ignored"; every common reader keeps them, and so does pdfwright.
  if (size?.kind === 'integer' && index.size > size.value) {
    warn({ code: 'trailer-size-too-small', detail: `trailer Size ${String(size.value)} is not above the highest object number ${String(index.size - 1)}` });
  }
  const structure: DocumentStructure = {
    status: 'intact',
    headerOffset: header.offset,
    headerVersion: header.version,
    sections: chain.sections.map(({ section, hybrid }) =>
      hybrid === undefined ? { kind: section.kind, offset: section.offset } : { kind: section.kind, offset: section.offset, hybridStream: hybrid.offset },
    ),
    lastSectionKind: newest?.section.kind,
    linearized: linearized(store),
    trailer,
  };
  probe?.(store, trailer);
  // Under headerValidation 'on-read', an entry that a read of the load found not to hold its object refuses this reading, as the full check would have.
  if (store.headerMismatch !== undefined) {
    throw mismatchError(store.headerMismatch);
  }
  const base = newest === undefined ? undefined : { trailerStart: newest.section.trailerStart, trailerEnd: newest.section.trailerEnd, shift, xrefStreams };
  return base === undefined ? { store, structure } : { store, structure, base };
};

/**
 * Reads the cross-reference sections as written; a ParseError from here means they must be reconstructed.
 * Offsets in a file with bytes before its header are read relative to the header first, then as absolute offsets, and each reading must describe the whole file, or under headerValidation 'on-read' every object the load reads: the catalog, the first object, and what `probe` reads.
 */
export const readFromChain = (session: LoadSession, header: HeaderLocation, probe?: LoadPathProbe): ReadStructure => {
  const startxref = locateStartxref(session.source, session.options);
  if (startxref === undefined) {
    throw new ParseError('no startxref', session.source.length);
  }
  const eofEnd = locatedEofEnd(session.source, startxref.keyword);
  const shifts = header.offset > 0 ? [header.offset, 0] : [0];
  for (const [position, shift] of shifts.entries()) {
    try {
      const read = session.log.attempt(log => readWithShift(session, { header, startxref: startxref.offset, shift }, log, probe));
      if (eofEnd === undefined) {
        session.log.warn({ code: 'missing-eof', detail: 'the located startxref has no %%EOF marker', offset: startxref.keyword });
      } else if (hasDataAfter(session.source, eofEnd)) {
        session.log.warn({ code: 'trailing-data-after-eof', detail: 'non-whitespace bytes follow the located %%EOF marker', offset: eofEnd });
      }
      return read;
    } catch (error: unknown) {
      if (!(error instanceof ParseError) || error instanceof GenerationMismatchError || position === shifts.length - 1) {
        throw error;
      }
    }
  }
  throw new ParseError('unreadable cross-reference data', startxref.keyword);
};

/** Rebuilds the cross-reference data by scanning the file; ISO 32000-1:2008, Annex C.2 says a reader "may attempt to rebuild the table by scanning all the objects in the file" without defining how. */
export const reconstruct = (session: LoadSession, reason: string, header: HeaderLocation): ReadStructure => {
  const context = logged(session);
  const reconstruction = reconstructIndex(session.source, { ...context, maxRecoveredObjects: session.options.maxRecoveredObjects });
  if (reconstruction.objects === 0) {
    throw new ParseError('not a PDF file: no objects found', 0);
  }
  if (reconstruction.ambiguous.length > 0) {
    if (session.options.recovery === 'refuse-ambiguous') {
      const rest = reconstruction.ambiguous.length - NAMED_OBJECTS;
      const list = `${reconstruction.ambiguous.slice(0, NAMED_OBJECTS).join(', ')}${rest > 0 ? ` and ${String(rest)} more` : ''}`;
      throw new ParseError(
        `the reconstructed file holds differing or unreadable copies of objects ${list}, so pdfwright cannot choose one automatically; pass recovery: 'latest' to use the latest readable copies`,
        0,
      );
    }
    for (const objectNumber of reconstruction.ambiguous) {
      session.log.warn({
        code: 'recovery-ambiguous-object',
        detail: `object ${String(objectNumber)} has differing or unreadable copies; the latest readable one is used`,
        objectNumber,
      });
    }
  }
  for (const objectNumber of reconstruction.unreadable) {
    session.log.warn({
      code: 'recovery-unreadable-object',
      detail: `object ${String(objectNumber)} was found but could not be read, so references to it read as null`,
      objectNumber,
    });
  }
  const store = new ObjectStore(session.source, reconstruction.index, context);
  let trailer = reconstruction.trailers.findLast(candidate => hasCatalog(store, candidate));
  if (trailer === undefined) {
    const catalog = reconstruction.catalogs.at(-1);
    if (catalog === undefined) {
      throw new ParseError('no document catalog found', 0);
    }
    trailer = parsedDictionaryEntries([[ROOT, { kind: 'reference', objectNumber: catalog, generation: store.index.get(catalog).generation }]]);
  }
  session.log.warn({
    code: 'xref-reconstructed',
    detail: `cross-reference data reconstructed (${reason}): ${String(reconstruction.objects)} objects, ${String(reconstruction.objectStreams)} object streams`,
  });
  const structure: DocumentStructure = {
    status: 'reconstructed',
    headerOffset: header.offset,
    headerVersion: header.version,
    sections: [],
    lastSectionKind: undefined,
    linearized: linearized(store),
    trailer,
  };
  return { store, structure, unreadableObjects: reconstruction.unreadable };
};
