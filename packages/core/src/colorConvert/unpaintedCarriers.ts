import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { Invocation, Mode, PageRoot, Reach, Scope, Start } from './paintGraph.ts';
import type { ScanScopes } from './scanScopes.ts';
import type { Shape } from './type3Glyphs.ts';

import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { dictionaryOf, latin1, nameEquals, referenceKey } from '../object/objectValues.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { APPEARANCE_STATES } from '../resourceGraph/annotationFlags.ts';
import { shadingPatternState } from '../resourceGraph/shadingPatternState.ts';

import { OTHER_FONT } from './paintGraph.ts';
import { DEFAULT_STATE } from './rewriteContent.ts';
import { integerIs } from './scanScopes.ts';

const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;
const FONT = pdfName('Font').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const ANNOTS = pdfName('Annots').bytes;
const AP = pdfName('AP').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const GROUP = pdfName('G').bytes;

/** What the walk for carriers that nothing paints goes through next: a resource dictionary, with the key it is gone through once under, the holder of one, or a font. */
type WalkItem =
  | { readonly kind: 'resources'; readonly key: string | undefined; readonly value: PdfDirectObject }
  | { readonly kind: 'owner' | 'font'; readonly value: PdfDirectObject | undefined };

/** What the walk needs of a scan that has visited everything that content paints. */
interface PaintedScan {
  readonly mode: Mode;
  readonly budget: WorkBudget;
  readonly scopes: ScanScopes;
  /** The streams that content paints, by `referenceKey`. */
  readonly painted: ReadonlySet<string>;
  /** Glyph procedures found not to start with d0, by `referenceKey`. */
  readonly shapes: ReadonlyMap<string, Shape>;
  readonly visit: (root: Invocation) => Reach | undefined;
}

/** The coloured tiling patterns and d0 glyphs that nothing paints, each visited once from its own start. */
export class UnpaintedCarriers {
  private readonly scan: PaintedScan;
  private readonly budget: WorkBudget;
  private readonly scopes: ScanScopes;
  private readonly fallbacks = new Set<string>();
  /** The Type 3 fonts whose glyphs have been given fallback roots: indirect ones by `referenceKey`, direct ones by their dictionary. */
  private readonly walkedFonts = new Set<string>();
  private readonly walkedDirectFonts = new WeakSet<PdfDictionaryEntries>();
  private readonly fallbackScopes = new WeakMap<PdfDictionaryEntries, string>();
  /** What the walk for carriers that nothing paints has gone through, which every page shares. */
  private readonly walkedKeys = new Set<string>();
  /** The next of the numbers that fallback scopes are told apart by. */
  private nextNumber = 0;

  constructor(scan: PaintedScan) {
    this.scan = scan;
    this.budget = scan.budget;
    this.scopes = scan.scopes;
  }

  /** Visits a carrier that nothing painted, from its own start. */
  visitFallback(spec: { kind: 'pattern' | 'glyph'; reference: PdfReference; stream: PdfStream; scope: Scope; ownResources: boolean; page: PageRoot }): void {
    // A carrier that content paints keeps the conversion painting gives it, and one that nothing paints keeps the first, so each is visited from one fallback root.
    const id = referenceKey(spec.reference);
    if (this.scan.painted.has(id) || this.fallbacks.has(id)) {
      return;
    }
    this.fallbacks.add(id);
    // Conversion converts such a pattern and the forms it paints, and such a glyph, in the default state; the shading scan follows everything, from a start whose intent it does not know.
    let follow: Invocation['follow'] = 'all';
    if (this.scan.mode === 'plan') {
      follow = spec.kind === 'pattern' ? 'forms' : 'none';
    }
    const start: Start = { state: DEFAULT_STATE, font: OTHER_FONT, intentKnown: this.scan.mode === 'plan' };
    this.scan.visit({
      ...spec,
      id: referenceKey(spec.reference),
      start,
      owner: start,
      fallback: true,
      follow,
    });
  }

  /** Visits glyph procedure `value` from its own start when no earlier root reached it, looking it up only then. */
  private fallbackGlyph(value: PdfDirectObject, place: { scope: Scope; ownResources: boolean; page: PageRoot }): void {
    if (value.kind !== 'reference') {
      return;
    }
    const id = referenceKey(value);
    if (this.scan.painted.has(id) || this.fallbacks.has(id) || this.scan.shapes.has(id)) {
      return;
    }
    const stream = this.scopes.lookUp(value);
    if (stream?.kind === 'stream') {
      this.visitFallback({ kind: 'glyph', reference: value, stream, ...place });
    }
  }

  private fallbackScope(entries: PdfDictionaryEntries): Scope {
    let id = this.fallbackScopes.get(entries);
    if (id === undefined) {
      id = `visit ${String(this.nextNumber++)}`;
      this.fallbackScopes.set(entries, id);
    }
    return this.scopes.scope(entries, { id, dictionary: id, holder: id, useScope: id, page: false });
  }

  /** The coloured tiling patterns of `resources` and the d0 glyphs of its Type 3 fonts, which `found` lists, as fallback roots: the pattern's or font's own Resources, or `resources` when it has none. */
  private fallbackRoots(
    resources: PdfDictionaryEntries,
    page: PageRoot,
    found: { readonly patterns: ReadonlyArray<PdfDirectObject>; readonly fonts: ReadonlyArray<PdfDirectObject | undefined> },
  ): void {
    const scope = this.fallbackScope(resources);
    for (const value of found.patterns) {
      const pattern = value.kind === 'reference' ? this.walkRead(value) : undefined;
      // ISO 32000-1:2008, Table 75: a coloured tiling pattern (PaintType 1) sets its colours in its content.
      if (
        value.kind !== 'reference' ||
        pattern?.kind !== 'stream' ||
        !integerIs(this.walkRead(pattern.dictionary.get(PATTERN_TYPE)), 1) ||
        !integerIs(this.walkRead(pattern.dictionary.get(PAINT_TYPE)), 1)
      ) {
        continue;
      }
      const own = this.scopes.resourcesScope(pattern.dictionary.get(RESOURCES), referenceKey(value));
      this.visitFallback({
        kind: 'pattern',
        reference: value,
        stream: pattern,
        scope: own ?? scope,
        ownResources: own !== undefined,
        page,
      });
    }
    for (const value of found.fonts) {
      const entries = dictionaryOf(this.walkRead(value));
      if (entries === undefined || !nameEquals(this.walkRead(entries.get(SUBTYPE)), 'Type3')) {
        continue;
      }
      // A glyph that nothing shows paints nothing, so it keeps the conversion it had before shown glyphs were followed: with its font's Resources, or the resource dictionary that names a font without them.
      const own = this.scopes.dictionary(entries.get(RESOURCES));
      this.fallbackFont(entries, value, { scope: own === undefined ? scope : this.fallbackScope(own), ownResources: own !== undefined, page });
    }
  }

  /** `value`, or the object it refers to, as the walk for carriers that nothing paints reads it, refusing an object that cannot be read. */
  private walkRead(value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.scopes.lookUp(value);
    } catch (error) {
      if (error instanceof ParseError) {
        throw new ValidationError('painted resources cannot be read', 'unreadable-resource');
      }
      throw error;
    }
  }

  /** Whether the walk for carriers that nothing paints has not gone through what `key` names, which it then has; a direct value whose holder has no reference has no key and is always gone through. */
  private firstWalk(key: string | undefined): boolean {
    if (key === undefined) {
      return true;
    }
    if (this.walkedKeys.has(key)) {
      return false;
    }
    this.walkedKeys.add(key);
    return true;
  }

  /** The entries of category `key` of `resources`, or none when the walk went through the same indirect category from another resource dictionary, which found what they name then. */
  private walkCategory(resources: PdfDictionaryEntries, key: Uint8Array): ReadonlyArray<PdfDirectObject> {
    const value = resources.get(key);
    if (value?.kind === 'reference' && !this.firstWalk(`${latin1(key)} ${referenceKey(value)}`)) {
      return [];
    }
    return [...(dictionaryOf(this.walkRead(value))?.entries() ?? [])].map(([, item]) => item);
  }

  /**
   * Gives a fallback root to every coloured tiling pattern and d0 glyph that page `page` reaches through its resources and its annotations' appearances, walking as `walkResources` does: through the Font, XObject, Pattern and ExtGState categories of each resource dictionary to the Resources of Type 3 fonts, forms, patterns and soft-mask groups, and to those of the appearance streams of the page's annotations (ISO 32000-1:2008, Table 168), each dictionary given its roots when the walk reaches it.
   * Every page shares the record of what the walk went through, so a resource dictionary, holder, font or category that pages share is gone through once for the scan.
   * Throws ValidationError `unreadable-resource` for an object the walk cannot read.
   */
  fallbackWalk(page: PageRoot): void {
    const items: Array<WalkItem> = [{ kind: 'resources', key: `page ${String(page.scope.dictionary)}`, value: pdfDictionary(page.scope.entries) }];
    const annotations = this.walkRead(dictionaryOf(this.walkRead(page.reference))?.get(ANNOTS));
    for (const annotation of annotations?.kind === 'array' ? annotations.items : []) {
      const appearances = dictionaryOf(this.walkRead(dictionaryOf(this.walkRead(annotation))?.get(AP)));
      for (const state of appearances === undefined ? [] : APPEARANCE_STATES) {
        const value = appearances?.get(state);
        const found = this.walkRead(value);
        if (found?.kind === 'stream') {
          items.push({ kind: 'owner', value });
        }
        for (const [, stream] of found?.kind === 'dictionary' ? found.entries.entries() : []) {
          items.push({ kind: 'owner', value: stream });
        }
      }
    }
    for (let item = items.pop(); item !== undefined; item = items.pop()) {
      const reference = item.value?.kind === 'reference' ? referenceKey(item.value) : undefined;
      if (item.kind === 'resources') {
        const resources = this.firstWalk(item.key) ? dictionaryOf(this.walkRead(item.value)) : undefined;
        if (resources !== undefined) {
          this.walkDictionary(resources, page, items);
        }
        continue;
      }
      if (!this.firstWalk(reference === undefined ? undefined : `${item.kind} ${reference}`)) {
        continue;
      }
      const entries = dictionaryOf(this.walkRead(item.value));
      // ISO 32000-1:2008, Table 112: a Type 3 font without Resources looks its names up in the page's resources, which the walk goes through already.
      if (item.kind === 'font' && !nameEquals(this.walkRead(entries?.get(SUBTYPE)), 'Type3')) {
        continue;
      }
      const resources = entries?.get(RESOURCES);
      if (resources !== undefined && this.walkRead(resources)?.kind !== 'null') {
        items.push({ kind: 'resources', key: resources.kind === 'reference' ? referenceKey(resources) : reference && `in ${reference}`, value: resources });
      }
    }
  }

  /** Gives the patterns and Type 3 fonts of `resources` their fallback roots, and puts on `items`, in the order `walkResources` takes them, the fonts, forms, patterns and soft-mask groups it names, each indirect category once for the scan. */
  private walkDictionary(resources: PdfDictionaryEntries, page: PageRoot, items: Array<WalkItem>): void {
    const fonts = this.walkCategory(resources, FONT);
    const forms = this.walkCategory(resources, XOBJECT);
    const patterns = this.walkCategory(resources, PATTERN);
    const stateValues = [...this.walkCategory(resources, EXT_G_STATE)];
    for (const value of patterns) {
      if (value.kind === 'reference' && !this.firstWalk(`pattern ${referenceKey(value)}`)) {
        continue;
      }
      const state = shadingPatternState(this.walkRead(value), item => this.walkRead(item));
      if (state !== undefined && (state.kind !== 'reference' || this.firstWalk(`pattern state ${referenceKey(state)}`))) {
        this.budget.charge(1);
        stateValues.push(state);
      }
    }
    // ISO 32000-1:2008, Table 58: a graphics state's Font entry is an array whose first element is an indirect reference to a font dictionary, and its SMask a soft-mask dictionary whose G is a transparency group (11.6.5.2, Table 144).
    const states = stateValues.map(value => {
      const state = dictionaryOf(this.walkRead(value));
      const font = this.walkRead(state?.get(FONT));
      return { font: font?.kind === 'array' ? [font.items[0]] : [], mask: dictionaryOf(this.walkRead(state?.get(SOFT_MASK))) };
    });
    this.fallbackRoots(resources, page, { patterns, fonts: [...fonts, ...states.flatMap(state => state.font)] });
    for (const value of fonts) {
      items.push({ kind: 'font', value });
    }
    for (const value of [...forms, ...patterns]) {
      items.push({ kind: 'owner', value });
    }
    for (const { font, mask } of states) {
      for (const value of font) {
        items.push({ kind: 'font', value });
      }
      if (mask !== undefined) {
        items.push({ kind: 'owner', value: mask.get(GROUP) });
      }
    }
  }

  /**
   * Visits from their own start the glyphs of Type 3 font `entries`, which `value` names, that no earlier root reached, going through its CharProcs once for the scan.
   * The first walk gives every glyph of the font a root, or finds it painted, so a later walk from another resource dictionary would visit nothing.
   */
  fallbackFont(entries: PdfDictionaryEntries, value: PdfDirectObject | undefined, place: { scope: Scope; ownResources: boolean; page: PageRoot }): void {
    if (value?.kind === 'reference') {
      const key = referenceKey(value);
      if (this.walkedFonts.has(key)) {
        return;
      }
      this.walkedFonts.add(key);
    } else if (this.walkedDirectFonts.has(entries)) {
      return;
    } else {
      this.walkedDirectFonts.add(entries);
    }
    for (const [, glyph] of this.scopes.dictionary(entries.get(CHAR_PROCS))?.entries() ?? []) {
      this.fallbackGlyph(glyph, place);
    }
  }
}
