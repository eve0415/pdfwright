import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { Differences } from './differenceList.ts';
import type { DuplicateKey } from './duplicateKeys.ts';
import type { ValuePath, ValueSummary } from './pdfDifference.ts';
import type { Owner } from './pieceInfo.ts';
import type { GraphContext } from './valueGraph.ts';
import type { Place } from './valuePlace.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { pdfName } from '../object/pdfObject.ts';

import { duplicateKeys, reportDuplicates } from './duplicateKeys.ts';
import { ValueGraph } from './valueGraph.ts';
import { withPath, withWhere } from './valuePlace.ts';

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

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

const dictionaryOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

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
  readonly within: ValuePath;
  readonly push: (place: Place, summaries: Summaries) => void;
}

const graph = (sides: GraphContext, { differences, within, push }: GraphOutput): ValueGraph =>
  new ValueGraph(sides, {
    mismatch: ({ place, a, b }) => {
      push(place, { a, b });
    },
    undecodable: (place, document, reason) => {
      differences.push(withWhere({ kind: 'undecodable', document, reason }, within, place));
    },
    duplicateKey: (place, key, document) => {
      differences.push(withWhere({ kind: 'ambiguous-duplicate-key', key, document }, within, place));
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
  graph(sides, { differences, within: ['page', pages.page], push }).entries({ left, right, path: [], skip: PAGE_COMPARED_ELSEWHERE });
};

/** Compares the catalog, apart from the page tree and page-piece data, and the document information dictionary (ISO 32000-1:2008, 7.7.2 and 14.3.3). */
export const compareDocumentAttributes = (sides: GraphContext, differences: Differences): void => {
  const push = (place: Place, { a, b }: Summaries): void => {
    differences.push(withPath({ kind: 'document-attribute', a, b }, place));
  };
  const left = catalogDictionary(sides.a);
  const right = catalogDictionary(sides.b);
  const values = graph(sides, { differences, within: [], push });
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
  objects: { readonly where: ValuePath; readonly a: PdfReference | undefined; readonly b: PdfReference | undefined },
  differences: Differences,
): void => {
  const left = objects.a === undefined ? new Map<string, DuplicateKey>() : duplicateKeys(sides.a, objects.a.objectNumber);
  const right = objects.b === undefined ? new Map<string, DuplicateKey>() : duplicateKeys(sides.b, objects.b.objectNumber);
  reportDuplicates(objects.where, [left, right], differences);
};

type Side = 'a' | 'b';

/** Reports an object that cannot be parsed, from the document it is in. */
export type Unreadable = (where: ValuePath, side: Side, reason: string) => void;

/** Form XObjects present under the same resource name in both documents, through their own resources, as owners of page-piece data; objects that cannot be parsed are reported and skipped. */
export const formOwners = (
  sides: Sides,
  start: { readonly page: number; readonly a: PdfDirectObject | undefined; readonly b: PdfDirectObject | undefined },
  unreadable: Unreadable,
): Array<Owner> => {
  const owners: Array<Owner> = [];
  const visited = new Set<string>();
  const read = (side: Side, value: PdfDirectObject | undefined, where: ValuePath): PdfObject | undefined => {
    try {
      return sides[side].objects.deref(value);
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      unreadable(['page', start.page, ...where], side, error.message);
      return undefined;
    }
  };
  const xObjects = (side: Side, resources: PdfDirectObject | undefined, where: ValuePath): PdfDictionaryEntries | undefined => {
    const dictionary = dictionaryOf(read(side, resources, where));
    return dictionaryOf(read(side, dictionary?.get(XOBJECT), [...where, 'XObject']));
  };
  const isForm = (side: Side, value: PdfDirectObject | undefined, where: ValuePath): PdfDictionaryEntries | undefined => {
    const resolved = read(side, value, where);
    const subtype = resolved?.kind === 'stream' ? resolved.dictionary.get(SUBTYPE) : undefined;
    return resolved?.kind === 'stream' && subtype?.kind === 'name' && latin1(subtype.bytes) === 'Form' ? resolved.dictionary : undefined;
  };
  const pending: Array<{ readonly a: PdfDirectObject | undefined; readonly b: PdfDirectObject | undefined; readonly path: ValuePath }> = [
    { a: start.a, b: start.b, path: ['Resources'] },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const formsA = xObjects('a', next.a, next.path);
    const formsB = xObjects('b', next.b, next.path);
    for (const [key, valueA] of formsA?.entries() ?? []) {
      const valueB = formsB?.get(key);
      const formPath = [...next.path, 'XObject', latin1(key)];
      const pair = `${JSON.stringify(valueA)}|${JSON.stringify(valueB)}`;
      if (visited.has(pair)) {
        continue;
      }
      visited.add(pair);
      const formA = isForm('a', valueA, formPath);
      const formB = isForm('b', valueB, formPath);
      if (formA === undefined || formB === undefined) {
        continue;
      }
      owners.push({
        owner: { kind: 'form', page: start.page, path: formPath },
        a: formA,
        b: formB,
        referenceA: valueA.kind === 'reference' ? valueA : undefined,
        referenceB: valueB?.kind === 'reference' ? valueB : undefined,
      });
      pending.push({ a: formA.get(RESOURCES), b: formB.get(RESOURCES), path: [...formPath, 'Resources'] });
    }
  }
  return owners;
};
