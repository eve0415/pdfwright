import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { InfoValue } from './documentInfo.ts';
import type { MappedProperty, MetadataMapping } from './mapping.ts';
import type { MetadataFinding } from './metadataFinding.ts';
import type { ScannedPackets } from './packetScan.ts';
import type { ReadPacket, ReadXmp, XmpPacket } from './xmp/readXmp.ts';

import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { documentVersion } from '../document/documentVersion.ts';
import { currentMeter } from '../document/operation.ts';
import { mustPropagate } from '../document/operation.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeStream } from '../filter/decodeStream.ts';
import { pdfName } from '../object/pdfObject.ts';
import { reachableObjects } from '../resourceGraph/reachableObjects.ts';

import { readInfoValues } from './documentInfo.ts';
import { mapMetadata } from './mapping.ts';
import { scanPackets } from './packetScan.ts';
import { parseXmp, xmpTokenLimit } from './xmp/readXmp.ts';
import { DEFAULT_XML_LIMITS } from './xmp/xmlTokenizer.ts';

/** What `readMetadata` reads: `'catalog'` reads the document information dictionary and the catalog's metadata stream alone, and `'all'` also walks every object for component and orphaned packets and scans the source for packet headers. */
export type MetadataScope = 'catalog' | 'all';

/** The XMP token limit and the scope of a metadata read; a packet past the limit is reported unreadable, and an invalid limit or scope raises InvalidArgumentError without a reason. */
export interface ReadMetadataOptions {
  /** Most XML tokens in one XMP packet; default 160,000. A packet above the cap is reported as unreadable and its bytes are left intact. */
  readonly maxXmpTokens?: number;
  /** What to read; default `'all'`. With `'catalog'`, `packets` is `'not-read'` and the findings that only the walk and the scan report, `orphan-metadata` and `superseded-packets`, are absent. */
  readonly scope?: MetadataScope;
}

/** A metadata stream reached through the Metadata entry of an object other than the catalog (ISO 32000-1:2008, Table 316). */
export interface ComponentPacket {
  /** The indirect object whose value holds the Metadata entry, directly or in a nested dictionary such as a marked-content property list. */
  readonly owner: PdfReference;
  readonly reference: PdfReference;
}

/** The metadata streams other objects carry, the orphaned ones, and the packet headers a byte scan of the source finds. */
export interface MetadataPackets {
  readonly components: ReadonlyArray<ComponentPacket>;
  readonly orphans: ReadonlyArray<PdfReference>;
  /** Counts packet headers by location, scanning filtered metadata streams once each in their decoded form. */
  readonly scanned: ScannedPackets;
}

/** The Info dictionary, catalog XMP packet, mapped properties, authority, component and orphan packets, and findings read under ISO 32000-1:2008, 14.3 and XMP Part 3, Table 20. */
export interface DocumentMetadata {
  /** The document information dictionary: its reference when it is an indirect object, and its values by key. */
  readonly info: { readonly reference: PdfReference | undefined; readonly values: ReadonlyMap<string, InfoValue> } | undefined;
  /** The stream the catalog's Metadata entry names, as a packet, or why it cannot be read. */
  readonly xmp:
    | { readonly reference: PdfReference; readonly packet: XmpPacket }
    | { readonly reference: PdfReference; readonly unreadable: string }
    | undefined;
  /** One entry per row of XMP Part 3 Table 20. */
  readonly properties: ReadonlyArray<MappedProperty>;
  readonly authority: 'xmp' | 'info' | 'indeterminate';
  /** The component and orphaned packets and the byte scan, or `'not-read'` when the read's scope is `'catalog'`; a type-checked caller cannot read `orphans`, even through `?.`, until it has ruled the string out, and untyped JavaScript reads `undefined` from it. */
  readonly packets: MetadataPackets | 'not-read';
  readonly findings: ReadonlyArray<MetadataFinding>;
}

const INFO = pdfName('Info').bytes;
const ROOT = pdfName('Root').bytes;
const METADATA = pdfName('Metadata').bytes;
const TYPE = pdfName('Type').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const FILTER = pdfName('Filter').bytes;

const nameIs = (value: PdfDirectObject | undefined, expected: string): boolean =>
  value?.kind === 'name' && new TextDecoder('latin1').decode(value.bytes) === expected;

const entriesOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

const ignore = (): void => {
  // Decoding warnings for a packet are reported by the packet's own findings.
};

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

/** The document packet as read: the packet with what an edit needs, or why it cannot be read, and the stream that holds it. */
export type DocumentPacket =
  | { readonly reference: PdfReference; readonly packet: ReadPacket; readonly stream: PdfStream }
  | { readonly reference: PdfReference; readonly unreadable: string; readonly stream: PdfStream | undefined };

/** Reads the parts of the document's metadata, collecting findings as it goes. */
export class MetadataReader {
  private readonly document: DocumentInternals;
  private readonly maxXmpTokens: number;
  readonly findings: Array<MetadataFinding> = [];

  constructor(document: DocumentInternals, maxXmpTokens: number = DEFAULT_XML_LIMITS.maxTokens) {
    this.document = document;
    this.maxXmpTokens = maxXmpTokens;
  }

  report(code: MetadataFinding['code'], detail: string): void {
    this.findings.push({ code, detail });
  }

  // Objects that cannot be parsed read as absent here, as loading already reported them, and so do objects whose resolution nests past the stream resolution limit.
  private resolve(value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.document.objects.deref(value);
    } catch (error: unknown) {
      if (isUnreadableObject(error)) {
        return undefined;
      }
      throw error;
    }
  }

  // ISO 32000-1:2008, Table 15, Info: "(Optional; shall be an indirect reference)".
  info(): (NonNullable<DocumentMetadata['info']> & { readonly entries: PdfDictionaryEntries }) | undefined {
    const stored = this.document.objects.trailer(this.document.structure.trailer).get(INFO);
    const value = this.resolve(stored);
    if (value?.kind !== 'dictionary') {
      this.report('info-missing', 'the trailer has no document information dictionary');
      return undefined;
    }
    const reference = stored?.kind === 'reference' ? stored : undefined;
    if (reference === undefined) {
      this.report('info-not-indirect', 'the trailer holds the document information dictionary directly, not by reference');
    }
    return { reference, entries: value.entries, values: readInfoValues(value.entries, item => this.resolve(item), documentVersion(this.document)) };
  }

  private packetOf(reference: PdfReference, value: PdfStream): ReadXmp {
    // ISO 32000-1:2008, Table 315: Type "shall be Metadata for a metadata stream", and Subtype "shall be XML".
    if (!nameIs(value.dictionary.get(TYPE), 'Metadata') || !nameIs(value.dictionary.get(SUBTYPE), 'XML')) {
      this.report('metadata-dictionary', `the metadata stream ${String(reference.objectNumber)} lacks Type Metadata or Subtype XML`);
    }
    // ISO 32000-1:2008, 14.3.2, NOTE 2: the metadata "is visible as plain text to tools that are not PDF-aware only if the metadata stream is both unfiltered and unencrypted".
    if (value.dictionary.has(FILTER)) {
      this.report('metadata-filtered', `the metadata stream ${String(reference.objectNumber)} is filtered`);
    }
    try {
      return parseXmp(
        decodeStream(value, {
          maxDecodedBytes: this.document.maxDecodedBytes,
          joinIdentity: this.document.objects.store.joinStream,
          meter: currentMeter(),
          warn: ignore,
          deref: item => this.document.objects.deref(item),
        }),
        this.maxXmpTokens,
      );
    } catch (error: unknown) {
      // The operation's budget running out ends the operation rather than making this one stream undecodable.
      if (!mustPropagate(error) && (error instanceof ParseError || error instanceof UnsupportedFeatureError || error instanceof ResourceLimitError)) {
        return { ok: false, reason: 'undecodable' };
      }
      throw error;
    }
  }

  // ISO 32000-1:2008, Table 28, Metadata: "(Optional; PDF 1.4; shall be an indirect reference) A metadata stream that shall contain metadata for the document".
  xmp(catalog: PdfDictionaryEntries | undefined): DocumentPacket | undefined {
    const stored = catalog?.get(METADATA);
    const resolved = this.resolve(stored);
    // ISO 32000-1:2008, 7.3.7: a null value is treated as an absent entry, and 7.3.10 reads a reference to an undefined object as a reference to null.
    const value = resolved?.kind === 'null' ? undefined : resolved;
    if (stored?.kind !== 'reference' || value === undefined) {
      this.report(value === undefined ? 'xmp-missing' : 'metadata-not-stream', 'the catalog has no metadata stream');
      return undefined;
    }
    if (value.kind !== 'stream') {
      this.report(
        'metadata-not-stream',
        `the catalog Metadata entry names ${value.kind === 'dictionary' ? 'a dictionary' : `an object of type ${value.kind}`}, not a stream`,
      );
      return { reference: stored, unreadable: 'not-a-stream', stream: undefined };
    }
    const read = this.packetOf(stored, value);
    if (!read.ok) {
      this.report(read.reason === 'doctype' ? 'xmp-doctype' : 'xmp-unreadable', `the document packet cannot be read: ${read.reason}`);
      return { reference: stored, unreadable: read.reason, stream: value };
    }
    for (const finding of read.packet.findings) {
      this.report(finding.code, finding.detail);
    }
    return { reference: stored, packet: read.packet, stream: value };
  }

  // Every Metadata entry of every reachable object, looking into direct dictionaries and arrays, such as marked-content property lists in a page's Resources.
  components(reachable: ReadonlyMap<number, number>, catalogNumber: number | undefined): Array<ComponentPacket> {
    const components: Array<ComponentPacket> = [];
    for (const [objectNumber, generation] of reachable) {
      const work: Array<PdfObject> = [];
      const value = this.resolve({ kind: 'reference', objectNumber, generation });
      if (objectNumber === catalogNumber && value?.kind === 'dictionary') {
        for (const [, entry] of value.entries.entries()) {
          if (entry.kind === 'dictionary' || entry.kind === 'array') {
            work.push(entry);
          }
        }
      } else if (value !== undefined) {
        work.push(value);
      }
      for (let item = work.pop(); item !== undefined; item = work.pop()) {
        if (item.kind === 'array') {
          for (const element of item.items) {
            work.push(element);
          }
        }
        const entries = entriesOf(item);
        if (entries === undefined) {
          continue;
        }
        for (const [key, entry] of entries.entries()) {
          if (entry.kind === 'reference' && nameIs({ kind: 'name', bytes: key }, 'Metadata')) {
            components.push({ owner: { kind: 'reference', objectNumber, generation }, reference: entry });
          } else if (entry.kind === 'dictionary' || entry.kind === 'array') {
            work.push(entry);
          }
        }
      }
    }
    return components.toSorted(
      (left, right) => left.owner.objectNumber - right.owner.objectNumber || left.reference.objectNumber - right.reference.objectNumber,
    );
  }

  // An in-use metadata object that nothing reachable from the trailer references, including a malformed XML stream missing the Type required by ISO 32000-1:2008, Table 315.
  orphans(reachable: ReadonlyMap<number, number>): Array<PdfReference> {
    const { objects } = this.document;
    const numbers = new Set([...objects.store.index.inUse(), ...objects.changes.keys()]);
    const orphans: Array<PdfReference> = [];
    for (const objectNumber of [...numbers].toSorted((left, right) => left - right)) {
      const generation = objects.generationOf(objectNumber);
      if (generation === undefined || reachable.has(objectNumber)) {
        continue;
      }
      const reference: PdfReference = { kind: 'reference', objectNumber, generation };
      const value = this.resolve(reference);
      const entries = entriesOf(value);
      if (!nameIs(entries?.get(TYPE), 'Metadata') && !(value?.kind === 'stream' && nameIs(entries?.get(SUBTYPE), 'XML'))) {
        continue;
      }
      orphans.push(reference);
      this.report('orphan-metadata', `the metadata object ${String(objectNumber)} is in use but nothing reachable from the trailer references it`);
    }
    return orphans;
  }
}

const publicPacket = (xmp: DocumentPacket | undefined): DocumentMetadata['xmp'] => {
  if (xmp === undefined) {
    return undefined;
  }
  return 'packet' in xmp ? { reference: xmp.reference, packet: xmp.packet } : { reference: xmp.reference, unreadable: xmp.unreadable };
};

export interface MetadataState {
  readonly reader: MetadataReader;
  readonly info: ReturnType<MetadataReader['info']>;
  readonly catalog: { readonly reference: PdfReference; readonly entries: PdfDictionaryEntries } | undefined;
  readonly xmp: DocumentPacket | undefined;
  readonly mapping: MetadataMapping;
}

/** Info, the document packet and their mapping, read from the document as edited; the reader has their findings. */
export const readMetadataState = (internals: DocumentInternals, options: ReadMetadataOptions = {}): MetadataState => {
  const reader = new MetadataReader(internals, xmpTokenLimit(options));
  const info = reader.info();
  const root = internals.objects.trailer(internals.structure.trailer).get(ROOT);
  const catalogValue = internals.objects.deref(root);
  const catalog = root?.kind === 'reference' && catalogValue?.kind === 'dictionary' ? { reference: root, entries: catalogValue.entries } : undefined;
  const xmp = reader.xmp(catalog?.entries);
  const mapping = mapMetadata(info?.values, xmp !== undefined && 'packet' in xmp ? xmp.packet : undefined);
  for (const finding of mapping.findings) {
    reader.report(finding.code, finding.detail);
  }
  return { reader, info, catalog, xmp, mapping };
};

// A caller without type checking can pass any value as the scope.
const scopeOf = ({ scope = 'all' }: { readonly scope?: unknown }): MetadataScope => {
  if (scope === 'all' || scope === 'catalog') {
    return scope;
  }
  throw new InvalidArgumentError("scope must be 'catalog' or 'all'");
};

// The component and orphaned packets and the byte scan, which need every object reachable from the trailer and every object in use.
const walkPackets = (internals: DocumentInternals, { reader, catalog, xmp }: MetadataState): MetadataPackets => {
  const { objects: reachable } = reachableObjects(internals);
  const components = reader.components(reachable, catalog?.reference.objectNumber);
  const orphans = reader.orphans(reachable);
  const scanned = scanPackets(internals, {
    document: xmp?.reference.objectNumber,
    components: new Set(components.map(component => component.reference.objectNumber)),
    orphans: new Set(orphans.map(orphan => orphan.objectNumber)),
  });
  if (scanned.superseded > 0) {
    reader.report('superseded-packets', `${String(scanned.superseded)} packet headers lie in earlier revisions or outside any object in use`);
  }
  return { components, orphans, scanned };
};

/**
 * Reads the document's metadata: the document information dictionary, the catalog's XMP packet, their agreement row by row of XMP Part 3 Table 20 and the authority ISO 32000-1:2008, 14.3.2 gives, and, with the default scope `'all'`, the component and orphaned metadata streams and the packet headers a byte scan finds.
 * With scope `'catalog'` it resolves only the trailer's Info and Root entries; the objects Info's values name, with what parsing them needs, such as a stream value's indirect Length; the catalog's Version and Metadata entries; the metadata stream's Length, Filter and DecodeParms and the objects they name; and each object stream that holds one of these, with its own Filter and DecodeParms and the objects they name; `packets` is then `'not-read'`.
 * A stream among these whose Length is wrong is recovered by finding its endstream keyword in the loaded document's index of them, which reads backward from the end of the file for the last keyword once, without a charge, and forward from the stream's data to the keyword that decides it, never a block that an earlier search read; as in every read, the bytes it reads forward count against `maxProcessedBytes`.
 * It never throws for damaged metadata; what cannot be read is reported as a finding.
 * With scope `'all'`, the reachability walk parses every object reachable from the trailer once, the orphan check every object in use, and the byte scan reads the whole source.
 */
export const readMetadata = (document: LoadedDocument, options: ReadMetadataOptions = {}): DocumentMetadata =>
  withDocumentOperation(document, () => {
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new InvalidArgumentError('readMetadata needs a document from loadDocument');
    }
    const scope = scopeOf(options);
    const state = readMetadataState(internals, options);
    const packets = scope === 'all' ? walkPackets(internals, state) : 'not-read';
    const { reader, info, xmp, mapping } = state;
    return {
      info: info === undefined ? undefined : { reference: info.reference, values: info.values },
      xmp: publicPacket(xmp),
      properties: mapping.properties,
      authority: mapping.authority,
      packets,
      findings: reader.findings,
    };
  });
