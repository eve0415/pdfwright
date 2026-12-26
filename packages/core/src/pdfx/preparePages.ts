import type { SpaceComponents } from '../content/inlineImageData.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { EffectiveBoxes } from '../document/loadedPage.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { isSoftMaskedImage, isTransparentState } from '../content/compositing.ts';
import { readContentByteSpans } from '../content/contentOperations.ts';
import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { pageContent } from '../content/pageContent.ts';
import { SpaceReadings } from '../content/spaceReadings.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { effectiveResources } from '../document/loadedPage.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { pt } from '../length/length.ts';
import { DEFAULT_FRACTION_SCALE } from '../number/formatNumber.ts';
import { dictionaryOf, latin1, nameOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries as Entries, pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

/** Adds the default TrimBox when a page has neither TrimBox nor ArtBox by default; `refuse` instead raises ValidationError without a reason under ISO 32000-1:2008, 14.11.2 and Table 30. */
export interface PdfX4PageOptions {
  /** `trim-from-crop` (the default) writes a TrimBox equal to the CropBox, which defaults to the MediaBox, reduced to the MediaBox and to an explicit BleedBox, on a page that sets neither TrimBox nor ArtBox; `refuse` throws ValidationError for such a page. */
  readonly pageBoxes?: 'trim-from-crop' | 'refuse';
}

/** Zero-based page indexes where TrimBoxes were added or ArtBoxes removed under ISO 32000-1:2008, 14.11.2, or isolated DeviceCMYK transparency groups added under 11.6.6. */
export interface PdfX4PageChange {
  /** Zero-based page indices. */
  readonly addedTrimBoxes: ReadonlyArray<number>;
  /** Zero-based indices of the pages that set both boxes, whose TrimBox is kept. */
  readonly removedArtBoxes: ReadonlyArray<number>;
  /** Zero-based page indices. */
  readonly addedPageGroups: ReadonlyArray<number>;
}

const key = (name: string): Uint8Array => pdfName(name).bytes;
const entriesOf = (internals: DocumentInternals, value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined =>
  dictionaryOf(internals.objects.deref(value));

// Each token is a tag that only one kind uses, then the length of its text and the text, so two different objects never spell the same text.
const token = (parts: Array<string>, tag: string, text: string): void => {
  parts.push(`${tag}${String(text.length)}:${text}`);
};

// Spells a direct object out with its references unresolved, so that two dictionaries with the same entries, such as one the object cache parsed again, give the same text.
const directText = (value: PdfDirectObject, parts: Array<string>): void => {
  switch (value.kind) {
    case 'null':
      parts.push('z');
      return;
    case 'boolean':
      parts.push(value.value ? 't' : 'f');
      return;
    case 'integer':
      token(parts, 'i', String(value.value));
      return;
    case 'real':
      token(parts, 'r', typeof value.value === 'number' ? String(value.value) : `${String(value.value.numerator)}/${String(value.value.denominator)}`);
      return;
    case 'reference':
      token(parts, 'R', `${String(value.objectNumber)} ${String(value.generation)}`);
      return;
    case 'name':
      token(parts, 'n', latin1(value.bytes));
      return;
    case 'string':
      token(parts, 's', latin1(value.bytes));
      return;
    case 'invalid':
      token(parts, 'x', latin1(value.bytes));
      return;
    case 'array':
      parts.push('[');
      for (const item of value.items) {
        directText(item, parts);
      }
      parts.push(']');
      return;
    case 'dictionary':
      parts.push('<');
      for (const [name, item] of value.entries.entries()) {
        token(parts, 'k', latin1(name));
        directText(item, parts);
      }
      parts.push('>');
  }
};

/** A resource name that content selects, with the operator that selects it. */
interface Use {
  readonly operator: 'gs' | 'Do' | 'Tf' | 'scn';
  readonly name: Uint8Array;
}

/** The resource subdictionaries that the operators of a Use look a name up in. */
interface Lookup {
  readonly states: PdfDictionaryEntries | undefined;
  readonly xobjects: PdfDictionaryEntries | undefined;
  readonly patterns: PdfDictionaryEntries | undefined;
  /** Resolves the Font subdictionary at the first Tf, so that content that selects no font with Tf does not read it. */
  readonly fonts: () => PdfDictionaryEntries | undefined;
}

function* usesOf(bytes: StreamBytes | ReadonlyArray<StreamBytes>, maxNesting: number, components: SpaceComponents): Generator<Use> {
  for (const operation of readContentByteSpans(bytes, maxNesting, undefined, components)) {
    if (operation.operator === 'scn' || operation.operator === 'SCN') {
      const patternName = operation.operands.at(-1);
      if (patternName?.kind === 'name') {
        yield { operator: 'scn', name: patternName.bytes };
      }
    }
    const [operand] = operation.operands;
    if (operand?.kind === 'name' && (operation.operator === 'gs' || operation.operator === 'Do' || operation.operator === 'Tf')) {
      yield { operator: operation.operator, name: operand.bytes };
    }
  }
}

/** Content being read: a form's, pattern's or glyph procedure's, which counts towards maxNesting, or the page's own, which does not. */
interface ContentFrame {
  readonly kind: 'content';
  readonly uses: Iterator<Use>;
  readonly lookup: Lookup;
  // Keeps each distinct name the content selects, in the order it first selects it.
  readonly record: Map<string, Use> | undefined;
  readonly nests: boolean;
  readonly done: (() => void) | undefined;
}

/** The names that a glyph procedure or a CharProcs dictionary selected when it was read before, looked up again with another font's Resources. */
interface ReplayFrame {
  readonly kind: 'replay';
  readonly uses: Iterator<Use>;
  readonly lookup: Lookup;
  readonly nests: true;
  readonly done: (() => void) | undefined;
}

/** The walk of a CharProcs dictionary, which collects the names its glyph procedures select. */
interface CharProcsFrame {
  readonly kind: 'charProcs';
  readonly procedures: Iterator<[Uint8Array, PdfDirectObject]>;
  readonly resources: PdfDictionaryEntries;
  readonly key: string;
  readonly uses: Map<string, Use>;
  complete: boolean;
  readonly nests: false;
  readonly done: undefined;
}

/** The entries of an annotation appearance subdictionary. */
interface AppearanceFrame {
  readonly kind: 'appearance';
  readonly children: Iterator<[Uint8Array, PdfDirectObject]>;
  readonly nests: true;
  readonly done: undefined;
}

type Frame = ContentFrame | ReplayFrame | CharProcsFrame | AppearanceFrame;

const merge = (frame: CharProcsFrame, uses: ReadonlyMap<string, Use>): void => {
  for (const [text, use] of uses) {
    if (!frame.uses.has(text)) {
      frame.uses.set(text, use);
    }
  }
};

// Each form, pattern, glyph procedure or appearance subdictionary is read inside the one that uses it, in a frame on an explicit stack rather than in a nested call, so that a chain of distinct objects is bounded by maxNesting rather than by the call stack. Transparency found in any frame ends the whole scan.
class TransparencyScan {
  private readonly internals: DocumentInternals;
  private readonly page: PdfDictionaryEntries;
  private readonly stack: Array<Frame> = [];
  // References are remembered with their generation, so that one to another generation of an object read before is still read, and refused or read as null, as the loader does (ISO 32000-1:2008, 7.3.10).
  private readonly seen = new Set<string>();
  // Streams that Do skipped, kept apart from the ones read, so that Do passes over each as it passes over one already read, while scn painting one as a pattern or an annotation naming one as its appearance still reads it.
  private readonly skipped = new Set<string>();
  private readonly procedures = new Set<string>();
  // Fonts are remembered apart from forms, patterns and appearances, so that an object a font selection names is still read when Do, scn or an annotation draws it.
  private readonly fontObjects = new Set<string>();
  private readonly fonts = new Set<PdfDictionaryEntries>();
  private readonly directResources = new Map<string, number>();
  // A glyph procedure is tokenised once per scan, and a CharProcs dictionary is walked once; the names they select are kept, and a font with other Resources looks only those names up.
  // What follows an inline image that names a colour space depends on the size the Resources give the space (ISO 32000-1:2008, 8.9.7), so a glyph with one is tokenised once for each size, and a CharProcs dictionary that holds it is walked for each font.
  private readonly glyphUses = new Map<string, SpaceReadings<ReadonlyMap<string, Use>>>();
  private readonly charProcsUses = new Map<string, ReadonlyArray<Use>>();
  private readonly reading = new Set<string>();
  private readonly deref = (value: PdfDirectObject | undefined): PdfObject | undefined => this.internals.objects.deref(value);
  // The appearance subdictionaries read, by their entries, which several annotations can name through one AP dictionary.
  private readonly subdictionaries = new Set<PdfDictionaryEntries>();
  private pageUsed = false;
  private steps = 0;
  private depth = 0;

  constructor(internals: DocumentInternals, page: PdfDictionaryEntries) {
    this.internals = internals;
    this.page = page;
  }

  /** Whether anything read so far took its resources from the page, so that another page could give it other ones. */
  get usedPageResources(): boolean {
    return this.pageUsed;
  }

  private pageResources(): PdfDictionaryEntries {
    this.pageUsed = true;
    return this.page;
  }

  private enter(): void {
    if (this.depth >= this.internals.maxNesting) {
      throw new ResourceLimitError(
        'max-nesting',
        `content streams and appearance subdictionaries nest deeper than maxNesting (${String(this.internals.maxNesting)})`,
      );
    }
    this.depth++;
  }

  // Fonts that share glyph procedures multiply the work of reading them with each font's Resources, so that work is counted against maxDecodedBytes.
  private step(count: number): void {
    this.steps += count;
    if (this.steps > this.internals.maxDecodedBytes) {
      throw new ResourceLimitError(
        'type3-glyph-read-steps',
        `reading Type 3 glyph procedures with the Resources of each font takes more than maxDecodedBytes (${String(this.internals.maxDecodedBytes)}) steps`,
      );
    }
  }

  private components(resources: PdfDictionaryEntries): SpaceComponents {
    return inlineSpaceComponents(
      value => this.internals.objects.deref(value),
      () => resources,
    );
  }

  private content(
    bytes: StreamBytes | ReadonlyArray<StreamBytes>,
    resources: PdfDictionaryEntries,
    nests: boolean,
    record?: Map<string, Use>,
    done?: () => void,
    components = this.components(resources),
  ): void {
    if (nests) {
      this.enter();
    }
    this.stack.push({ kind: 'content', uses: usesOf(bytes, this.internals.maxNesting, components), lookup: this.lookup(resources), record, nests, done });
  }

  // Each name looked up again takes one step, counted before the lookup, so a font that finds transparency at a name is not charged for the names after it.
  private replay(uses: Iterator<Use>, resources: PdfDictionaryEntries, done?: () => void): void {
    this.enter();
    this.stack.push({ kind: 'replay', uses, lookup: this.lookup(resources), nests: true, done });
  }

  /** Reads the frames on the stack until none is left, or until one finds transparency. */
  private run(): boolean {
    for (let frame = this.stack.at(-1); frame !== undefined; frame = this.stack.at(-1)) {
      if (this.advance(frame)) {
        return true;
      }
    }
    return false;
  }

  private end(frame: Frame): void {
    this.stack.pop();
    if (frame.nests) {
      this.depth--;
    }
    frame.done?.();
  }

  /** Takes the next name, CharProcs entry or appearance entry of the frame, or ends the frame when none is left; true when that finds transparency. */
  private advance(frame: Frame): boolean {
    switch (frame.kind) {
      case 'content': {
        const next = frame.uses.next();
        if (next.done === true) {
          this.end(frame);
          return false;
        }
        const use = next.value;
        if (frame.record !== undefined) {
          const text = `${use.operator} ${latin1(use.name)}`;
          if (!frame.record.has(text)) {
            frame.record.set(text, use);
          }
        }
        return this.use(use, frame.lookup);
      }
      case 'replay': {
        const next = frame.uses.next();
        if (next.done === true) {
          this.end(frame);
          return false;
        }
        this.step(1);
        return this.use(next.value, frame.lookup);
      }
      case 'charProcs': {
        const next = frame.procedures.next();
        if (next.done === true) {
          this.end(frame);
          if (frame.complete) {
            this.charProcsUses.set(frame.key, [...frame.uses.values()]);
          }
          return false;
        }
        this.step(1);
        const [, procedure] = next.value;
        if (procedure.kind === 'reference') {
          this.glyph(procedure, frame);
        }
        return false;
      }
      case 'appearance': {
        const next = frame.children.next();
        if (next.done === true) {
          this.end(frame);
          return false;
        }
        return this.appearance(next.value[1]);
      }
    }
  }

  // ISO 32000-1:2008, 12.5.5: "Each appearance stream is a form XObject", so an annotation appearance is read as a form whatever its Subtype says, apart from one marked as an image; the effect of Do "depends on the value of the XObject's Subtype entry" (8.8.1, Table 87), so Do draws a stream as a form only when its Subtype is Form.
  private xobject(value: PdfDirectObject | undefined, appearance = false): boolean {
    if (value?.kind !== 'reference') {
      return false;
    }
    const text = referenceKey(value);
    if (this.seen.has(text) || (!appearance && this.skipped.has(text))) {
      return false;
    }
    const object = this.internals.objects.deref(value);
    if (object?.kind !== 'stream') {
      this.seen.add(text);
      return false;
    }
    const subtypeValue = this.internals.objects.deref(object.dictionary.get(key('Subtype')));
    const subtype = nameOf(subtypeValue);
    if (subtype === 'Image') {
      this.seen.add(text);
      // A Mask entry (ISO 32000-1:2008, 8.9.6) leaves an image opaque where it is painted, but gives the page a group too.
      return isSoftMaskedImage(object.dictionary, this.deref) || object.dictionary.has(key('Mask'));
    }
    if (subtype !== 'Form' && !appearance) {
      this.skipped.add(text);
      return false;
    }
    this.seen.add(text);
    const group = entriesOf(this.internals, object.dictionary.get(key('Group')));
    const groupSubtype = this.internals.objects.deref(group?.get(key('S')));
    if (nameOf(groupSubtype) === 'Transparency') {
      return true;
    }
    // ISO 32000-1:2008, 7.8.3: a form written without Resources takes its resources from "the resource dictionary of the page on which they are used".
    const resources = entriesOf(this.internals, object.dictionary.get(key('Resources'))) ?? this.pageResources();
    const bytes = decodedBytes(this.internals, object);
    if (typeof bytes === 'string') {
      throw new ValidationError(`form content cannot be read: ${bytes}`, 'unreadable-resource');
    }
    this.content(bytes, resources, true);
    return false;
  }

  private pattern(value: PdfDirectObject | undefined): boolean {
    if (value?.kind === 'reference') {
      const text = referenceKey(value);
      if (this.seen.has(text)) {
        return false;
      }
      this.seen.add(text);
    }
    const pattern = this.internals.objects.deref(value);
    if (pattern?.kind !== 'dictionary' && pattern?.kind !== 'stream') {
      return false;
    }
    const entries = pattern.kind === 'stream' ? pattern.dictionary : pattern.entries;
    const state = entriesOf(this.internals, entries.get(key('ExtGState')));
    if (state !== undefined && isTransparentState(state, this.deref)) {
      return true;
    }
    if (pattern.kind !== 'stream') {
      return false;
    }
    // A tiling pattern written without Resources is read with the page's, as a form is, so that what it finds does not depend on which content stream paints it first.
    const resources = entriesOf(this.internals, entries.get(key('Resources'))) ?? this.pageResources();
    const bytes = decodedBytes(this.internals, pattern);
    if (typeof bytes === 'string') {
      throw new ValidationError(`pattern content cannot be read: ${bytes}`, 'unreadable-resource');
    }
    this.content(bytes, resources, true);
    return false;
  }

  private directScope(value: PdfDirectObject): number {
    const parts: Array<string> = [];
    directText(value, parts);
    const text = parts.join('');
    const known = this.directResources.get(text);
    if (known !== undefined) {
      return known;
    }
    const scope = this.directResources.size;
    this.directResources.set(text, scope);
    return scope;
  }

  private font(value: PdfDirectObject | undefined): boolean {
    if (value?.kind === 'reference' && this.fontObjects.has(referenceKey(value))) {
      return false;
    }
    const font = entriesOf(this.internals, value);
    // A direct font has no object number, so each font read is remembered by its dictionary and a later selection of it returns at once. A dictionary parsed again after the object cache drops it is a new one, so the procedure keys below, not this set, are what end a glyph that selects its own font.
    if (font === undefined || this.fonts.has(font)) {
      return false;
    }
    // A reference is remembered only once it names a font, so that a reference to another generation, read as null, does not hide the font itself.
    if (value?.kind === 'reference') {
      this.fontObjects.add(referenceKey(value));
    }
    this.fonts.add(font);
    if (nameOf(this.internals.objects.deref(font.get(key('Subtype')))) !== 'Type3') {
      return false;
    }
    // ISO 32000-1:2008, 9.6.5: each CharProcs entry is a glyph procedure, a content stream; Table 112, Resources: "If any glyph descriptions refer to named resources but this dictionary is absent, the names shall be looked up in the resource dictionary of the page on which the font is used."
    const ownValue = font.get(key('Resources'));
    const own = entriesOf(this.internals, ownValue);
    const resources = own ?? this.pageResources();
    // A glyph procedure that fonts with different Resources share is read once with each; a direct Resources or CharProcs dictionary is known by its entries, so that one parsed again, as when a glyph selects its own font, is not read again.
    // A reference that names no dictionary, such as one to another generation read as null, leaves the page's Resources in use, so it is keyed as the page.
    let scope = 'page';
    if (own !== undefined && ownValue?.kind === 'reference') {
      scope = `resources ${String(ownValue.objectNumber)}`;
    } else if (ownValue?.kind === 'dictionary') {
      scope = `direct ${String(this.directScope(ownValue))}`;
    }
    const charProcsValue = font.get(key('CharProcs'));
    const procedures = entriesOf(this.internals, charProcsValue);
    let charProcs: string | undefined;
    if (charProcsValue?.kind === 'reference') {
      charProcs = `object ${String(charProcsValue.objectNumber)}`;
    } else if (charProcsValue?.kind === 'dictionary') {
      charProcs = `direct ${String(this.directScope(charProcsValue))}`;
    }
    if (procedures === undefined || charProcs === undefined) {
      return false;
    }
    const read = `${charProcs} ${scope}`;
    if (this.procedures.has(read)) {
      return false;
    }
    this.procedures.add(read);
    const known = this.charProcsUses.get(charProcs);
    if (known === undefined) {
      this.stack.push({
        kind: 'charProcs',
        procedures: procedures.entries(),
        resources,
        key: charProcs,
        uses: new Map(),
        complete: true,
        nests: false,
        done: undefined,
      });
    } else {
      this.step(1);
      this.replay(known.values(), resources);
    }
    return false;
  }

  /** Reads one glyph procedure of a CharProcs walk with the walk's Resources, adding the names it selects to the walk's once they are all known. */
  private glyph(procedure: PdfReference, walk: CharProcsFrame): void {
    const glyphKey = referenceKey(procedure);
    const earlier = this.glyphUses.get(glyphKey);
    const components = this.components(walk.resources);
    const known = earlier?.kept(components)?.value;
    walk.complete &&= earlier?.dependent !== true;
    if (known !== undefined) {
      this.replay(known.values(), walk.resources, () => {
        merge(walk, known);
      });
      return;
    }
    const stream = this.internals.objects.deref(procedure);
    if (stream?.kind !== 'stream') {
      return;
    }
    const bytes = decodedBytes(this.internals, stream);
    if (typeof bytes === 'string') {
      throw new ValidationError(`glyph procedure cannot be read: ${bytes}`, 'unreadable-resource');
    }
    // A glyph that selects another font sharing it is reached again before its first read ends, while the names it selects are not all known.
    if (this.reading.has(glyphKey)) {
      this.step(bytes.byteLength);
      this.content(bytes, walk.resources, true, undefined, () => {
        walk.complete = false;
      });
      return;
    }
    if (earlier !== undefined) {
      this.step(bytes.byteLength);
    }
    this.reading.add(glyphKey);
    const uses = new Map<string, Use>();
    const readings = earlier ?? new SpaceReadings<ReadonlyMap<string, Use>>();
    const reading = readings.begin(components);
    const done = (): void => {
      this.reading.delete(glyphKey);
      reading.keep(uses);
      this.glyphUses.set(glyphKey, readings);
      walk.complete &&= !readings.dependent;
      merge(walk, uses);
    };
    this.content(bytes, walk.resources, true, uses, done, reading.components);
  }

  private appearance(value: PdfDirectObject | undefined): boolean {
    if (value?.kind === 'reference') {
      const text = referenceKey(value);
      if (this.seen.has(text)) {
        return false;
      }
      const resolved = this.internals.objects.deref(value);
      if (resolved?.kind === 'stream') {
        return this.xobject(value, true);
      }
      this.seen.add(text);
    }
    const object = this.internals.objects.deref(value);
    if (object?.kind !== 'dictionary' || this.subdictionaries.has(object.entries)) {
      return false;
    }
    this.subdictionaries.add(object.entries);
    chargeItems(object.entries.size);
    this.enter();
    this.stack.push({ kind: 'appearance', children: object.entries.entries(), nests: true, done: undefined });
    return false;
  }

  annotations(value: PdfDirectObject | undefined): boolean {
    const annots = this.internals.objects.deref(value);
    if (annots?.kind !== 'array') {
      return false;
    }
    chargeItems(annots.items.length);
    for (const item of annots.items) {
      const annotation = entriesOf(this.internals, item);
      const appearances = entriesOf(this.internals, annotation?.get(key('AP')));
      if (appearances !== undefined && (this.appearance(appearances.get(key('N'))) || this.run())) {
        return true;
      }
    }
    return false;
  }

  private lookup(resources: PdfDictionaryEntries): Lookup {
    let fonts: { readonly entries: PdfDictionaryEntries | undefined } | undefined;
    return {
      states: entriesOf(this.internals, resources.get(key('ExtGState'))),
      xobjects: entriesOf(this.internals, resources.get(key('XObject'))),
      patterns: entriesOf(this.internals, resources.get(key('Pattern'))),
      fonts: () => {
        fonts ??= { entries: entriesOf(this.internals, resources.get(key('Font'))) };
        return fonts.entries;
      },
    };
  }

  private use({ operator, name }: Use, lookup: Lookup): boolean {
    switch (operator) {
      case 'scn':
        return this.pattern(lookup.patterns?.get(name));
      case 'gs': {
        const state = entriesOf(this.internals, lookup.states?.get(name));
        if (state !== undefined && isTransparentState(state, this.deref)) {
          return true;
        }
        // ISO 32000-1:2008, 8.4.5, Table 58: a Font entry is an array of a font and a size, and gs selects that font as Tf does.
        const selected = this.internals.objects.deref(state?.get(key('Font')));
        return selected?.kind === 'array' && this.font(selected.items[0]);
      }
      case 'Do':
        return this.xobject(lookup.xobjects?.get(name));
      case 'Tf':
        return this.font(lookup.fonts()?.get(name));
    }
  }

  /** Reads the page's content streams and everything they use. */
  operations(bytes: ReadonlyArray<StreamBytes>, resources: PdfDictionaryEntries): boolean {
    this.content(bytes, resources, false);
    return this.run();
  }
}

interface PageScan {
  readonly internals: DocumentInternals;
  /** The indirect Annots arrays, by reference, that are opaque on every page, since nothing they show took its resources from the page. */
  readonly opaqueAnnots: Set<string>;
}

/** Whether a page without a Group entry uses transparency, in its content or its annotations' appearances. */
const pageUsesTransparency = ({ internals, opaqueAnnots }: PageScan, entries: PdfDictionaryEntries, pageIndex: number): boolean => {
  const entry = internals.pages[pageIndex];
  if (entry === undefined) {
    throw new ValidationError('page entry is missing', 'unreadable-resource');
  }
  const content = pageContent(internals, entry);
  if (content.problems.length > 0) {
    throw new ValidationError('page content cannot be read', 'unreadable-resource');
  }
  // Borrowed rather than copied, as any number of pages can inherit one resource dictionary (ISO 32000-1:2008, 7.7.3.4).
  const resources = effectiveResources(internals.objects, entry) ?? new Entries();
  const scan = new TransparencyScan(internals, resources);
  if (scan.operations(content.streams, resources)) {
    return true;
  }
  const annots = entries.get(key('Annots'));
  const shared = annots?.kind === 'reference' ? referenceKey(annots) : undefined;
  if (shared !== undefined && opaqueAnnots.has(shared)) {
    return false;
  }
  if (scan.annotations(annots)) {
    return true;
  }
  if (shared !== undefined && !scan.usedPageResources) {
    opaqueAnnots.add(shared);
  }
  return false;
};

// The writer keeps DEFAULT_FRACTION_DIGITS decimals, so an edge copied from a box written with more digits is rounded towards the inside of that box.
const roundUp = (value: number): number => {
  const scaled = Math.round(value * DEFAULT_FRACTION_SCALE);
  return (scaled / DEFAULT_FRACTION_SCALE < value ? scaled + 1 : scaled) / DEFAULT_FRACTION_SCALE;
};
const roundDown = (value: number): number => {
  const scaled = Math.round(value * DEFAULT_FRACTION_SCALE);
  return (scaled / DEFAULT_FRACTION_SCALE > value ? scaled - 1 : scaled) / DEFAULT_FRACTION_SCALE;
};

const defaultTrim = (boxes: EffectiveBoxes, index: number): readonly [number, number, number, number] => {
  // ISO 32000-1:2008, Table 30: TrimBox "Default value: the value of CropBox", and CropBox "Default value: the value of MediaBox".
  // 14.11.2.1: a crop, bleed, trim or art box that extends beyond the media box is effectively reduced to its intersection with the media box.
  const limits = [boxes.MediaBox.rect, boxes.CropBox.rect];
  // Table 30, BleedBox: the region to which page contents are clipped in production output, so a trimmed page lies inside it.
  if (boxes.BleedBox.explicit) {
    limits.push(boxes.BleedBox.rect);
  }
  const left = roundUp(Math.max(...limits.map(box => box[0])));
  const bottom = roundUp(Math.max(...limits.map(box => box[1])));
  const right = roundDown(Math.min(...limits.map(box => box[2])));
  const top = roundDown(Math.min(...limits.map(box => box[3])));
  if (left >= right || bottom >= top) {
    throw new ValidationError(`page ${String(index)} has no area shared by its MediaBox, CropBox and BleedBox to use as a TrimBox`);
  }
  return [left, bottom, right, top];
};

/** Adds a TrimBox equal to the CropBox, reduced to the MediaBox and to an explicit BleedBox, to each page that sets neither TrimBox nor ArtBox (ISO 32000-1:2008, Table 30), removes the ArtBox of each page that sets both, since PDF/X gives a page one of the two (CGATS Application Notes (2006), 2.10), and adds an isolated DeviceCMYK transparency group (11.4.7; 11.6.6, Table 147) to each page without a Group entry whose content uses transparency. An annotation's normal appearance stream is read as a form XObject whatever its Subtype, unless that marks it as an image (12.5.5), and one whose content cannot be decoded throws ValidationError `unreadable-resource`, as a form does. A Type 3 font that the content selects, with Tf or a graphics state Font entry, uses transparency when any of its glyph procedures does, whichever glyphs are shown, and one that cannot be decoded throws ValidationError `unreadable-resource`. A selected font, or its CharProcs, glyph procedure or Resources, that the loader refuses to read, such as a reference to another generation without `generationMismatch: 'null'`, throws the loader's error, as a form, pattern or graphics state does. Forms, patterns, glyph procedures and annotation appearance subdictionaries nested more than the document's maxNesting levels deep throw ResourceLimitError. A glyph procedure is read with the Resources of each font that shows it, and ResourceLimitError is also thrown when that takes a page more than maxDecodedBytes steps: one for each entry of a CharProcs dictionary each time it is walked, which is once unless a glyph selects another font that shares it before the walk ends or holds an inline image that names a colour space, and one for each name that the glyph procedure of an entry selects and that is looked up again when that glyph was read before; one for each later font that reads a walked CharProcs dictionary with other Resources, and one for each resource name that font looks up again, up to the first that uses transparency; and one for each byte of a glyph procedure read again before its first read ends, or with Resources that give a colour space its inline images name another number of components. */
export const preparePdfX4Pages = (document: LoadedDocument, options: PdfX4PageOptions = {}): PdfX4PageChange =>
  withDocumentOperation(document, () => {
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new ValidationError('document internals are unavailable', 'unreadable-resource');
    }
    // A page read after the first edit can run out of the operation's budget, so every edit is undone on failure.
    const previous = internals.objects.fork();
    try {
      return preparePages(document, internals, options);
    } catch (error: unknown) {
      internals.objects.adopt(previous);
      throw error;
    }
  });

const preparePages = (document: LoadedDocument, internals: DocumentInternals, options: PdfX4PageOptions): PdfX4PageChange => {
  const trim = new Map<number, readonly [number, number, number, number]>();
  const art: Array<number> = [];
  const groups: Array<number> = [];
  // Every page is read before the first edit, so what one page finds of a shared Annots array holds for the next.
  const scan: PageScan = { internals, opaqueAnnots: new Set() };
  for (let index = 0; index < document.pageCount; index++) {
    const page = document.page(index);
    const boxes = page.boxes();
    if (!boxes.TrimBox.explicit && !boxes.ArtBox.explicit) {
      if (options.pageBoxes === 'refuse') {
        throw new ValidationError(`page ${String(index)} has no TrimBox or ArtBox`);
      }
      trim.set(index, defaultTrim(boxes, index));
    } else if (boxes.TrimBox.explicit && boxes.ArtBox.explicit) {
      art.push(index);
    }
    const owner = document.get(page.reference);
    if (owner.kind !== 'dictionary') {
      throw new ValidationError('page is not a dictionary', 'unreadable-resource');
    }
    if (!owner.entries.has(key('Group')) && pageUsesTransparency(scan, owner.entries, index)) {
      groups.push(index);
    }
  }
  for (const [index, [left, bottom, right, top]] of trim) {
    document.page(index).setBox('TrimBox', [pt(left), pt(bottom), pt(right), pt(top)]);
  }
  for (const index of art) {
    document.page(index).setBox('ArtBox', undefined);
  }
  for (const index of groups) {
    const page = document.page(index);
    const owner = document.get(page.reference);
    if (owner.kind !== 'dictionary') {
      throw new ValidationError('page is not a dictionary', 'unreadable-resource');
    }
    const group = new Entries([
      [key('S'), pdfName('Transparency')],
      [key('CS'), pdfName('DeviceCMYK')],
      [key('I'), { kind: 'boolean', value: true }],
    ]);
    owner.entries.set(key('Group'), pdfDictionary(group));
    document.set(page.reference, owner);
  }
  if (trim.size > 0 || art.length > 0 || groups.length > 0) {
    internals.objects.requireFullRewrite('pdfx-preparation');
  }
  return { addedTrimBoxes: [...trim.keys()], removedArtBoxes: art, addedPageGroups: groups };
};
