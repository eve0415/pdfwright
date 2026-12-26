import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { DifferenceArea, PdfDifference, PieceOwner, ValuePath, ValueSummary } from './pdfDifference.ts';
import type { GraphContext } from './valueGraph.ts';
import type { Place } from './valuePlace.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { dictionaryOf, latin1, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { originalValue } from '../save/originalValue.ts';

import { summarizeSource, ValueGraph } from './valueGraph.ts';
import { belowPlace, rootPlace, withPath, withWhere } from './valuePlace.ts';

const PIECE_INFO = pdfName('PieceInfo').bytes;
const LAST_MODIFIED = pdfName('LastModified').bytes;
const PIECE_INFO_NAME = 'PieceInfo';
const LAST_MODIFIED_NAME = 'LastModified';

/** What a comparison of page-piece data finds, by its place within the owner of the data, so that it can be reported again for another page that leads to the owner. */
export type PieceFinding =
  | {
      readonly kind: 'piece-info';
      readonly place: Place;
      readonly aspect: 'value' | 'stream-bytes' | 'source-bytes';
      readonly a: ValueSummary;
      readonly b: ValueSummary;
    }
  | { readonly kind: 'last-modified'; readonly place: Place; readonly a: Uint8Array | undefined; readonly b: Uint8Array | undefined }
  | { readonly kind: 'undecodable'; readonly place: Place; readonly document: 'a' | 'b'; readonly reason: string }
  | { readonly kind: 'ambiguous-duplicate-key'; readonly place: Place; readonly document: 'a' | 'b'; readonly key: Uint8Array };

/** Takes each finding as it is made. */
export type ReportFinding = (found: PieceFinding) => void;

/** The difference that a finding is for an owner at a place. */
export const pieceDifference = (found: PieceFinding, { owner, place }: { readonly owner: PieceOwner; readonly place: Place }): PdfDifference => {
  if (found.kind === 'piece-info') {
    return withPath({ kind: 'piece-info', owner, aspect: found.aspect, a: found.a, b: found.b }, found.place);
  }
  if (found.kind === 'last-modified') {
    return withPath({ kind: 'last-modified', owner, a: found.a, b: found.b }, found.place);
  }
  const where = belowPlace(place, found.place);
  return found.kind === 'undecodable'
    ? withWhere({ kind: 'undecodable', document: found.document, reason: found.reason }, where)
    : withWhere({ kind: 'ambiguous-duplicate-key', key: found.key, document: found.document }, where);
};

/** An owner of page-piece data in both documents. */
export interface OwnerPair {
  /** The owner's dictionary in each document. */
  readonly a: PdfDictionaryEntries | undefined;
  readonly b: PdfDictionaryEntries | undefined;
  /** The owner's object in each document, for reading the source bytes of a direct PieceInfo. */
  readonly referenceA: PdfReference | undefined;
  readonly referenceB: PdfReference | undefined;
}

type Pieces = readonly [PdfDirectObject | undefined, PdfDirectObject | undefined];

// An object that cannot be parsed reads as absent here; the value graph walks the same values and reports it.
const read = (document: DocumentInternals, value: PdfDirectObject | undefined): PdfObject | undefined => {
  try {
    return document.objects.deref(value);
  } catch (error: unknown) {
    if (isUnreadableObject(error)) {
      return undefined;
    }
    throw error;
  }
};

const dateBytes = (document: DocumentInternals, dictionary: PdfDictionaryEntries | undefined): Uint8Array | undefined => {
  const resolved = read(document, dictionary?.get(LAST_MODIFIED));
  return resolved?.kind === 'string' ? resolved.bytes : undefined;
};

// The source bytes of a PieceInfo written directly in the owner's dictionary; undefined when it is indirect or the owner has no source bytes.
const directSource = (document: DocumentInternals, reference: PdfReference | undefined): Uint8Array | undefined => {
  if (reference === undefined || document.objects.changes.has(reference.objectNumber)) {
    return undefined;
  }
  const original = originalValue(document.objects.store, reference.objectNumber);
  const node = original?.node.entries?.findLast(entry => latin1(entry.key) === PIECE_INFO_NAME)?.node;
  if (original === undefined || node === undefined || node.value.kind === 'reference') {
    return undefined;
  }
  return original.bytes.subarray(node.start, node.end);
};

/**
 * Compares page-piece data (ISO 32000-1:2008, 14.5) three ways: as a value graph, stream by stream by stored bytes, and, where PieceInfo is a direct object, by its source bytes.
 * The LastModified dates of the owner and of each data dictionary compare by bytes, since "modification dates shall be compared only for equality and not for sequential ordering" (14.5).
 */
export class PieceInfos {
  private readonly sides: GraphContext;
  private readonly areas: ReadonlySet<DifferenceArea>;
  /** What differs among the dates of the applications of each pair of indirect PieceInfo dictionaries, which many owners can share. */
  private readonly dates = new Map<string, ReadonlyArray<PieceFinding>>();

  /** Of the areas, `pieceInfo` and `lastModified` choose what is found; values that cannot be parsed are found for either. */
  constructor(sides: GraphContext, areas: ReadonlySet<DifferenceArea>) {
    this.sides = sides;
    this.areas = areas;
  }

  compare(owner: OwnerPair, report: ReportFinding): void {
    const { sides, areas } = this;
    // The dates and the data are walked together, and what was not asked for is dropped before anything keeps or counts it.
    const wanted: ReportFinding = found => {
      if (found.kind === 'undecodable' || areas.has(found.kind === 'last-modified' ? 'lastModified' : 'pieceInfo')) {
        report(found);
      }
    };
    const pieces: Pieces = [owner.a?.get(PIECE_INFO), owner.b?.get(PIECE_INFO)];
    const place = rootPlace([PIECE_INFO_NAME]);
    this.values(pieces, 'value', wanted);
    this.applicationDates(pieces, wanted);
    this.values(pieces, 'stream-bytes', wanted);
    // An indirect PieceInfo has no source bytes in its owner, which reading them would parse again.
    if (pieces.some(piece => piece !== undefined) && !pieces.some(piece => piece?.kind === 'reference')) {
      const a = directSource(sides.a, owner.referenceA);
      const b = directSource(sides.b, owner.referenceB);
      if (a !== undefined && b !== undefined && !sameBytes(a, b)) {
        wanted({ kind: 'piece-info', place, aspect: 'source-bytes', a: summarizeSource(a), b: summarizeSource(b) });
      }
    }
    this.date([owner.a, owner.b], [LAST_MODIFIED_NAME], wanted);
  }

  private values([a, b]: Pieces, aspect: 'value' | 'stream-bytes', report: ReportFinding): void {
    const graph = new ValueGraph(
      this.sides,
      {
        mismatch: found => {
          report({ kind: 'piece-info', place: found.place, aspect, a: found.a, b: found.b });
        },
        undecodable: (place, document, reason) => {
          report({ kind: 'undecodable', place, document, reason });
        },
        duplicateKey: (place, key, document) => {
          report({ kind: 'ambiguous-duplicate-key', place, document, key });
        },
      },
      aspect === 'stream-bytes' ? 'raw' : 'value',
    );
    graph.compare(a, b, [PIECE_INFO_NAME], 'pieceInfo');
  }

  private date(owners: readonly [PdfDictionaryEntries | undefined, PdfDictionaryEntries | undefined], path: ValuePath, report: ReportFinding): void {
    const a = dateBytes(this.sides.a, owners[0]);
    const b = dateBytes(this.sides.b, owners[1]);
    if (a !== undefined && b !== undefined) {
      this.sides.storedBytes.read(Math.min(a.length, b.length));
    }
    if (a !== b && (a === undefined || b === undefined || !sameBytes(a, b))) {
      report({ kind: 'last-modified', place: rootPlace(path), a, b });
    }
  }

  private applicationDates(pieces: Pieces, report: ReportFinding): void {
    const [pieceA, pieceB] = pieces;
    const key = pieceA?.kind === 'reference' && pieceB?.kind === 'reference' ? `${referenceKey(pieceA)}|${referenceKey(pieceB)}` : undefined;
    const known = key === undefined ? undefined : this.dates.get(key);
    if (known !== undefined) {
      chargeItems(known.length);
      for (const found of known) {
        report(found);
      }
      return;
    }
    const dataA = dictionaryOf(read(this.sides.a, pieceA));
    const dataB = dictionaryOf(read(this.sides.b, pieceB));
    const findings: Array<PieceFinding> = [];
    chargeItems(dataA === undefined || dataB === undefined ? 0 : dataA.size);
    for (const [application, value] of dataB === undefined ? [] : (dataA?.entries() ?? [])) {
      this.sides.storedBytes.read(application.length);
      const owners = [dictionaryOf(read(this.sides.a, value)), dictionaryOf(read(this.sides.b, dataB?.get(application)))] as const;
      if (owners[0] !== undefined && owners[1] !== undefined) {
        this.date(owners, [PIECE_INFO_NAME, latin1(application), LAST_MODIFIED_NAME], found => {
          findings.push(found);
          report(found);
        });
      }
    }
    if (key !== undefined) {
      this.dates.set(key, findings);
    }
  }
}
