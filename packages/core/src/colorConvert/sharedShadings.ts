import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PlacedResources } from './resourcePlace.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SpaceCache } from './sourceSpace.ts';

import { requireInternals } from '../document/documentInternals.ts';
import { dictionaryOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { mustPropagate } from '../operation/operation.ts';

import { walkCarrierContents } from './carrierContents.ts';
import { patternShading } from './categoryItems.ts';
import { asReadText } from './functionText.ts';
import { PlaceEdits } from './resourcePlace.ts';
import { resolveSourceSpace, spaceCache, spaceKey } from './sourceSpace.ts';

const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const DEFAULT_RGB = pdfName('DefaultRGB').bytes;

/** The spaces that take the place of DeviceRGB in the resource dictionaries asked for (ISO 32000-1:2008, 8.6.5.6). */
export class DefaultSpaces {
  private readonly categories = new Map<string, string>();
  /** The distinct texts given so far. */
  readonly texts: Set<string> = new Set();

  /** The text of the DefaultRGB of `resources`, or none, which two dictionaries that write it alike share. That of an indirect ColorSpace category is made once however many dictionaries name it. */
  of(internals: DocumentInternals, resources: PdfDictionaryEntries): string {
    const category = resources.get(COLOR_SPACE);
    const known = category?.kind === 'reference' ? referenceKey(category) : undefined;
    let text = known === undefined ? undefined : this.categories.get(known);
    if (text === undefined) {
      const value = dictionaryOf(internals.objects.deref(category))?.get(DEFAULT_RGB);
      text = value === undefined ? '' : value.kind === 'reference' ? referenceKey(value) : asReadText(value);
      if (known !== undefined) {
        this.categories.set(known, text);
      }
      this.texts.add(text);
    }
    return text;
  }
}

/** Finds the entries that name a shading under another colour space than the dictionary that named it first, and makes the copies they are to name. */
class ShadingSplit {
  private readonly document: LoadedDocument;
  private readonly internals: DocumentInternals;
  private readonly options: RewriteColorOptions;
  private readonly cache: SpaceCache = spaceCache();
  private readonly defaults: DefaultSpaces;
  /** The key of the space that each shading, or pattern that holds one directly, has where it was named first, by reference. */
  private readonly first = new Map<string, string>();
  /** The space of each such object under each DefaultRGB. */
  private readonly keys = new Map<string, string>();
  /** The copy of each such object for each other space, and of the patterns that name one. */
  private readonly copies = new Map<string, PdfReference>();

  constructor(document: LoadedDocument, options: RewriteColorOptions, defaults: DefaultSpaces) {
    this.document = document;
    this.internals = requireInternals(document);
    this.options = options;
    this.defaults = defaults;
  }

  /** Text that the space of `shading` shares with every space that converts alike, or undefined for a space that cannot be read, which the passes over shadings report where they convert it. */
  private spaceOf(shading: PdfDirectObject | undefined, resources: PdfDictionaryEntries): string | undefined {
    const color = dictionaryOf(this.internals.objects.deref(shading))?.get(COLOR_SPACE);
    if (color === undefined) {
      return undefined;
    }
    try {
      const space = resolveSourceSpace(this.document, color, {
        resources,
        sourceRgbProfile: this.options.sourceRgbProfile,
        options: { iccGray: this.options.iccGray ?? 'convert' },
        colorants: true,
        cache: this.cache,
      });
      return spaceKey(space, this.cache);
    } catch (error: unknown) {
      if (mustPropagate(error)) {
        throw error;
      }
      return undefined;
    }
  }

  /** The key of the space that object `reference`, which is or holds `shading`, takes in `resources`, when it is another than where it was named first. */
  private otherSpace(
    reference: PdfReference,
    shading: PdfDirectObject,
    where: { readonly resources: PdfDictionaryEntries; readonly defaults: string },
  ): string | undefined {
    const object = referenceKey(reference);
    const known = `${object}|${where.defaults}`;
    const key = this.keys.get(known) ?? this.spaceOf(shading, where.resources) ?? '';
    this.keys.set(known, key);
    if (key === '') {
      return undefined;
    }
    const first = this.first.get(object) ?? key;
    this.first.set(object, first);
    return key === first ? undefined : key;
  }

  private copy(reference: PdfReference, key: string, build: () => PdfObject | undefined): PdfReference | undefined {
    const id = `${referenceKey(reference)}|${key}`;
    let copied = this.copies.get(id);
    if (copied === undefined) {
      const object = build();
      copied = object === undefined ? undefined : this.document.object(object.kind === 'stream' ? { ...object, data: memoryStreamBytes(object.data) } : object);
      if (copied !== undefined) {
        this.copies.set(id, copied);
      }
    }
    return copied;
  }

  /** What the entry `value` of a Shading category is to name in `where`, or undefined when it names it already. */
  private shading(
    value: PdfDirectObject | undefined,
    where: { readonly resources: PdfDictionaryEntries; readonly defaults: string },
  ): PdfDirectObject | undefined {
    const key = value?.kind === 'reference' ? this.otherSpace(value, value, where) : undefined;
    return value?.kind !== 'reference' || key === undefined ? undefined : this.copy(value, key, () => this.internals.objects.deref(value));
  }

  /** What the entry `value` of a Pattern category is to name in `where`, or undefined when it names it already. */
  private pattern(value: PdfDirectObject, where: { readonly resources: PdfDictionaryEntries; readonly defaults: string }): PdfDirectObject | undefined {
    const { objects } = this.internals;
    const held = patternShading(objects, value);
    if (held === undefined || (held.kind !== 'reference' && value.kind !== 'reference')) {
      return undefined;
    }
    const named = this.shading(held, where);
    const key =
      held.kind === 'reference'
        ? named?.kind === 'reference'
          ? referenceKey(named)
          : undefined
        : value.kind === 'reference'
          ? this.otherSpace(value, held, where)
          : undefined;
    if (key === undefined) {
      return undefined;
    }
    const build = (): Extract<PdfDirectObject, { kind: 'dictionary' }> => {
      const entries = new PdfDictionaryEntries(dictionaryOf(objects.deref(value))?.entries());
      entries.set(SHADING, named ?? held);
      return pdfDictionary(entries);
    };
    return value.kind === 'reference' ? this.copy(value, key, build) : build();
  }

  /** The categories of `resources` that are to name copies, as copies with those names. */
  categories(resources: PdfDictionaryEntries): ReadonlyArray<readonly [Uint8Array, PdfDictionaryEntries]> {
    const where = { resources, defaults: this.defaults.of(this.internals, resources) };
    return [SHADING, PATTERN].flatMap(category => {
      const entries = dictionaryOf(this.internals.objects.deref(resources.get(category)));
      chargeItems(entries?.size ?? 0);
      const changed = [...(entries?.entries() ?? [])].flatMap(([name, value]) => {
        const named = category === SHADING ? this.shading(value, where) : this.pattern(value, where);
        return named === undefined ? [] : [[name, named] as const];
      });
      if (changed.length === 0) {
        return [];
      }
      const copy = new PdfDictionaryEntries(entries?.entries());
      for (const [name, named] of changed) {
        copy.set(name, named);
      }
      return [[category, copy] as const];
    });
  }
}

/**
 * Gives the resource dictionaries that name one shading, or one pattern that holds one, under different colour spaces an object each for every space, so that the passes over shadings convert each once.
 * ISO 32000-1:2008, 8.6.5.6: DeviceRGB in a shading is the DefaultRGB of the resource dictionary that names it, so one object can stand for as many spaces as there are such dictionaries.
 */
export const splitSharedShadings = (document: LoadedDocument, options: RewriteColorOptions, defaults: DefaultSpaces): void => {
  const internals = requireInternals(document);
  const split = new ShadingSplit(document, options, defaults);
  const edits = new PlaceEdits(document, internals);
  const resources = ({ entries, place }: PlacedResources): void => {
    for (const [category, copy] of split.categories(entries)) {
      edits.edit(place)?.set(category, pdfDictionary(copy));
    }
  };
  walkCarrierContents(internals, [{ resources }]);
  edits.write();
};
