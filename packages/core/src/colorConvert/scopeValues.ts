import type { LoadedDocument } from '../document/loadDocument.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { Lookup, Read } from './contentReads.ts';
import type { InlineNameIndex } from './inlineResources.ts';
import type { PageNames } from './nameReads.ts';
import type { OverprintSearch } from './overprintResources.ts';
import type { Mode, Scope } from './paintGraph.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { ScanScopes } from './scanScopes.ts';
import type { SourceSpace, SpaceCache } from './sourceSpace.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { dictionaryOf, nameEquals } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { mustPropagate } from '../operation/operation.ts';

import { CanonicalValues } from './canonicalValues.ts';
import { imageEncoding } from './compressedFilter.ts';
import { lookupText } from './contentReads.ts';
import { inlineNameIndex } from './inlineResources.ts';
import { readKey, readValue, spaceSteps } from './nameReads.ts';
import { searchOverprintNames } from './overprintResources.ts';
import { integerIs } from './scanScopes.ts';
import { convertsDefinition, convertsSamples, convertsTint, resolveSourceSpace, spaceKey } from './sourceSpace.ts';

const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;
const SHADING = pdfName('Shading').bytes;
const FONT = pdfName('Font').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const OVERPRINT_MODE = pdfName('OPM').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const PROPERTIES = pdfName('Properties').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const IMAGE_MASK = pdfName('ImageMask').bytes;
const INTENT = pdfName('Intent').bytes;
const FILTER = pdfName('Filter').bytes;

/** The text of the value a read takes in a resource dictionary, and the steps resolving it reads. */
interface ResolvedValue {
  readonly text: string;
  readonly steps: number;
}

/** What `ScopeValues.entryValue` finds for an entry. */
interface EntryValue {
  readonly id: number;
  /** It is an image whose samples the intent at the Do that paints it converts. */
  readonly image: boolean;
}

/** The values that the names content reads and looks up take in each resource dictionary, each found once for the scan. */
export class ScopeValues {
  private readonly document: LoadedDocument;
  private readonly options: RewriteColorOptions;
  private readonly mode: Mode;
  private readonly budget: WorkBudget;
  private readonly cache: SpaceCache;
  private readonly scopes: ScanScopes;
  private readonly canonicalValues: CanonicalValues;
  /** The value each read takes in each category, as the small integer of its text. */
  private readonly values = new Map<string, number>();
  /** The entry each lookup names in each category, as the small integer of its text, and whether it is an image whose samples are converted with the intent at the Do that paints it. */
  private readonly entryValues = new Map<string, EntryValue>();
  /** The reads whose value has been resolved in some resource dictionary. */
  private readonly resolvedSlots = new Set<number>();
  /** The lookups whose image or shading has taken its colour space in some resource dictionary. */
  private readonly resolvedSpaces = new Set<number>();
  private readonly overprintNames = new Map<string, OverprintSearch>();
  private readonly imageNames = new Map<string, InlineNameIndex>();

  constructor(
    document: LoadedDocument,
    scopes: ScanScopes,
    run: { readonly options: RewriteColorOptions; readonly mode: Mode; readonly budget: WorkBudget; readonly cache: SpaceCache },
  ) {
    this.document = document;
    this.scopes = scopes;
    this.options = run.options;
    this.mode = run.mode;
    this.budget = run.budget;
    this.cache = run.cache;
    this.canonicalValues = new CanonicalValues(scopes, run.budget);
  }

  /**
   * The small integer of the canonical text of the entry that `lookup` names in `scope`, found once for each category, and for an XObject, shading or pattern once for each pair of that category and the ColorSpace category.
   * Colour spaces, graphics states, images, fonts other than Type 3 fonts, forms, shadings and patterns are compared by content: they paint alike wherever equal ones are named, as the later passes convert an image from its content, the colour space its ColorSpace entry takes in the dictionary that names it (ISO 32000-1:2008, 8.6.5.6) and the intent at the Do that paints it, which `footprint` adds, convert a shading, also one that a shading pattern names, from its content and the colour space its ColorSpace entry takes in the dictionary that names it, which is added for them, no pass converts a font other than a Type 3 font, and a form or tiling pattern converts from its content where it is painted, in its own Resources or, without them, where its names resolve, which the plan compares where it decides to write Resources from one scope for several.
   * Type 3 fonts and PostScript XObjects are compared as references, because a pass converts a Type 3 glyph by the text that shows it, and so are property lists, whose identity means something itself, as that of an optional content group does.
   */
  entryValue(scope: Scope, lookup: Lookup): EntryValue {
    const xobject = sameBytes(lookup.category, XOBJECT);
    const spaced = xobject || sameBytes(lookup.category, SHADING) || sameBytes(lookup.category, PATTERN);
    const key = `${this.scopes.categoryId(scope, lookup.category)}|${spaced ? this.scopes.categoryId(scope, COLOR_SPACE) : ''}|${String(lookup.slot)}`;
    let value = this.entryValues.get(key);
    if (value === undefined) {
      const entry = this.scopes.dictionary(scope.entries.get(lookup.category))?.get(lookup.name);
      const image = xobject ? this.paintedImage(entry, scope) : undefined;
      const painted = xobject ? image : spaced ? this.paintedShading(entry, scope) : undefined;
      // An image or shading named again in another resource dictionary takes its colour space there again, which costs what resolving it reads.
      if (painted !== undefined && this.resolvedSpaces.has(lookup.slot)) {
        this.budget.charge(painted.steps);
      }
      if (painted !== undefined) {
        this.resolvedSpaces.add(lookup.slot);
      }
      const named = this.scopes.lookUp(entry);
      const form = xobject && named?.kind === 'stream' && nameEquals(this.scopes.lookUp(named.dictionary.get(SUBTYPE)), 'Form') ? named : undefined;
      let text = entry === undefined ? '-' : this.canonicalValues.canonical(entry, !sameBytes(lookup.category, PROPERTIES));
      if (form !== undefined) {
        // A form is compared by its dictionary and data, though a reference to one that a value holds stands for its identity.
        text = `F${this.canonicalValues.canonical({ kind: 'dictionary', entries: form.dictionary }, true)}|${String(this.canonicalValues.dataId(form.data))}`;
      }
      value = {
        id: this.scopes.intern(`entry ${text}|${painted?.space ?? ''}`),
        image: image?.intent === true,
      };
      this.entryValues.set(key, value);
    }
    return value;
  }

  /** The space that `value` is in `scope`, with everything that the later passes convert of its definition there, which includes the Colorants of a DeviceN space (ISO 32000-1:2008, 8.6.6.5). */
  private definitionIn(scope: Scope, value: PdfDirectObject, operand = false): SourceSpace {
    return resolveSourceSpace(this.document, value, {
      resources: scope.entries,
      sourceRgbProfile: this.options.sourceRgbProfile,
      options: { iccGray: this.options.iccGray ?? 'convert' },
      operand,
      colorants: true,
      cache: this.cache,
      lookUp: object => this.scopes.lookUp(object),
    });
  }

  /**
   * For a shading that `entry` names, or a shading pattern that names one, the text of the colour space its ColorSpace entry takes in `scope` with the steps of resolving it, as `spaceSteps` counts them, which reads the DefaultRGB of `scope` only where it reaches DeviceRGB (ISO 32000-1:2008, 8.6.5.6); undefined for anything else.
   * ISO 32000-1:2008, Table 76: a shading pattern (PatternType 2) names its shading in its Shading entry; Table 78: a shading dictionary has a ShadingType and a ColorSpace.
   */
  private paintedShading(entry: PdfDirectObject | undefined, scope: Scope): { readonly space: string; readonly steps: number } | undefined {
    const named = dictionaryOf(this.scopes.lookUp(entry));
    const shading = integerIs(this.scopes.lookUp(named?.get(PATTERN_TYPE)), 2) ? dictionaryOf(this.scopes.lookUp(named?.get(SHADING))) : named;
    if (shading === undefined || this.scopes.lookUp(shading.get(SHADING_TYPE))?.kind !== 'integer') {
      return undefined;
    }
    const color = shading.get(COLOR_SPACE);
    if (color === undefined) {
      return { space: '', steps: 0 };
    }
    try {
      const space = this.definitionIn(scope, color);
      return { space: spaceKey(space, this.cache), steps: spaceSteps(space) };
    } catch (error) {
      // The shading pass raises the same error for the shading in this dictionary.
      if (error instanceof Error && !mustPropagate(error)) {
        return { space: `!${error.name} ${error.message}`, steps: 1 };
      }
      throw error;
    }
  }

  /** For an image that `entry` names, the text of the colour space its ColorSpace entry takes in `scope` with the steps of resolving it, as `spaceSteps` counts them, and whether the intent at its Do converts it, which an image mask, an image with an Intent entry and an image whose samples the image pass keeps do not take; undefined for anything else. */
  private paintedImage(
    entry: PdfDirectObject | undefined,
    scope: Scope,
  ): { readonly space: string; readonly steps: number; readonly intent: boolean } | undefined {
    const image = this.scopes.lookUp(entry);
    if (image?.kind !== 'stream' || !nameEquals(this.scopes.lookUp(image.dictionary.get(SUBTYPE)), 'Image')) {
      return undefined;
    }
    const mask = this.scopes.lookUp(image.dictionary.get(IMAGE_MASK));
    const color = image.dictionary.get(COLOR_SPACE);
    if ((mask?.kind === 'boolean' && mask.value) || color === undefined) {
      return { space: '', steps: 0, intent: false };
    }
    const intent = image.dictionary.get(INTENT) === undefined;
    try {
      const space = this.definitionIn(scope, color);
      // The image pass converts the samples of an RGB or calibrated gray image, and keeps those of one in any other space and of a DCT or JPX image unless it transcodes them, while the Indexed and spot passes convert the lookup or tint transform of an image over either.
      const keepsSamples = (): boolean =>
        this.options.compressedRgbImages !== 'transcode' &&
        imageEncoding(image.dictionary.get(FILTER), value => this.scopes.lookUp(value)).compressed !== undefined;
      const converted = convertsDefinition(space) || (convertsSamples(space) && !keepsSamples());
      return { space: spaceKey(space, this.cache), steps: spaceSteps(space), intent: intent && converted };
    } catch (error) {
      // The image pass raises the same error for the image in this dictionary.
      if (error instanceof Error && !mustPropagate(error)) {
        return { space: `!${error.name} ${error.message}`, steps: 1, intent };
      }
      throw error;
    }
  }

  /** The overprint state names that conversion in `scope` adds, found once for each ExtGState category, and the pairs of names the search examined. */
  overprintNamesIn(scope: Scope): OverprintSearch {
    const id = this.scopes.categoryId(scope, EXT_G_STATE);
    const known = this.overprintNames.get(id);
    if (known !== undefined) {
      return known;
    }
    const result = searchOverprintNames(this.scopes.dictionary(scope.entries.get(EXT_G_STATE)));
    this.overprintNames.set(id, result);
    return result;
  }

  /** The indexes of the `PWIM` names that the XObject category of `scope` holds, the only names that moving inline images to image XObjects can take, found once for each category. */
  imageNamesIn(scope: Scope): InlineNameIndex {
    const id = this.scopes.categoryId(scope, XOBJECT);
    const known = this.imageNames.get(id);
    if (known !== undefined) {
      return known;
    }
    const result = inlineNameIndex(this.scopes.dictionary(scope.entries.get(XOBJECT)));
    this.imageNames.set(id, result);
    return result;
  }

  value(scope: Scope, read: Read): number {
    let category = COLOR_SPACE;
    if (read.kind === 'state' || read.kind === 'overprint-names') {
      category = EXT_G_STATE;
    } else if (read.kind === 'image-names' || read.kind === 'image-mask' || read.kind === 'drawn') {
      category = XOBJECT;
    } else if (read.kind === 'type3-font') {
      category = FONT;
    }
    const key = `${this.scopes.categoryId(scope, category)}|${String(read.slot)}`;
    const known = this.values.get(key);
    if (known !== undefined) {
      return known;
    }
    const { text, steps } = this.computeValue(scope, read);
    // A name resolved again in another resource dictionary can reach objects that dictionaries share, so it costs what resolving them reads.
    if (this.resolvedSlots.has(read.slot)) {
      this.budget.charge(steps);
    }
    this.resolvedSlots.add(read.slot);
    const value = this.scopes.intern(`value ${text}`);
    this.values.set(key, value);
    return value;
  }

  /** Whether the graphics state `name` of `scope` sets overprint mode 1 (ISO 32000-1:2008, 8.4.5, Table 58). */
  setsOverprintMode(scope: Scope, name: Uint8Array): boolean {
    const state = this.scopes.dictionary(this.scopes.dictionary(scope.entries.get(EXT_G_STATE))?.get(name));
    return integerIs(this.scopes.lookUp(state?.get(OVERPRINT_MODE)), 1);
  }

  /** The text of the value `read` takes in `scope`, and the steps of resolving it, as `readValue` counts them. */
  private computeValue(scope: Scope, read: Read): ResolvedValue {
    if (read.kind === 'overprint-names') {
      const { names, steps } = this.overprintNamesIn(scope);
      return { text: names.off, steps };
    }
    if (read.kind === 'image-names') {
      const { held, steps } = this.imageNamesIn(scope);
      return { text: held.join(','), steps };
    }
    const { value, steps, space } = readValue(read, {
      resources: scope.entries,
      lookUp: object => this.scopes.lookUp(object),
      spaceOf: operand => this.definitionIn(scope, operand, true),
      cache: this.cache,
      intentsOnly: this.mode === 'intents',
    });
    if (typeof value !== 'string') {
      // A Type 3 font stored directly has no reference, so the category that holds it and its name there tell it.
      return { text: `${this.scopes.categoryId(scope, FONT)} ${readKey(read)}`, steps };
    }
    if (read.kind === 'image-space' && space !== undefined && convertsTint(space)) {
      // An inline image that moves to an image XObject takes the whole definition with it.
      const lookup = { category: COLOR_SPACE, name: read.name, slot: this.scopes.intern(lookupText(COLOR_SPACE, read.name)) };
      return { text: `${value} of ${String(this.entryValue(scope, lookup).id)}`, steps };
    }
    return { text: value, steps };
  }

  /** The names of `scope`, the resources of a page, as a conversion that depends on what they mean there reads them. */
  pageNames(scope: Scope): PageNames {
    return { entries: scope.entries, valueOf: read => this.value(scope, { ...read, slot: this.scopes.intern(readKey(read)) }) };
  }
}
