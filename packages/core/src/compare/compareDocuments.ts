import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { BoxName, EffectiveBoxes, InheritedCache } from '../document/loadedPage.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { Differences } from './differenceList.ts';
import type { DuplicateKeys } from './duplicateKeys.ts';
import type { CompareOptions, DifferenceArea, DocumentComparison, FontIdentity, PieceOwner, ValuePath } from './pdfDifference.ts';
import type { OwnerPair } from './pieceInfo.ts';
import type { GraphContext } from './valueGraph.ts';
import type { Place } from './valuePlace.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { createInheritedCache, effectiveBoxes, inherited } from '../document/loadedPage.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { optionReader } from '../error/optionReader.ts';
import { referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { withOperation } from '../operation/operation.ts';

import { catalogDictionary, catalogReference, compareDocumentAttributes, compareDuplicateKeys, comparePageAttributes, pageDictionary } from './attributes.ts';
import { DifferenceList } from './differenceList.ts';
import { DocumentFonts } from './documentFonts.ts';
import { duplicateKeys, NO_DUPLICATES, reportDuplicates, trailerDuplicateKeys, withinEntry } from './duplicateKeys.ts';
import { fontSet } from './fontSet.ts';
import { FormPieces } from './formPieces.ts';
import { comparePageContent } from './pageContent.ts';
import { pieceDifference, PieceInfos } from './pieceInfo.ts';
import { untilEdited } from './untilEdited.ts';
import { ValueGraph, graphContext } from './valueGraph.ts';
import { findingDifference, rootPlace, withPath } from './valuePlace.ts';

const AREAS: ReadonlyArray<DifferenceArea> = [
  'pages',
  'boxes',
  'content',
  'resources',
  'fonts',
  'pieceInfo',
  'lastModified',
  'pageAttributes',
  'documentAttributes',
];
const BOXES: ReadonlyArray<BoxName> = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'];
// The areas that read the page's resources: the resources themselves, the fonts they reach, and the forms whose PieceInfo and LastModified are compared.
const RESOURCE_AREAS: ReadonlyArray<DifferenceArea> = ['resources', 'fonts', 'pieceInfo', 'lastModified'];
const RESOURCES = pdfName('Resources').bytes;
const INHERITABLE = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
// A page's Resources that cannot be parsed, kept apart from a page that has none.
const UNREADABLE = Symbol('unreadable');
type PageResources = PdfDirectObject | undefined | typeof UNREADABLE;
const usable = (resources: PageResources): PdfDirectObject | undefined => (resources === UNREADABLE ? undefined : resources);

const reader = optionReader('compareDocuments', 'compare-options');
// On Node 26, a difference in a value of its own with two summaries of 120 characters holds about 660 bytes, or 830 when the value is an indirect object, whose outcome the comparison keeps, and one reported again for a page that shares the value about 200. This many of the largest hold about 54 MB, which leaves room for the documents in the 128 MB of memory a Cloudflare Workers isolate has.
const MAX_DIFFERENCES = 65_536;

const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

// The areas to compare. An unknown name is refused, since a comparison that left its area out would call documents that differ there equal.
const areasOf = (include: unknown): ReadonlySet<DifferenceArea> => {
  if (include === undefined) {
    return new Set(AREAS);
  }
  if (!isList(include)) {
    throw reader.refused('include', include, 'an array of areas');
  }
  return new Set(
    Array.from(include, (item, index) => {
      const area = AREAS.find(known => known === item);
      if (area === undefined) {
        throw reader.refused(`include[${String(index)}]`, item, `one of ${AREAS.join(', ')}`);
      }
      return area;
    }),
  );
};

interface Sides {
  readonly a: DocumentInternals;
  readonly b: DocumentInternals;
}

const internals = (document: LoadedDocument, name: string): DocumentInternals => {
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new InvalidArgumentError(`document ${name} was not loaded by loadDocument`);
  }
  return parts;
};

const sameNumbers = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

// ISO 32000-1:2008, 7.7.3.3, Table 30 and 7.7.3.4: the five boxes with inheritance and defaults, and the inheritable Rotate and non-inheritable UserUnit.
const compareBoxes = (page: number, [left, right]: readonly [EffectiveBoxes, EffectiveBoxes], differences: Differences): void => {
  for (const box of BOXES) {
    const a = left[box];
    const b = right[box];
    if (!sameNumbers(a.rect, b.rect) || a.explicit !== b.explicit) {
      differences.push({ kind: 'page-box', page, box, a: { value: a.rect, explicit: a.explicit }, b: { value: b.rect, explicit: b.explicit } });
    }
  }
  if (left.rotate !== right.rotate) {
    differences.push({ kind: 'page-setting', page, entry: 'Rotate', a: left.rotate, b: right.rotate });
  }
  if (left.userUnit !== right.userUnit) {
    differences.push({ kind: 'page-setting', page, entry: 'UserUnit', a: left.userUnit, b: right.userUnit });
  }
};

// Fonts compare as sets of identities (ISO 32000-1:2008, 9.6 and 9.9): which appear only in the second document and which only in the first.
const compareFonts = (
  page: number | 'document',
  [left, right]: readonly [ReadonlyMap<string, FontIdentity>, ReadonlyMap<string, FontIdentity>],
  differences: Differences,
): void => {
  const added = [...right].flatMap(([key, font]) => (left.has(key) ? [] : [font]));
  const removed = [...left].flatMap(([key, font]) => (right.has(key) ? [] : [font]));
  if (added.length > 0 || removed.length > 0) {
    differences.push({ kind: 'font-set', page, added, removed });
  }
};

const noDuplicatesYet = (): Map<string, DuplicateKeys> => new Map();

class Comparison {
  private readonly sides: GraphContext;
  private readonly include: ReadonlySet<DifferenceArea>;
  readonly differences: DifferenceList;
  private readonly pieces: PieceInfos;
  private readonly formPieces: FormPieces;
  private readonly fonts = { a: new Map<string, FontIdentity>(), b: new Map<string, FontIdentity>() };
  private readonly documentFonts: { readonly a: DocumentFonts; readonly b: DocumentFonts };
  private readonly duplicatesWithin: Readonly<Record<'a' | 'b', () => Map<string, DuplicateKeys>>>;
  private readonly inheritance: Readonly<Record<'a' | 'b', () => InheritedCache>>;

  constructor(sides: Sides, include: ReadonlySet<DifferenceArea>, maxDifferences: number) {
    this.differences = new DifferenceList(maxDifferences);
    this.sides = graphContext(sides.a, sides.b);
    const { storedBytes } = this.sides;
    this.documentFonts = { a: new DocumentFonts(sides.a, storedBytes), b: new DocumentFonts(sides.b, storedBytes) };
    this.include = include;
    this.duplicatesWithin = { a: untilEdited([sides.a.objects], noDuplicatesYet), b: untilEdited([sides.b.objects], noDuplicatesYet) };
    this.inheritance = { a: untilEdited([sides.a.objects], createInheritedCache), b: untilEdited([sides.b.objects], createInheritedCache) };
    this.pieces = new PieceInfos(this.sides, include);
    this.formPieces = new FormPieces(this.sides, this.pieces, difference => {
      this.differences.hold(difference);
    });
  }

  private ownedPieces(owner: PieceOwner, place: Place, pair: OwnerPair): void {
    this.pieces.compare(pair, found => {
      this.differences.hold(pieceDifference(found, { owner, place }));
    });
  }

  // Reads from one document; an object that cannot be parsed is reported where it was needed.
  private read<T>(side: 'a' | 'b', where: ValuePath, read: () => T): T | undefined {
    try {
      return read();
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      this.differences.push({ kind: 'undecodable', where, document: side, reason: error.message });
      return undefined;
    }
  }

  private pageResources(side: 'a' | 'b', page: number, entry: PageEntry): PageResources {
    const read = this.read(side, ['page', page, 'Resources'], () => ({
      value: inherited(this.sides[side].objects, entry, { key: RESOURCES, cache: this.inheritance[side]() })?.value,
    }));
    return read === undefined ? UNREADABLE : read.value;
  }

  // The duplicate keys within an attribute the page inherits, in the ancestor that holds it, worked out once for all the pages under that ancestor.
  private holderDuplicates(side: 'a' | 'b', entry: PageEntry, key: string): DuplicateKeys {
    try {
      const from = inherited(this.sides[side].objects, entry, { key: pdfName(key).bytes, cache: this.inheritance[side]() })?.from;
      if (from === undefined) {
        return NO_DUPLICATES;
      }
      const held = this.duplicatesWithin[side]();
      const name = `${referenceKey(from)} ${key}`;
      let duplicates = held.get(name);
      if (duplicates === undefined) {
        duplicates = withinEntry(duplicateKeys(this.sides[side], from.objectNumber), key);
        held.set(name, duplicates);
      }
      return duplicates;
    } catch (error: unknown) {
      // The areas that read the attribute report a value that cannot be parsed.
      if (isUnreadableObject(error)) {
        return NO_DUPLICATES;
      }
      throw error;
    }
  }

  // An attribute a page inherits (ISO 32000-1:2008, 7.7.3.4) is read from the ancestor that holds it, so that ancestor's duplicate keys within it count for the page.
  private inheritedDuplicates(page: number, [entryA, entryB]: readonly [PageEntry, PageEntry]): void {
    for (const key of INHERITABLE) {
      const duplicates = [this.holderDuplicates('a', entryA, key), this.holderDuplicates('b', entryB, key)] as const;
      reportDuplicates(rootPlace(['page', page]), duplicates, this.differences);
    }
  }

  private boxes(page: number, [entryA, entryB]: readonly [PageEntry, PageEntry]): void {
    const boxesA = this.read('a', ['page', page], () => effectiveBoxes(this.sides.a.objects, entryA, this.inheritance.a()));
    const boxesB = this.read('b', ['page', page], () => effectiveBoxes(this.sides.b.objects, entryB, this.inheritance.b()));
    if (boxesA !== undefined && boxesB !== undefined) {
      compareBoxes(page, [boxesA, boxesB], this.differences);
    }
  }

  private resources(page: number, [resourcesA, resourcesB]: readonly [PageResources, PageResources]): void {
    // As for any value that cannot be parsed, the undecodable difference is all there is to say.
    if (resourcesA === UNREADABLE || resourcesB === UNREADABLE) {
      return;
    }
    const { differences } = this;
    new ValueGraph(this.sides, {
      mismatch: ({ place, a, b }) => {
        differences.push(withPath({ kind: 'page-resources', page, a, b }, place));
      },
      found: found => {
        differences.push(findingDifference(found, rootPlace(['page', page])));
      },
    }).compare(resourcesA, resourcesB, ['Resources']);
  }

  // The fonts of one page of one document, with objects that cannot be read reported.
  private fontsOn(side: 'a' | 'b', page: number, [entry, resources]: readonly [PageEntry, PdfDirectObject | undefined]): Map<string, FontIdentity> {
    const found = fontSet(this.documentFonts[side], entry, resources);
    const reported = new Set<string>();
    for (const { from, reason } of found.unreadable) {
      if (reported.has(`${from}|${reason}`)) {
        continue;
      }
      reported.add(`${from}|${reason}`);
      this.differences.push({ kind: 'undecodable', where: ['page', page, from], document: side, reason });
    }
    // Any number of pages can share the same fonts, and a difference lists the fonts of its page.
    chargeItems(found.fonts.size);
    for (const [key, font] of found.fonts) {
      this.fonts[side].set(key, font);
    }
    return found.fonts;
  }

  private pageFonts(
    page: number,
    [entryA, entryB]: readonly [PageEntry, PageEntry],
    resources: readonly [PdfDirectObject | undefined, PdfDirectObject | undefined],
  ): void {
    const fontsA = this.fontsOn('a', page, [entryA, resources[0]]);
    const fontsB = this.fontsOn('b', page, [entryB, resources[1]]);
    compareFonts(page, [fontsA, fontsB], this.differences);
  }

  page(page: number, [entryA, entryB]: readonly [PageEntry, PageEntry]): void {
    const { sides, include, differences } = this;
    if (include.has('boxes')) {
      this.boxes(page, [entryA, entryB]);
    }
    if (include.has('content')) {
      comparePageContent(page, { ...sides, pageA: entryA, pageB: entryB }, differences);
    }
    // Only the areas that use the page's resources read them, so a Resources that cannot be parsed is reported only where it was needed.
    const resources = RESOURCE_AREAS.some(area => include.has(area))
      ? ([this.pageResources('a', page, entryA), this.pageResources('b', page, entryB)] as const)
      : ([undefined, undefined] as const);
    if (include.has('resources')) {
      this.resources(page, resources);
    }
    const [resourcesA, resourcesB] = [usable(resources[0]), usable(resources[1])];
    if (include.has('pieceInfo') || include.has('lastModified')) {
      this.ownedPieces({ kind: 'page', page }, rootPlace(['page', page]), {
        a: pageDictionary(sides.a, entryA),
        b: pageDictionary(sides.b, entryB),
        referenceA: entryA.reference,
        referenceB: entryB.reference,
      });
      this.formPieces.compare(page, [resourcesA, resourcesB]);
    }
    if (include.has('pageAttributes')) {
      comparePageAttributes(sides, { page, a: entryA, b: entryB }, differences);
      compareDuplicateKeys(sides, { where: rootPlace(['page', page]), a: entryA.reference, b: entryB.reference }, differences);
      this.inheritedDuplicates(page, [entryA, entryB]);
    }
    if (include.has('fonts')) {
      this.pageFonts(page, [entryA, entryB], [resourcesA, resourcesB]);
    }
  }

  document(): void {
    const { sides, include, differences } = this;
    if (include.has('fonts')) {
      // The document's font set covers every page, including those only one document has.
      for (const side of ['a', 'b'] as const) {
        const { pages } = sides[side];
        for (let page = Math.min(sides.a.pages.length, sides.b.pages.length); page < pages.length; page++) {
          const entry = pages[page];
          if (entry !== undefined) {
            this.fontsOn(side, page, [entry, usable(this.pageResources(side, page, entry))]);
          }
        }
      }
      compareFonts('document', [this.fonts.a, this.fonts.b], differences);
    }
    if (include.has('pieceInfo') || include.has('lastModified')) {
      this.ownedPieces({ kind: 'catalog' }, rootPlace(['Root']), {
        a: catalogDictionary(sides.a),
        b: catalogDictionary(sides.b),
        referenceA: catalogReference(sides.a),
        referenceB: catalogReference(sides.b),
      });
    }
    differences.release();
    if (include.has('documentAttributes')) {
      compareDocumentAttributes(sides, differences);
      compareDuplicateKeys(sides, { where: rootPlace(['Root']), a: catalogReference(sides.a), b: catalogReference(sides.b) }, differences);
      reportDuplicates(rootPlace(['trailer']), [trailerDuplicateKeys(sides.a), trailerDuplicateKeys(sides.b)], differences);
    }
  }
}

/**
 * Compares two loaded documents by what they show and carry, not by object numbers: page count, boxes, content, resources, fonts, page-piece data and the remaining page and document entries.
 * A PieceInfo written directly in its owner is also compared by its source bytes, which hold the object numbers it refers to, so one that only renumbering or respacing changed is a `piece-info` difference of aspect `source-bytes`.
 * Page content is read across spans, with a line feed between distinct streams so their division acts as white space. Differing content, of a page or of a form, tiling pattern or Type 3 glyph procedure, is lexed with the content reader's limits of 16,384 pending operands and 16,384 values in one operand; exceeding either throws ResourceLimitError.
 * Each difference means the documents differ there; a caller decides which kinds an edit was allowed to produce.
 * Both documents are read under one processed-bytes budget, the smaller of their two maxProcessedBytes, and one source-read budget, the smaller of their two maxSourceReadBytes.
 */
export const compareDocuments = (a: LoadedDocument, b: LoadedDocument, options: CompareOptions = {}): DocumentComparison => {
  const maxDifferences = reader.positive('maxDifferences', options.maxDifferences) ?? MAX_DIFFERENCES;
  const include = areasOf(options.include);
  const sides: Sides = { a: internals(a, 'a'), b: internals(b, 'b') };
  const limits = {
    maxProcessedBytes: Math.min(sides.a.maxProcessedBytes, sides.b.maxProcessedBytes),
    maxImageBytes: Math.min(sides.a.maxImageBytes, sides.b.maxImageBytes),
    maxSourceReadBytes: Math.min(sides.a.maxSourceReadBytes, sides.b.maxSourceReadBytes),
    stops: [...(sides.a.stops ?? []), ...(sides.b.stops ?? [])],
  };
  return withOperation([a, b], limits, () => {
    sides.a.materializeFonts();
    sides.b.materializeFonts();
    return compareSides(sides, include, maxDifferences);
  });
};

const compareSides = (sides: Sides, include: ReadonlySet<DifferenceArea>, maxDifferences: number): DocumentComparison => {
  const comparison = new Comparison(sides, include, maxDifferences);
  const pagesA = sides.a.pages;
  const pagesB = sides.b.pages;
  if (include.has('pages') && pagesA.length !== pagesB.length) {
    comparison.differences.push({ kind: 'page-count', a: pagesA.length, b: pagesB.length });
  }
  for (let page = 0; page < Math.min(pagesA.length, pagesB.length); page++) {
    const entryA = pagesA[page];
    const entryB = pagesB[page];
    if (entryA !== undefined && entryB !== undefined) {
      comparison.page(page, [entryA, entryB]);
    }
  }
  comparison.document();
  const { items } = comparison.differences;
  return { equal: items.length === 0, differences: items };
};
