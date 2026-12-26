import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { PageResources } from './pageResources.ts';
import type { Place, PlacedResources } from './resourcePlace.ts';

import { readContentByteSpans } from '../content/contentOperations.ts';
import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { pageContent } from '../content/pageContent.ts';
import { SpaceReadings } from '../content/spaceReadings.ts';
import { effectiveResources } from '../document/loadedPage.ts';
import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { dictionaryOf, latin1, nameEquals, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { shadingPatternState } from '../resourceGraph/shadingPatternState.ts';

import { integerIn } from './indirectNumbers.ts';
import { pageResources } from './pageResources.ts';
import { placeKey, placeOf } from './resourcePlace.ts';

/** The content of a page, form XObject, coloured or uncoloured tiling pattern, d0 Type 3 glyph or annotation appearance. */
export interface CarrierContent {
  readonly kind: 'page' | 'form' | 'carrier';
  /** The page or stream, and its dictionary. */
  readonly owner: PdfReference;
  readonly dictionary: PdfDictionaryEntries;
  /** The resources its names resolve in: its own, its font's for a glyph, or, without them, those of the first dictionary that names it. */
  readonly resources: PlacedResources;
  /** Whether `resources` are those of what names it, so that other pages can give its names other values. */
  readonly inherits: boolean;
  readonly content: StreamBytes | ReadonlyArray<StreamBytes>;
}

/** A name that content selects with gs or Do. */
interface NameUse {
  readonly operator: 'gs' | 'Do';
  readonly name: Uint8Array;
}

/**
 * The names that content selects with gs and Do, each once, in the order it first selects them.
 * Content without resources of its own is visited once, with those of what first names it, while the size that the resources of the page painting it give a colour space decides where the data of an inline image naming the space ends (ISO 32000-1:2008, 7.8.3 and 8.9.7). Such content is read with those of every page as well, and what any of the readings selects counts; one that cannot be read counts only where none can, since a page that names the content need not paint it.
 */
export const selectedNames = (internals: DocumentInternals, { content, resources, inherits }: CarrierContent): Iterable<NameUse> => {
  const { objects, maxNesting, pages } = internals;
  const readings = new SpaceReadings<ReadonlyMap<string, NameUse> | ParseError>();
  const readWith = (scope: () => PdfDictionaryEntries | undefined): ReadonlyMap<string, NameUse> | ParseError =>
    readings.read(
      inlineSpaceComponents(value => objects.deref(value), scope),
      components => {
        const names = new Map<string, NameUse>();
        try {
          for (const { operator, operands } of readContentByteSpans(content, maxNesting, undefined, components)) {
            const [operand] = operands;
            if ((operator === 'gs' || operator === 'Do') && operand?.kind === 'name') {
              const key = `${operator} ${latin1(operand.bytes)}`;
              if (!names.has(key)) {
                names.set(key, { operator, name: operand.bytes });
              }
            }
          }
        } catch (error: unknown) {
          if (!(error instanceof ParseError)) {
            throw error;
          }
          return error;
        }
        return names;
      },
    );
  const first = readWith(() => resources.entries);
  const all = [first];
  if (inherits && readings.dependent) {
    chargeItems(pages.length);
    for (const page of pages) {
      all.push(readWith(() => effectiveResources(objects, page)));
    }
  }
  const read = all.flatMap(each => (each instanceof ParseError ? [] : [...each]));
  if (first instanceof ParseError && all.every(each => each instanceof ParseError)) {
    throw first;
  }
  return new Map(read).values();
};

export interface CarrierVisitor {
  /** Called once for each page and stream. */
  readonly content?: (content: CarrierContent) => void;
  /** Called once for each resource dictionary, those of soft-mask groups and of forms that nothing draws included. */
  readonly resources?: (resources: PlacedResources) => void;
  /** Called once for each graphics state parameter dictionary, whether or not content selects it. */
  readonly state?: (state: PlacedResources) => void;
}

type Entry = readonly [Uint8Array, PdfDirectObject];

/** The entries of a category of a resource dictionary, and where the document holds it. */
interface Category {
  readonly place: Place;
  readonly entries: ReadonlyArray<Entry>;
}

const RESOURCES = pdfName('Resources').bytes;
const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const FONT = pdfName('Font').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const GROUP = pdfName('G').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const ANNOTS = pdfName('Annots').bytes;
const AP = pdfName('AP').bytes;
const APPEARANCE_STATES = ['N', 'R', 'D'].map(state => pdfName(state).bytes);

/**
 * Goes through the contents that the pages of a document reach through their resources and the appearances of their annotations, and through the graphics states of the resource dictionaries on the way, those of soft-mask groups included, whose own content is not visited.
 * Each stream, dictionary and array is gone through once for the document however many pages or dictionaries name it, and what is still to go through is kept in lists, so neither nesting nor the number of forms deepens the call stack.
 */
class CarrierWalk {
  private readonly internals: DocumentInternals;
  private readonly visitors: ReadonlyArray<CarrierVisitor>;
  /** What the walk has gone through, by what it was gone through as and its place or reference. */
  private readonly gone = new Set<string>();
  /** The resource dictionaries still to go through. */
  private readonly pending: Array<PlacedResources> = [];

  constructor(internals: DocumentInternals, visitors: ReadonlyArray<CarrierVisitor>) {
    this.internals = internals;
    this.visitors = visitors;
  }

  private first(role: string, key: string): boolean {
    const text = `${role} ${key}`;
    if (this.gone.has(text)) {
      return false;
    }
    this.gone.add(text);
    return true;
  }

  private read(value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.internals.objects.deref(value);
    } catch (error: unknown) {
      if (error instanceof ParseError) {
        throw new ValidationError(`painted resources cannot be read: ${error.message}`, 'unreadable-resource');
      }
      throw error;
    }
  }

  private visit(content: CarrierContent): void {
    for (const visitor of this.visitors) {
      visitor.content?.(content);
    }
  }

  private bytesOf(stream: PdfStream, what: string): StreamBytes {
    const bytes = decodedBytes(this.internals, stream);
    if (typeof bytes === 'string') {
      throw new ValidationError(`${what} content cannot be read: ${bytes}`, 'color-operator');
    }
    return bytes;
  }

  /** The Resources that the dictionary at `place`, with the entries `holder`, has of its own. */
  private own(place: Place, holder: PdfDictionaryEntries): PlacedResources | undefined {
    const value = holder.get(RESOURCES);
    const found = this.read(value);
    return found?.kind === 'dictionary' ? { entries: found.entries, place: placeOf(place, RESOURCES, value) } : undefined;
  }

  /** Category `key` of `resources`, with no entries when the walk went through it already. */
  private category({ entries, place: holder }: PlacedResources, key: Uint8Array): Category {
    const value = entries.get(key);
    const place = placeOf(holder, key, value);
    const found = value === undefined ? undefined : this.read(value);
    if (found?.kind !== 'dictionary' || !this.first(latin1(key), placeKey(place))) {
      return { place, entries: [] };
    }
    chargeItems(found.entries.size);
    return { place, entries: [...found.entries.entries()] };
  }

  page({ entry, entries, place }: PageResources): void {
    const content = pageContent(this.internals, entry);
    if (content.problems.length > 0) {
      throw new ValidationError('page content cannot be read', 'color-operator');
    }
    const page = this.read(entry.reference);
    if (page?.kind !== 'dictionary') {
      throw new ValidationError('page is not a dictionary', 'color-space');
    }
    const resources: PlacedResources = { entries, place };
    this.visit({ kind: 'page', owner: entry.reference, dictionary: page.entries, resources, inherits: false, content: content.streams });
    this.resources(resources);
    this.appearances(page.entries, resources);
    for (let next = this.pending.pop(); next !== undefined; next = this.pending.pop()) {
      this.resources(next);
    }
  }

  private resources(resources: PlacedResources): void {
    if (!this.first('Resources', placeKey(resources.place))) {
      return;
    }
    for (const visitor of this.visitors) {
      visitor.resources?.(resources);
    }
    this.forms(resources);
    const patterns = this.category(resources, PATTERN);
    for (const [name, value] of patterns.entries) {
      const pattern = this.read(value);
      if (value.kind === 'reference' && pattern?.kind === 'stream' && integerIn(this.internals, pattern.dictionary.get(PATTERN_TYPE)) === 1) {
        this.carrier(value, resources);
      }
      // ISO 32000-1:2008, 8.7.4.1, Table 76: a shading pattern may hold a graphics state of its own.
      const state = shadingPatternState(pattern, item => this.read(item));
      if (state !== undefined) {
        this.state(state, placeOf(placeOf(patterns.place, name, value), EXT_G_STATE, state), resources);
      }
    }
    const fonts = this.category(resources, FONT);
    for (const [name, value] of fonts.entries) {
      this.font(value, placeOf(fonts.place, name, value), resources);
    }
    const states = this.category(resources, EXT_G_STATE);
    for (const [name, value] of states.entries) {
      this.state(value, placeOf(states.place, name, value), resources);
    }
  }

  /** Visits the forms that `resources` names and those that their own Resources name, each form before the forms its Resources name. */
  private forms(resources: PlacedResources): void {
    const stack = [{ resources, entries: this.category(resources, XOBJECT).entries, next: 0 }];
    for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
      const entry = top.entries[top.next];
      if (entry === undefined) {
        stack.pop();
        continue;
      }
      top.next++;
      const [, value] = entry;
      const form = value.kind === 'reference' ? this.read(value) : undefined;
      if (
        value.kind !== 'reference' ||
        form?.kind !== 'stream' ||
        !nameEquals(this.read(form.dictionary.get(SUBTYPE)), 'Form') ||
        !this.first('form', referenceKey(value))
      ) {
        continue;
      }
      const own = this.own({ kind: 'object', reference: value }, form.dictionary);
      const content = this.bytesOf(form, 'form');
      this.visit({ kind: 'form', owner: value, dictionary: form.dictionary, resources: own ?? top.resources, inherits: own === undefined, content });
      if (own !== undefined) {
        this.pending.push(own);
        stack.push({ resources: own, entries: this.category(own, XOBJECT).entries, next: 0 });
      }
    }
  }

  /** Visits a tiling pattern, glyph or appearance, and the forms its Resources, or without them `fallback`, name. */
  private carrier(reference: PdfReference, fallback: PlacedResources, decoded?: StreamBytes): void {
    const stream = this.first('carrier', referenceKey(reference)) ? this.read(reference) : undefined;
    if (stream?.kind !== 'stream') {
      return;
    }
    const own = this.own({ kind: 'object', reference }, stream.dictionary);
    const resources = own ?? fallback;
    const content = decoded ?? this.bytesOf(stream, 'carrier');
    this.visit({ kind: 'carrier', owner: reference, dictionary: stream.dictionary, resources, inherits: own === undefined, content });
    this.forms(resources);
    if (own !== undefined) {
      this.pending.push(own);
    }
  }

  // ISO 32000-1:2008, 9.6.5, Table 112: the names in the glyph descriptions of a Type 3 font resolve in the font's Resources, or without them in those in force where the font is used.
  private font(value: PdfDirectObject, place: Place, fallback: PlacedResources): void {
    const font = this.first('font', placeKey(place)) ? this.read(value) : undefined;
    if (font?.kind !== 'dictionary' || !nameEquals(this.read(font.entries.get(SUBTYPE)), 'Type3')) {
      return;
    }
    const own = this.own(place, font.entries);
    if (own !== undefined) {
      this.pending.push(own);
    }
    for (const [, glyph] of this.category({ entries: font.entries, place }, CHAR_PROCS).entries) {
      const stream = glyph.kind === 'reference' && this.first('glyph', referenceKey(glyph)) ? this.read(glyph) : undefined;
      if (glyph.kind !== 'reference' || stream?.kind !== 'stream') {
        continue;
      }
      const bytes = this.bytesOf(stream, 'glyph');
      const [first] = readContentByteSpans(bytes, this.internals.maxNesting);
      if (first?.operator === 'd0') {
        this.carrier(glyph, own ?? fallback, bytes);
      }
    }
  }

  private state(value: PdfDirectObject, place: Place, fallback: PlacedResources): void {
    const state = this.first('state', placeKey(place)) ? dictionaryOf(this.read(value)) : undefined;
    if (state === undefined) {
      return;
    }
    for (const visitor of this.visitors) {
      visitor.state?.({ entries: state, place });
    }
    // ISO 32000-1:2008, 8.4.5, Table 58: Font is an array whose first element is an indirect reference to a font dictionary.
    const font = this.read(state.get(FONT));
    const selected = font?.kind === 'array' ? font.items[0] : undefined;
    if (selected?.kind === 'reference') {
      this.font(selected, { kind: 'object', reference: selected }, fallback);
    }
    const reference = dictionaryOf(this.read(state.get(SOFT_MASK)))?.get(GROUP);
    const group = this.read(reference);
    const own = reference?.kind === 'reference' && group?.kind === 'stream' ? this.own({ kind: 'object', reference }, group.dictionary) : undefined;
    if (own !== undefined) {
      this.pending.push(own);
    }
  }

  /** `value` as the walk reads it, or undefined for an object that it went through as `role` already. */
  private once(role: string, value: PdfDirectObject | undefined): PdfObject | undefined {
    return value?.kind === 'reference' && !this.first(role, referenceKey(value)) ? undefined : this.read(value);
  }

  private appearances(page: PdfDictionaryEntries, resources: PlacedResources): void {
    const annotations = this.once('Annots', page.get(ANNOTS));
    for (const annotation of annotations?.kind === 'array' ? annotations.items : []) {
      const appearances = dictionaryOf(this.once('AP', dictionaryOf(this.read(annotation))?.get(AP)));
      // ISO 32000-1:2008, 12.5.5, Table 168: each appearance entry is a stream or a subdictionary of streams keyed by appearance state.
      for (const state of appearances === undefined ? [] : APPEARANCE_STATES) {
        const value = appearances?.get(state);
        const found = this.once('appearance', value);
        const streams = found?.kind === 'dictionary' ? [...found.entries.entries()].map(([, stream]) => stream) : [value];
        for (const stream of streams) {
          if (stream?.kind === 'reference') {
            this.carrier(stream, resources);
          }
        }
      }
    }
  }
}

/** Calls `visitors` for the contents and graphics states that the pages of the document reach, each once, in the order of the pages, a stream before what its resources name. */
export const walkCarrierContents = (internals: DocumentInternals, visitors: ReadonlyArray<CarrierVisitor>): void => {
  const walk = new CarrierWalk(internals, visitors);
  for (const page of pageResources(internals)) {
    walk.page(page);
  }
};
