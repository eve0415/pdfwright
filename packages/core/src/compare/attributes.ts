import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { DifferenceList, Differences } from './differenceList.ts';
import type { DuplicateKey } from './duplicateKeys.ts';
import type { ValueSummary } from './pdfDifference.ts';
import type { Owner } from './pieceInfo.ts';
import type { GraphContext } from './valueGraph.ts';
import type { Place } from './valuePlace.ts';

import { documentVersion } from '../document/documentVersion.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { dictionaryOf, latin1, nameEquals, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { duplicateKeys, reportDuplicates } from './duplicateKeys.ts';
import { comparePieceInfo } from './pieceInfo.ts';
import { ValueGraph } from './valueGraph.ts';
import { belowPlace, linkPlace, rootPlace, withPath, withWhere } from './valuePlace.ts';

interface Sides {
  readonly a: DocumentInternals;
  readonly b: DocumentInternals;
}

const ROOT = pdfName('Root').bytes;
const INFO = pdfName('Info').bytes;
const XOBJECT = pdfName('XObject').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;

// Page entries compared elsewhere: the tree link, content, resources, boxes and page-piece data.
const PAGE_COMPARED_ELSEWHERE = new Set([
  'Parent',
  'Contents',
  'Resources',
  'MediaBox',
  'CropBox',
  'BleedBox',
  'TrimBox',
  'ArtBox',
  'Rotate',
  'UserUnit',
  'PieceInfo',
  'LastModified',
]);
const CATALOG_COMPARED_ELSEWHERE = new Set(['Pages', 'PieceInfo', 'LastModified']);

export const pageDictionary = (document: DocumentInternals, page: PageEntry): PdfDictionaryEntries | undefined =>
  dictionaryOf(document.objects.resolve(page.reference.objectNumber, page.reference.generation));

export const catalogReference = (document: DocumentInternals): PdfReference | undefined => {
  const root = document.structure.trailer.get(ROOT);
  return root?.kind === 'reference' ? root : undefined;
};

export const catalogDictionary = (document: DocumentInternals): PdfDictionaryEntries | undefined => {
  const root = catalogReference(document);
  return root === undefined ? undefined : dictionaryOf(document.objects.resolve(root.objectNumber, root.generation));
};

interface Summaries {
  readonly a: ValueSummary;
  readonly b: ValueSummary;
}

interface GraphOutput {
  readonly differences: Differences;
  /** Where the compared values are, which undecodable differences start with. */
  readonly within: Place;
  readonly push: (place: Place, summaries: Summaries) => void;
}

const graph = (sides: GraphContext, { differences, within, push }: GraphOutput): ValueGraph =>
  new ValueGraph(sides, {
    mismatch: ({ place, a, b }) => {
      push(place, { a, b });
    },
    undecodable: (place, document, reason) => {
      differences.push(withWhere({ kind: 'undecodable', document, reason }, belowPlace(within, place)));
    },
    duplicateKey: (place, key, document) => {
      differences.push(withWhere({ kind: 'ambiguous-duplicate-key', key, document }, belowPlace(within, place)));
    },
  });

/** Compares the page entries no other area covers (ISO 32000-1:2008, 7.7.3.3, Table 30), such as Group, Annots, Metadata or SeparationInfo. */
export const comparePageAttributes = (
  sides: GraphContext,
  pages: { readonly page: number; readonly a: PageEntry; readonly b: PageEntry },
  differences: Differences,
): void => {
  const left = pageDictionary(sides.a, pages.a);
  const right = pageDictionary(sides.b, pages.b);
  if (left === undefined || right === undefined) {
    return;
  }
  const push = (place: Place, { a, b }: Summaries): void => {
    differences.push(withPath({ kind: 'page-attribute', page: pages.page, a, b }, place));
  };
  graph(sides, { differences, within: rootPlace(['page', pages.page]), push }).entries({ left, right, path: [], skip: PAGE_COMPARED_ELSEWHERE });
};

// The PDF version a document conforms to, 0 in documentVersion when neither its header nor its catalog names one.
const versionSummary = (document: DocumentInternals): ValueSummary => {
  const version = documentVersion(document);
  return version === 0 ? { kind: 'absent', text: '' } : { kind: 'version', text: `${String(Math.floor(version / 10))}.${String(version % 10)}` };
};

/**
 * Compares the version, the catalog, apart from the page tree and page-piece data, and the document information dictionary (ISO 32000-1:2008, 7.5.2, 7.7.2 and 14.3.3).
 * The version is the later of the header's and the catalog's, so documents that write one version in different places have the same; the catalog's Version is also compared as the entry it is.
 */
export const compareDocumentAttributes = (sides: GraphContext, differences: Differences): void => {
  const push = (place: Place, { a, b }: Summaries): void => {
    differences.push(withPath({ kind: 'document-attribute', a, b }, place));
  };
  const left = catalogDictionary(sides.a);
  const right = catalogDictionary(sides.b);
  const [versionA, versionB] = [versionSummary(sides.a), versionSummary(sides.b)];
  if (versionA.text !== versionB.text) {
    push(rootPlace(['Version']), { a: versionA, b: versionB });
  }
  const values = graph(sides, { differences, within: rootPlace([]), push });
  if (left !== undefined && right !== undefined) {
    values.entries({ left, right, path: ['Root'], skip: CATALOG_COMPARED_ELSEWHERE });
  }
  values.compare(sides.a.structure.trailer.get(INFO), sides.b.structure.trailer.get(INFO), ['Info']);
};

/**
 * Reports a key that one document's dictionary holds more than once and the other's does not: pdfwright reads the last value, so settling the duplicate may change the value it reads.
 * ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key."
 */
export const compareDuplicateKeys = (
  sides: Sides,
  objects: { readonly where: Place; readonly a: PdfReference | undefined; readonly b: PdfReference | undefined },
  differences: Differences,
): void => {
  const left = objects.a === undefined ? new Map<string, DuplicateKey>() : duplicateKeys(sides.a, objects.a.objectNumber);
  const right = objects.b === undefined ? new Map<string, DuplicateKey>() : duplicateKeys(sides.b, objects.b.objectNumber);
  reportDuplicates(objects.where, [left, right], differences);
};

type Side = 'a' | 'b';

// What names a compared Resources or XObject entry in its document, so that one many pages lead to is known again.
const nameOf = (sides: GraphContext, value: PdfDirectObject | undefined): string => {
  if (value === undefined) {
    return '';
  }
  return value.kind === 'reference' ? referenceKey(value) : sides.sites.ofStart(value);
};

/**
 * Compares the page-piece data of the form XObjects present under the same resource name in both documents, through their own resources, each form once for the page; objects that cannot be parsed are reported and skipped.
 * Forms among which nothing differs are not looked at again for a later page.
 */
export const compareFormPieces = (
  sides: GraphContext,
  { page, a, b }: { readonly page: number; readonly a: PdfDirectObject | undefined; readonly b: PdfDirectObject | undefined },
  pieces: DifferenceList,
): void => {
  const before = pieces.items.length;
  const onPage = rootPlace(['page', page]);
  const visited = new Set<string>();
  // Whether a pair of values has not been looked at for this page or found the same for an earlier one.
  const enter = (role: 'resources' | 'form', left: PdfDirectObject | undefined, right: PdfDirectObject | undefined): boolean => {
    const key = `${role} ${nameOf(sides, left)}|${nameOf(sides, right)}`;
    if (visited.has(key) || sides.sameForms.has(key)) {
      return false;
    }
    visited.add(key);
    return true;
  };
  const read = (side: Side, value: PdfDirectObject | undefined, place: Place): PdfObject | undefined => {
    try {
      return sides[side].objects.deref(value);
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      pieces.push(withWhere({ kind: 'undecodable', document: side, reason: error.message }, belowPlace(onPage, place)));
      return undefined;
    }
  };
  const xObjects = (side: Side, resources: PdfDirectObject | undefined, [place, within]: readonly [Place, Place]): PdfDictionaryEntries | undefined => {
    const dictionary = dictionaryOf(read(side, resources, place));
    return dictionaryOf(read(side, dictionary?.get(XOBJECT), within));
  };
  const formDictionary = (side: Side, value: PdfDirectObject | undefined, place: Place): PdfDictionaryEntries | undefined => {
    const resolved = read(side, value, place);
    return resolved?.kind === 'stream' && nameEquals(read(side, resolved.dictionary.get(SUBTYPE), linkPlace(place, 'Subtype')), 'Form')
      ? resolved.dictionary
      : undefined;
  };
  const pending: Array<{ readonly a: PdfDirectObject | undefined; readonly b: PdfDirectObject | undefined; readonly place: Place }> = [
    { a, b, place: rootPlace(['Resources']) },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (!enter('resources', next.a, next.b)) {
      continue;
    }
    const within = linkPlace(next.place, 'XObject');
    const formsA = xObjects('a', next.a, [next.place, within]);
    const formsB = xObjects('b', next.b, [next.place, within]);
    chargeItems(formsA?.size ?? 0);
    for (const [key, valueA] of formsA?.entries() ?? []) {
      const valueB = formsB?.get(key);
      if (!enter('form', valueA, valueB)) {
        continue;
      }
      const place = linkPlace(within, latin1(key));
      const formA = formDictionary('a', valueA, place);
      const formB = formDictionary('b', valueB, place);
      if (formA === undefined || formB === undefined) {
        continue;
      }
      const owner: Owner = {
        owner: withPath({ kind: 'form', page }, place),
        place: belowPlace(onPage, place),
        a: formA,
        b: formB,
        referenceA: valueA.kind === 'reference' ? valueA : undefined,
        referenceB: valueB?.kind === 'reference' ? valueB : undefined,
      };
      comparePieceInfo(sides, owner, pieces);
      pending.push({ a: formA.get(RESOURCES), b: formB.get(RESOURCES), place: linkPlace(place, 'Resources') });
    }
  }
  if (pieces.items.length === before) {
    for (const key of visited) {
      sides.sameForms.add(key);
    }
  }
};
