import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { Differences } from './differenceList.ts';
import type { ValueSummary } from './pdfDifference.ts';
import type { GraphContext } from './valueGraph.ts';
import type { Place } from './valuePlace.ts';

import { documentVersion } from '../document/documentVersion.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { duplicatesOf, reportDuplicates } from './duplicateKeys.ts';
import { ValueGraph } from './valueGraph.ts';
import { belowPlace, rootPlace, withPath, withWhere } from './valuePlace.ts';

interface Sides {
  readonly a: DocumentInternals;
  readonly b: DocumentInternals;
}

const ROOT = pdfName('Root').bytes;
const INFO = pdfName('Info').bytes;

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
  reportDuplicates(objects.where, [duplicatesOf(sides.a, objects.a), duplicatesOf(sides.b, objects.b)], differences);
};
