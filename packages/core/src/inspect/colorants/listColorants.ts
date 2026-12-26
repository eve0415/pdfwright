import type { ObjectReader } from '../../content/defaultColorSpace.ts';
import type { InspectWarning } from '../../content/inspectWarning.ts';
import type {
  ColorSelectEvent,
  ColorSpaceUse,
  DrawnEvent,
  InterpretOptions,
  PaintContext,
  PaintEvent,
  InterpreterLimits,
  TextShowEvent,
} from '../../content/interpreter.ts';
import type { OptionalContentSelection } from '../../content/optionalContent.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { Found, InheritedCache } from '../../document/loadedPage.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { ResourceVisit, ResourceWalk, UnreadableObject } from '../../resourceGraph/walkResources.ts';
import type { AlternateSummary, ColorantKind, ColorantsBudget, SpaceColorant } from './colorSpaceColorants.ts';

import { compareBytes } from '../../bytes/compareBytes.ts';
import { colorSpaceFamily, DefaultColorSpaces } from '../../content/defaultColorSpace.ts';
import { HELD_FONTS_HELD } from '../../content/fontSelections.ts';
import { inspectWarning, MAX_INSPECT_WARNINGS, PageWarnings } from '../../content/inspectWarning.ts';
import { CLIP_PATHS_HELD, INSPECTION_KEPT_CONTENT_LIMITS, interpretPage, interpreterLimits } from '../../content/interpreter.ts';
import { OptionalContent, optionalContentMode } from '../../content/optionalContent.ts';
import { holdDocument, nestHeld } from '../../document/documentHeld.ts';
import { heldBytesCap, internalsOf, processedBytesCap, withCappedDocumentOperation } from '../../document/documentInternals.ts';
import { createInheritedCache, inherited } from '../../document/loadedPage.ts';
import { copiedBytes } from '../../error/allocation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { unreadable } from '../../error/unreadable.ts';
import { FONT_CACHE_HELD } from '../../font/boundedFonts.ts';
import { FontCache } from '../../font/fontCache.ts';
import { pageResourcesOwner } from '../../font/loadFont.ts';
import { LongNameKeys } from '../../object/longNameKeys.ts';
import { dictionaryOf, latin1, numberOf, referenceKey } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { chargeItems } from '../../operation/itemWork.ts';
import { currentMeter } from '../../operation/operation.ts';
import { walkAnnotationResources, walkPageResources, walkResources } from '../../resourceGraph/walkResources.ts';
import { invisibleAlpha, isType3Text, paintsInTextColour } from '../paints/paintMark.ts';
import { sharedResourcesKey } from '../sharedResources.ts';

import { colorSpaceColorants, MAX_COLORANTS_ENTRIES, separationKind } from './colorSpaceColorants.ts';

const RESOURCES = pdfName('Resources').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const XOBJECT = pdfName('XObject').bytes;
const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const SEPARATION_INFO = pdfName('SeparationInfo').bytes;
const DEVICE_COLORANT = pdfName('DeviceColorant').bytes;

/** How a painting operation reached a colorant: the operation, and whether it happened in a pattern, a Type 3 glyph procedure or a printable annotation appearance. */
export type PaintedBy = 'fill' | 'stroke' | 'text' | 'image' | 'image-mask' | 'inline-image' | 'shading' | 'pattern' | 'type3-glyph' | 'annotation';

/** Executed content that set the colorant's space as the current colour space without a visible mark: no later painting operator, or only painting that optional content hides, text in render mode 3 or at an alpha of 0 or less, which for a `d1` Type 3 glyph is the fill alpha and, in every render mode but 0 and 4, the stroke alpha too, since Ghostscript 10.05.1 or MuPDF 1.25.1 paints it at that, text in render mode 7 in a font other than Type 3, or a path that only clips. */
export type SelectedBy = 'colour-space-only' | 'invisible-text' | 'clip-only';

/**
 * Why a colorant is named without being painted there.
 *
 * - `resources` — Named in a reachable resource dictionary and never painted on the page.
 * - `soft-mask` — Painted or selected only inside a soft mask's group: ISO 32000-1:2008, 11.7.3 substitutes the alternate space there.
 * - `d1-glyph` — Set inside a d1 glyph procedure, where ISO 32000-1:2008, 8.6.8 says colour operators are ignored.
 * - `uncoloured-pattern` — Set inside an uncoloured tiling pattern's cell, where colour operators are likewise ignored.
 * - `annotation-not-printed` — In the appearance of an annotation that does not print (ISO 32000-1:2008, Table 165).
 * - `hidden-optional-content` — Painted only where optional content hides it under the document's default configuration (ISO 32000-1:2008, 8.11), with each listed group's own PrintState applied in `print` mode or with the groups an `OptionalContentSelection` names on and every other off, or selected only in a form, image, annotation, tiling cell or Type 3 glyph procedure a reader may skip because optional content hides it whole.
 * - `nchannel-colorants` — Listed in the Colorants dictionary of a DeviceN space's attributes without being a component of the space, whether or not its Subtype is NChannel, and in an NChannel space not named by that space's own Process dictionary (ISO 32000-1:2008, Table 71 and 8.6.6.5).
 * - `separation-info` — Named by the page's SeparationInfo (ISO 32000-1:2008, 14.11.4).
 */
export type DeclaredOnlyReason =
  | 'resources'
  | 'soft-mask'
  | 'd1-glyph'
  | 'uncoloured-pattern'
  | 'annotation-not-printed'
  | 'hidden-optional-content'
  | 'nchannel-colorants'
  | 'separation-info';

/** A colorant name kept as bytes, its kind, painted and selected uses, declarations, and alternate definitions under ISO 32000-1:2008, 8.6.6.4 and 14.11.4. */
export interface ColorantUse {
  /** The colorant name as bytes, with #xx escapes decoded, in an array of its own that the caller may change. */
  readonly name: Uint8Array<ArrayBuffer>;
  /** `spot` for a name that any colour space on the page gives as a spot colorant, as a component or as an extra Colorants entry, even where an NChannel space's Process dictionary also lists it; `painted`, `selected` and `declared` then include its uses as that process component. A SeparationInfo device colorant takes the kind of the colour spaces that name it, and a kind from its name only where none does. */
  readonly kind: ColorantKind;
  /** Empty when no painting operator reached the colorant. A colorant painted anywhere on the page is painted, whatever else declares it. */
  readonly painted: ReadonlyArray<PaintedBy>;
  readonly selected: ReadonlyArray<SelectedBy>;
  /** Every reason that applies, including for a painted colorant, except `resources`, which is given only for a colorant not painted. */
  readonly declared: ReadonlyArray<DeclaredOnlyReason>;
  /** The distinct alternate definitions the colorant appears with, so that one colorant defined two ways can be found. */
  readonly alternates: ReadonlyArray<AlternateSummary>;
}

/** The byte-sorted colorants on a zero-based page with completeness and nonfatal warnings under ISO 32000-1:2008, 8.6.6.4. */
export interface PageColorants {
  readonly page: number;
  /** Sorted by name bytes. */
  readonly colorants: ReadonlyArray<ColorantUse>;
  /** False when some content, resource or colour space could not be read or interpreted. */
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<InspectWarning>;
}

/** Selects zero-based pages to inspect, omission inspecting every page, bounds the content read of each page with `maxOperations` and `maxContentBytes`, and the whole call with `maxProcessedBytes` and `maxHeldBytes`; an invalid index or limit raises InvalidArgumentError without a reason. No option sets the glyphs a page may show: they count, text inside Type 3 glyph procedures included, against the fixed limit of 1,000,000 per page. */
export interface ListColorantsOptions {
  /** 0-based indexes of the pages to inspect; all pages when absent. */
  readonly pages?: ReadonlyArray<number>;
  /** Supplies predefined CMaps other than Identity-H and Identity-V for splitting text into glyphs; without one, a font that names such a CMap gives a `cmap-unavailable` warning. */
  readonly cmapProvider?: CMapProvider;
  /** The content operations a page may execute, counting each operator and counting a form's operators each time it is drawn, as for every form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance; the limit applies to each page, and past it ResourceLimitError is thrown. Default 10,000,000, also when `null`. */
  readonly maxOperations?: number;
  /** The decoded content bytes a page may lex, summed over its content streams and counting a form's stream each time it is drawn, as for every form, tiling pattern cell, Type 3 glyph procedure, soft-mask group and annotation appearance; the limit applies to each page, and past it ResourceLimitError is thrown. Default 268,435,456 (256 MiB), also when `null`. */
  readonly maxContentBytes?: number;
  /**
   * The bytes the whole call may process, over every page it inspects rather than for each page, counted as `LoadOptions.maxProcessedBytes` counts them for one operation; past it ResourceLimitError with reason `max-processed-bytes` is thrown.
   * The call runs under the smaller of this and the document's own limit, and inside an entry of a budget (`createBudget`), or a call on the same document, it also stops where that has no bytes left. Every call on the document, or synchronous read of a streamed save of it, made while the call runs, such as from a `cmapProvider`, is inside the cap. Such a read from a call on another document, or of a streamed save, runs under budgets of its own without the option, so any cap, even one above the document's limit, counts it with the call. Building the fonts appended content shows, which the call does first, charges no processed bytes, so the cap does not bound it. Only processed bytes are capped: image limits are as without the option. Default: no cap, also when `null`.
   */
  readonly maxProcessedBytes?: number;
  /**
   * The most bytes the call may hold at once as its holders count them, a non-negative safe integer, capped by the document's own `LoadOptions.maxHeldBytes`; absent, the default, also when `null`, the document's cap alone bounds the call, and without one nothing does. A call made while another bounded call on the document runs counts what it holds of its own in the enclosing call's bound too, and what the document holds is counted once, in the outermost call (CWE-770).
   * It counts the fonts the call keeps for every page it reads, at 1.15 times what each counts (see `FontCache`), with the W and W2 lookups each built; the operands, shown strings, kept content, clipping paths and dropped fonts the content interpreter holds; what the reader of optional content keeps; and what the document holds during the call, as `renderPage`'s `maxHeldBytes` counts it. The colorants returned are not counted. The figures are deterministic, not the heap.
   * When a reservation does not fit, a font's own included, the document's caches drop what they keep, least recently used first, and then the fonts, least recently read first, other than the one the reservation is for. A font dropped is charged its count as it is dropped and read again, charged what loading charges, when next selected, so the colorants are those of a call without a bound, and a bound that is not reached drops nothing and charges nothing more. A reservation that still does not fit ends the call with ResourceLimitError `max-held-bytes`, whose detail names the holder.
   */
  readonly maxHeldBytes?: number;
  /**
   * `default` reads the optional content that the document's default configuration turns off as hidden, as a printing application does (ISO 32000-1:2008, 8.11.4.5); `print` does so too, except that a group OCProperties OCGs lists whose usage dictionary has a Print entry with a PrintState takes that state, ON or OFF (Table 102), as MuPDF 1.25.1 prints and `renderPage`'s `print` mode draws, where Ghostscript 10.05.1 with `-dPrinted` and pdf.js apply only OFF; `ignore` reads every paint as a reader without optional content support draws it (8.11.3.1, NOTE 5), which is what some renderers and RIPs print.
   * An `OptionalContentSelection` turns on the listed groups whose references `on` holds and turns off every other, reading membership dictionaries, OC entries and the configuration's Intent as `default` does (8.11.4.3, Table 101); `ignore` is not every group on, since a membership dictionary with policy AllOff or a visibility expression `[/Not …]` hides its content when every group is on.
   * Default `default`, also when `null`.
   */
  readonly optionalContent?: 'default' | 'ignore' | 'print' | OptionalContentSelection;
}

const PAINTED_ORDER: ReadonlyArray<PaintedBy> = [
  'fill',
  'stroke',
  'text',
  'image',
  'image-mask',
  'inline-image',
  'shading',
  'pattern',
  'type3-glyph',
  'annotation',
];
const SELECTED_ORDER: ReadonlyArray<SelectedBy> = ['colour-space-only', 'invisible-text', 'clip-only'];
const DECLARED_ORDER: ReadonlyArray<DeclaredOnlyReason> = [
  'resources',
  'soft-mask',
  'd1-glyph',
  'uncoloured-pattern',
  'annotation-not-printed',
  'hidden-optional-content',
  'nchannel-colorants',
  'separation-info',
];

interface Use {
  readonly name: Uint8Array;
  kind: ColorantKind;
  /** The kind was taken from the name alone, as for a SeparationInfo device colorant, so the kind a colour space gives replaces it. */
  guessed: boolean;
  readonly painted: Set<PaintedBy>;
  readonly selected: Set<SelectedBy>;
  readonly declared: Set<DeclaredOnlyReason>;
  readonly alternates: Map<string, AlternateSummary>;
  /** Selected by a colour-space operator where colours take effect. */
  chosen: boolean;
  /** Named in a reachable resource dictionary. */
  inResources: boolean;
}

/** What the resource dictionaries that pages share declare on each of them, whatever else the page reads. */
interface DeclaredResources {
  /** In the order they are read, each once by name, kind, alternate definition and whether a Colorants dictionary only lists it. */
  readonly colorants: ReadonlyArray<SpaceColorant>;
  readonly warnings: ReadonlyArray<readonly [InspectWarning, boolean]>;
  /** The Colorants entries read, which count for a page as if it read them itself. */
  readonly entries: number;
}

/** What a scan has declared so far, for `DeclaredResources`. */
interface Recording {
  readonly colorants: Array<SpaceColorant>;
  /** The kind, alternate definition and listing that `colorants` holds each colorant with. */
  readonly known: Map<Use, Set<string>>;
  readonly warnings: Array<readonly [InspectWarning, boolean]>;
}

/** Why a paint or selection does not count for the page: inside a soft mask, in an annotation that does not print, or hidden by optional content; none when it counts. */
type Place = ReadonlyArray<'soft-mask' | 'annotation-not-printed' | 'hidden-optional-content'>;

// `hidden` is whether optional content hides a paint, or lets a reader skip the stream a selection is made in.
// A soft mask's group is named alone, before the annotation it is in, as before optional content was read; optional content adds its own reason.
const placeOf = ({ sources }: PaintContext, hidden: boolean): Place => {
  const [outer] = sources;
  const hiding = hidden ? (['hidden-optional-content'] as const) : ([] as const);
  if (sources.some(source => source.kind === 'soft-mask')) {
    return ['soft-mask', ...hiding];
  }
  return outer?.kind === 'annotation' && !outer.printable ? ['annotation-not-printed', ...hiding] : hiding;
};

/** The components of a colour space, and the marks applied to all of them, by the key `each` was given for each. */
interface SpaceUses {
  readonly uses: ReadonlyArray<Use>;
  readonly applied: Set<string>;
}

// A family name names no colorants, and the content gives a new one for each device colour it sets.
const NO_USES: SpaceUses = { uses: [], applied: new Set() };

const OPERATION: Readonly<Record<Exclude<PaintEvent['kind'], 'fill-stroke' | 'clip'>, PaintedBy>> = {
  fill: 'fill',
  stroke: 'stroke',
  text: 'text',
  image: 'image',
  'image-mask': 'image-mask',
  'inline-image': 'inline-image',
  'inline-image-mask': 'image-mask',
  shading: 'shading',
};

// The operation that painted with the direct space at an index.
const operationAt = (event: PaintEvent, index: number): PaintedBy => {
  if (event.kind === 'fill-stroke') {
    return index === 0 ? 'fill' : 'stroke';
  }
  if (event.kind === 'clip') {
    return 'fill';
  }
  return OPERATION[event.kind];
};

const contextPainters = ({ sources }: PaintContext): Array<PaintedBy> => {
  const painters: Array<PaintedBy> = [];
  if (sources.some(source => source.kind === 'tiling-pattern')) {
    painters.push('pattern');
  }
  if (sources.some(source => source.kind === 'type3-glyph')) {
    painters.push('type3-glyph');
  }
  if (sources[0]?.kind === 'annotation') {
    painters.push('annotation');
  }
  return painters;
};

class PageScan {
  private readonly document: DocumentInternals;
  private readonly uses = new Map<string, Use>();
  /** The components of each colour space read, the colorants the operations in it mark. */
  private readonly spaces = new Map<PdfObject, SpaceUses>();
  /** The indirect category dictionaries of resources read, each with the category it was read as. */
  private readonly categories = new Set<string>();
  /** What is declared while `declaring` runs. */
  private recording: Recording | undefined;
  private readonly budget: ColorantsBudget = { entries: 0, views: new WeakMap(), names: new LongNameKeys() };
  private readonly readValue: ObjectReader = value => this.read(value);
  private readonly defaults = new DefaultColorSpaces(this.readValue);
  readonly warnings: PageWarnings;
  // The marks of paints whose colour an uncoloured tiling cell or a d1 glyph procedure shapes, by the paint's sequence and its own space, until the cell or procedure has run.
  private readonly shaped = new Map<string, Array<{ readonly space: PdfObject | undefined; readonly paint: () => void }>>();
  complete = true;
  warningPhase = 0;

  constructor(document: DocumentInternals, warnings: PageWarnings) {
    this.document = document;
    this.warnings = warnings;
  }

  warn(warning: InspectWarning, incomplete: boolean): void {
    this.warnings.add(warning.code, warning.detail, this.warningPhase, warning.reason);
    this.recording?.warnings.push([warning, incomplete]);
    if (incomplete) {
      this.complete = false;
    }
  }

  // An object that cannot be read is reported and read as absent; the handlers run inside content interpretation, which a thrown error would stop.
  private read(value: PdfObject | undefined): PdfObject | undefined {
    try {
      return value?.kind === 'reference' ? this.document.objects.deref(value) : value;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.warn(inspectWarning('content-unreadable', `an object cannot be read: ${error.message}`, error.reason), true);
      return undefined;
    }
  }

  private usesOf(space: PdfObject | undefined): SpaceUses {
    if (space === undefined || space.kind === 'name') {
      return NO_USES;
    }
    const known = this.spaces.get(space);
    if (known !== undefined) {
      return known;
    }
    let colorants: ReadonlyArray<SpaceColorant> = [];
    try {
      const result = colorSpaceColorants(this.document.objects, space, this.budget);
      for (const warning of result.warnings) {
        this.warn(warning, warning.code === 'colorspace-unreadable');
      }
      ({ colorants } = result);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      this.warn(inspectWarning('colorspace-unreadable', `a colour space cannot be read: ${error.message}`, error.reason), true);
    }
    // Colorants a DeviceN space's Colorants dictionary only lists are declared as such once, when the space is first read, whatever the operation.
    const uses: Array<Use> = [];
    for (const colorant of colorants) {
      const use = this.colorant(colorant);
      this.record(colorant, use);
      if (colorant.component) {
        uses.push(use);
      } else {
        use.declared.add('nchannel-colorants');
      }
    }
    const read: SpaceUses = { uses, applied: new Set() };
    this.spaces.set(space, read);
    return read;
  }

  private record(colorant: SpaceColorant, use: Use): void {
    if (this.recording === undefined) {
      return;
    }
    const { colorants, known } = this.recording;
    const key = `${colorant.kind} ${String(colorant.component)} ${colorant.alternate?.definition ?? ''}`;
    const keys = known.get(use) ?? new Set();
    known.set(use, keys);
    if (!keys.has(key)) {
      keys.add(key);
      colorants.push(colorant);
    }
  }

  private colorant({ name, kind, alternate }: SpaceColorant): Use {
    const use = this.use(name, kind);
    if (alternate !== undefined) {
      use.alternates.set(alternate.definition, alternate);
    }
    return use;
  }

  // ISO 32000-1:2008, Table 72: the names of process components "may be arbitrary", so a name is process only in the NChannel spaces whose Process dictionary lists it; a spot use in any colour space on the page makes it spot, whatever the order the uses are met in.
  private use(name: Uint8Array, kind: ColorantKind, guessed = false): Use {
    const key = this.budget.names.keyOf(latin1(name));
    let use = this.uses.get(key);
    if (use === undefined) {
      use = { name, kind, guessed, painted: new Set(), selected: new Set(), declared: new Set(), alternates: new Map(), chosen: false, inResources: false };
      this.uses.set(key, use);
    } else if (!guessed && (use.guessed || (kind === 'spot' && use.kind === 'process'))) {
      use.kind = kind;
      use.guessed = false;
    }
    return use;
  }

  // Applies a mark to each component of a space, once for each `key`, which names what the mark sets: a mark only sets what stays set, so applying it again for every paint in the space would change nothing.
  private each(space: PdfObject | undefined, key: string, mark: (use: Use) => void): void {
    const { uses, applied } = this.usesOf(space);
    if (uses.length === 0 || applied.has(key)) {
      return;
    }
    applied.add(key);
    chargeItems(uses.length);
    for (const use of uses) {
      mark(use);
    }
  }

  // Where a paint or selection does not count for the page, its colorants are declared for each reason; elsewhere `mark` is applied, whose `key` is as `each` takes it.
  private placed(place: Place, space: PdfObject | undefined, key: string, mark: (use: Use) => void): void {
    if (place.length === 0) {
      this.each(space, key, mark);
      return;
    }
    this.each(space, `placed ${place.join(' ')}`, use => {
      for (const reason of place) {
        use.declared.add(reason);
      }
    });
  }

  // ISO 32000-1:2008, 8.6.5.6 substitutes a Default* colour space from the current resources for a device space a paint uses, also as an Indexed base or a Pattern's underlying space.
  private paintedSpace(space: PdfObject | undefined, resources: PdfDictionaryEntries | undefined): PdfObject | undefined {
    return this.defaults.painted(space, resources);
  }

  // ISO 32000-1:2008, 8.11.3.1: hidden content "shall not be drawn", whether marked content or the object's own OC entry hides it.
  paint(event: PaintEvent): void {
    const place = placeOf(event.context, event.hidden);
    // ISO 32000-1:2008, Table 113: a d1 glyph's description "is executed solely to determine the glyph's shape", which the text event before it paints in the colour of the text; an image or shading there names its own colour space.
    if (paintsInTextColour(event)) {
      return;
    }
    const painters = contextPainters(event.context);
    const type3Text = isType3Text(event);
    if (type3Text) {
      painters.push('type3-glyph');
    }
    // Text, and the painting a Type 3 glyph procedure does for its glyph, is invisible where its alpha leaves no mark.
    const glyph = event.kind === 'text' || event.context.sources.some(source => source.kind === 'type3-glyph');
    for (const [index, space] of event.colorSpaces.entries()) {
      // A path that only clips paints nothing; the base of a Pattern space it was built in is read with the space.
      if (event.kind === 'clip') {
        this.placed(place, this.paintedSpace(space.space, event.resources), 'clip-only', use => {
          use.selected.add('clip-only');
        });
        continue;
      }
      if (colorSpaceFamily(this.readValue, space.space) === 'Pattern') {
        continue;
      }
      const owner = event.spaceOf[index] ?? index;
      const operation = operationAt(event, owner);
      if (glyph && invisibleAlpha(event, owner, event.state.group.alpha)) {
        this.placed(place, this.paintedSpace(space.space, event.resources), 'invisible-text', use => {
          use.selected.add('invisible-text');
        });
        continue;
      }
      const by: Array<PaintedBy> = owner === index ? [operation, ...painters] : [operation, 'pattern', ...painters];
      const painted = this.paintedSpace(space.space, event.resources);
      const paint = (): void => {
        this.placed(place, painted, `painted ${by.join(' ')}`, use => {
          for (const painter of by) {
            use.painted.add(painter);
          }
        });
      };
      // 8.7.3.3 paints an uncoloured cell's shape in the base colour, and Table 113 a d1 glyph's shape in the colour of the text, so that colour marks the page only where the cell or procedure paints; what it paints is known once it has run.
      const shaped = type3Text || (owner !== index && this.isTiling(event.colorSpaces[owner]));
      if (place.length === 0 && shaped) {
        const key = `${String(event.sequence)} ${String(owner)}`;
        const waiting = this.shaped.get(key) ?? [];
        waiting.push({ space: painted, paint });
        this.shaped.set(key, waiting);
      } else {
        paint();
      }
    }
  }

  // A paint whose cell or procedure made paints, all of them hidden by optional content, leaves no mark; one that made none, or any visible, marks as the paint says.
  drawn(event: DrawnEvent): void {
    const key = `${String(event.paint)} ${String(event.space)}`;
    const waiting = this.shaped.get(key) ?? [];
    this.shaped.delete(key);
    for (const { space, paint } of waiting) {
      if (event.paints > 0 && event.visiblePaints === 0) {
        this.placed(['hidden-optional-content'], space, '', () => undefined);
      } else {
        paint();
      }
    }
  }

  private isTiling(use: ColorSpaceUse | undefined): boolean {
    return numberOf(this.read(dictionaryOf(use?.pattern?.value)?.get(PATTERN_TYPE))) === 1;
  }

  // 8.11.3.1: graphics state operations in hidden content "shall still be applied", so a selection there selects, unless it is in an object a reader may skip whole.
  select(event: ColorSelectEvent): void {
    const place = placeOf(event.context, event.skippable);
    const { colour } = event.context;
    const mark = (use: Use): void => {
      if (colour === 'used') {
        use.chosen = true;
      } else {
        use.declared.add(colour);
      }
    };
    this.placed(place, event.use.space, `set ${colour}`, mark);
    // A shading pattern chosen where colours are ignored names its shading's space (8.7.4.1).
    const pattern = dictionaryOf(event.use.pattern?.value);
    if (colour !== 'used' && numberOf(this.read(pattern?.get(PATTERN_TYPE))) === 2) {
      const shading = dictionaryOf(this.read(pattern?.get(SHADING)));
      this.placed(place, this.read(shading?.get(COLOR_SPACE)), `set ${colour}`, mark);
    }
  }

  // 9.3.6, Table 106: render mode 3 paints nothing and mode 7 only adds the glyphs to the clipping path; for a Type 3 font, "Only a value of 3 for text rendering mode shall have any effect".
  text(event: TextShowEvent): void {
    const mode = event.state.renderMode;
    if (event.string.length === 0 || (mode !== 3 && (mode !== 7 || event.font.type3 !== undefined))) {
      return;
    }
    const reason: SelectedBy = mode === 3 ? 'invisible-text' : 'clip-only';
    this.placed(placeOf(event.context, event.hidden), event.state.fill.space, reason, use => {
      use.selected.add(reason);
    });
  }

  // 7.8.3: the colour spaces a resource dictionary names: ColorSpace resources, image XObjects' spaces, shadings' spaces and shading patterns' spaces.
  resources(resources: PdfDictionaryEntries): void {
    // Each entry is read apart, so that one that cannot be read hides no other. An indirect category dictionary is read once, however many resource dictionaries share it.
    const values = (category: Uint8Array): Array<PdfObject> => {
      const named = resources.get(category);
      if (named?.kind === 'reference') {
        const key = `${latin1(category)} ${referenceKey(named)}`;
        if (this.categories.has(key)) {
          return [];
        }
        this.categories.add(key);
      }
      const entries = dictionaryOf(this.read(named));
      if (entries === undefined) {
        return [];
      }
      chargeItems(entries.size);
      return [...entries.entries()].flatMap(([, value]) => {
        const object = this.read(value);
        return object === undefined ? [] : [object];
      });
    };
    const declare = (space: PdfObject | undefined): void => {
      this.each(space, 'resources', use => {
        use.inResources = true;
      });
    };
    for (const space of values(COLOR_SPACE)) {
      declare(space);
    }
    for (const xObject of values(XOBJECT)) {
      if (xObject.kind === 'stream') {
        declare(this.read(xObject.dictionary.get(COLOR_SPACE)));
      }
    }
    for (const shading of values(SHADING)) {
      declare(this.read(dictionaryOf(shading)?.get(COLOR_SPACE)));
    }
    for (const pattern of values(PATTERN)) {
      const shading = dictionaryOf(this.read(dictionaryOf(pattern)?.get(SHADING)));
      declare(this.read(shading?.get(COLOR_SPACE)));
    }
  }

  /** What `read`, which reads only resource dictionaries, declares on this scan, which must have read nothing before. */
  declaring(read: () => void): DeclaredResources {
    const recording: Recording = { colorants: [], known: new Map(), warnings: [] };
    this.recording = recording;
    read();
    this.recording = undefined;
    return { colorants: recording.colorants, warnings: recording.warnings, entries: this.budget.entries };
  }

  /**
   * Whether the Colorants entries that `declared` read stay within the page's limit however many of them the page read before.
   * Past it, the page has to read the resources itself, which counts a dictionary it already read once.
   */
  admits({ entries }: DeclaredResources): boolean {
    return this.budget.entries + entries <= MAX_COLORANTS_ENTRIES;
  }

  /** Declares what `declaring` found. */
  declare({ colorants, warnings }: DeclaredResources): void {
    chargeItems(colorants.length + warnings.length);
    for (const colorant of colorants) {
      const use = this.colorant(colorant);
      if (colorant.component) {
        use.inResources = true;
      } else {
        use.declared.add('nchannel-colorants');
      }
    }
    for (const [warning, incomplete] of warnings) {
      this.warn(warning, incomplete);
    }
  }

  // 14.11.4, Table 364: DeviceColorant is "The name of the device colorant to be used in rendering this separation", a name or a string; ColorSpace "An array defining a Separation or DeviceN colour space". The name gives no kind, so the kind guessed from it gives way to that of any colour space naming the colorant.
  separationInfo(page: PdfDictionaryEntries | undefined): void {
    const { objects } = this.document;
    const info = dictionaryOf(objects.deref(page?.get(SEPARATION_INFO)));
    if (info === undefined) {
      return;
    }
    const colorant = objects.deref(info.get(DEVICE_COLORANT));
    if (colorant?.kind === 'name' || colorant?.kind === 'string') {
      // Any number of pages can refer to one name (CWE-770).
      currentMeter().charge(colorant.bytes.length);
      this.use(colorant.bytes, separationKind(latin1(colorant.bytes)), true).declared.add('separation-info');
    }
    this.each(objects.deref(info.get(COLOR_SPACE)), 'separation-info', use => {
      use.declared.add('separation-info');
    });
  }

  result(): Array<ColorantUse> {
    // A paint whose cell or procedure never ran marks as the paint says.
    for (const waiting of this.shaped.values()) {
      for (const { paint } of waiting) {
        paint();
      }
    }
    this.shaped.clear();
    return [...this.uses.values()]
      .map(use => {
        const selected = new Set(use.selected);
        if (use.chosen && use.painted.size === 0 && selected.size === 0) {
          selected.add('colour-space-only');
        }
        const declared = new Set(use.declared);
        if (use.inResources && use.painted.size === 0) {
          declared.add('resources');
        }
        return {
          // A copy, because the parsed names belong to the loaded document, which later calls read again.
          name: copiedBytes(use.name, 'the bytes of a colorant name'),
          kind: use.kind,
          painted: PAINTED_ORDER.filter(painter => use.painted.has(painter)),
          selected: SELECTED_ORDER.filter(reason => selected.has(reason)),
          declared: DECLARED_ORDER.filter(reason => declared.has(reason)),
          alternates: [...use.alternates.values()],
        };
      })
      .toSorted((left, right) => compareBytes(left.name, right.name));
  }
}

interface Scan {
  readonly document: DocumentInternals;
  readonly fonts: FontCache;
  readonly cache: InheritedCache;
  /** The resource dictionaries that pages can share, by `sharedResourcesKey`, each with what it declares once a second page has it. */
  readonly shared: Map<string, DeclaredResources | undefined>;
  /** The interpreter limits applied to each page. */
  readonly limits: InterpreterLimits;
  /** The reader of the document's optional content, shared between the pages, or `ignore`. */
  readonly optionalContent: OptionalContent | 'ignore';
  /** The counts each page's interpretation takes what it holds through, under a held-bytes ledger with a bound. */
  readonly held: Pick<InterpretOptions, 'held' | 'kept'>;
}

const scanResources = ({ document, cache, shared }: Scan, index: number, scan: PageScan): void => {
  const page = document.pages[index];
  if (page === undefined) {
    return;
  }
  let found: Found | undefined;
  try {
    found = inherited(document.objects, page, { key: RESOURCES, cache });
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    // In the words content interpretation reports it with, so that the page carries the warning once.
    scan.warn(inspectWarning('content-unreadable', `the Resources of the page cannot be read: ${error.message}`, error.reason), true);
  }
  try {
    scan.separationInfo(dictionaryOf(document.objects.deref(page.reference)));
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    scan.warn(inspectWarning('content-unreadable', `the page cannot be read: ${error.message}`, error.reason), true);
  }
  // Walks resource dictionaries, which declare what they hold on `on`.
  const walk = (on: PageScan, reached: (handlers: Omit<ResourceWalk, 'resources'>) => ReadonlyArray<UnreadableObject>): void => {
    const visit = ({ resources }: ResourceVisit): void => {
      try {
        on.resources(resources);
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        on.warn(inspectWarning('content-unreadable', `a resource cannot be read: ${error.message}`, error.reason), true);
      }
    };
    for (const object of reached({ owner: pageResourcesOwner(found, page), visit })) {
      on.warn(inspectWarning('content-unreadable', object.reason, object.errorReason), true);
    }
  };
  const walkOwn = (on: PageScan): void => {
    walk(on, handlers => walkPageResources(document, { ...handlers, resources: found?.value }));
  };
  // ISO 32000-1:2008, 7.7.3.4: any number of pages can name or inherit one resource dictionary, which declares the same colorants on each.
  // The first page reads it as it reads a dictionary of its own; for the second it is read by a scan that has read nothing else, so that what it declares depends on no page.
  const key = sharedResourcesKey(found);
  if (key === undefined || !shared.has(key)) {
    if (key !== undefined) {
      shared.set(key, undefined);
    }
    walk(scan, handlers => walkResources(document, page, { ...handlers, resources: found?.value }));
    return;
  }
  walk(scan, handlers => walkAnnotationResources(document, page, handlers));
  let declared = shared.get(key);
  if (declared === undefined) {
    const reader = new PageScan(document, new PageWarnings('distinct'));
    declared = reader.declaring(() => {
      walkOwn(reader);
    });
    shared.set(key, declared);
  }
  if (scan.admits(declared)) {
    scan.declare(declared);
  } else {
    walkOwn(scan);
  }
};

const scanPage = (context: Scan, index: number, warnings: PageWarnings): PageColorants => {
  const scan = new PageScan(context.document, warnings);
  const result = interpretPage(context.document, index, {
    fonts: context.fonts,
    inheritance: context.cache,
    ...context.limits,
    ...INSPECTION_KEPT_CONTENT_LIMITS,
    annotations: 'all',
    optionalContent: context.optionalContent,
    ...context.held,
    paint: event => {
      scan.paint(event);
    },
    select: event => {
      scan.select(event);
    },
    text: event => {
      scan.text(event);
    },
    drawn: event => {
      scan.drawn(event);
    },
    warning: ({ code, detail, reason }) => {
      warnings.add(code, detail, 1, reason);
    },
  });
  if (!result.complete) {
    scan.complete = false;
  }
  scan.warningPhase = 2;
  scanResources(context, index, scan);
  return { page: index, colorants: scan.result(), complete: scan.complete, warnings: warnings.result() };
};

const isList = (value: unknown): value is ReadonlyArray<unknown> => Array.isArray(value);

// The pages to scan, all when absent; a value outside the type, as a caller without type checking can pass, is refused rather than iterated.
const pagesOf = (document: DocumentInternals, pages: unknown): Array<number> => {
  if (pages === undefined) {
    return [...document.pages.keys()];
  }
  if (!isList(pages)) {
    throw new InvalidArgumentError(`listColorants: pages ${shownValue(pages)} is not an array of page indexes`);
  }
  return pages.map(index => {
    if (typeof index !== 'number' || !Number.isInteger(index) || document.pages[index] === undefined) {
      throw new InvalidArgumentError(`page index ${shownValue(index)} is not a page of this document, which has ${String(document.pages.length)}`);
    }
    return index;
  });
};

/**
 * Lists the colorants of each page: those painting operators reach in content, forms, patterns, Type 3 glyphs, images, shadings and annotation appearances (`painted`), those executed content selects without a visible mark (`selected`), and those named without being executed (`declared`), each with every reason that applies.
 * Optional content is read under the document's default configuration, with each listed group's own PrintState applied in `print` mode: a paint it hides counts as `hidden-optional-content`, not painted, while a colour space selected in hidden marked content is still selected, since it is still set, unless the selection is in a form, image, annotation, tiling cell or Type 3 glyph procedure that optional content hides whole; `optionalContent: 'print'` also applies each listed group's own PrintState, and `optionalContent: 'ignore'` reads the page as a reader without optional content support draws it.
 * Each page can hold at most 65,536 colour values in arrays of more than 4 values created by content across its current and saved graphics states in all open streams, with shared arrays counted once. Past that it throws ResourceLimitError `graphics-state-operands`.
 * Tints and geometry are not considered: a colorant painted at tint 0, outside the crop box or wholly clipped away is painted. Damaged content becomes warnings and `complete: false`; a page index that is not a page, a `pages` that is not an array, an `optionalContent` outside its type, or a `maxOperations`, `maxContentBytes`, `maxProcessedBytes` or `maxHeldBytes` that is not a non-negative safe integer throws InvalidArgumentError, and content past `maxOperations`, `maxContentBytes`, `maxProcessedBytes`, the interpreter's fixed limits, among them 1,000,000 glyphs shown per page, text inside Type 3 glyph procedures included, or the limits on reading optional content, or more than 65,536 reads of Colorants entries for a page, throws ResourceLimitError, as does a reservation that `maxHeldBytes`, the document's `LoadOptions.maxHeldBytes` or the bound of a call on the document this one runs inside refuses once the document's caches and the call's fonts have dropped what they keep, which throws ResourceLimitError `max-held-bytes`.
 */
export const listColorants = (document: LoadedDocument, options: ListColorantsOptions = {}): ReadonlyArray<PageColorants> =>
  listColorantsHeld(document, options, undefined);

/**
 * listColorants with `ledger` as the call's held-bytes ledger in place of the one `maxHeldBytes` makes, which it then does not read, so that a test can read what each holder takes and gives back.
 */
export const listColorantsHeld = (document: LoadedDocument, options: ListColorantsOptions, ledger: HeldBytes | undefined): ReadonlyArray<PageColorants> =>
  withCappedDocumentOperation(document, processedBytesCap('listColorants', options), () => {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('the document was not loaded by loadDocument');
    }
    const pages = pagesOf(parts, options.pages);
    const limits = interpreterLimits('listColorants', options);
    const mode = optionalContentMode('listColorants', options.optionalContent);
    const maxHeldBytes = heldBytesCap('listColorants', options, parts);
    const held = ledger ?? new HeldBytes(maxHeldBytes === undefined ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: 'listColorants' });
    const unnest = nestHeld(parts, held);
    try {
      // The holders take through the ledger only while it has a bound, its own or that of a call it runs inside, so that without one they do no counting work and nothing they decide depends on it.
      const holding = held.limited ? held : undefined;
      const release = holding === undefined ? undefined : holdDocument(parts, holding);
      try {
        return scanPages(parts, pages, { limits, mode, cmapProvider: options.cmapProvider }, holding);
      } finally {
        release?.();
      }
    } finally {
      unnest();
    }
  });

// Scans `pages` through one font cache, inheritance cache and optional content reader, with the holders taking through `holding` when it is given and giving everything back before it returns or throws.
const scanPages = (
  parts: DocumentInternals,
  pages: ReadonlyArray<number>,
  {
    limits,
    mode,
    cmapProvider,
  }: { readonly limits: InterpreterLimits; readonly mode: ReturnType<typeof optionalContentMode>; readonly cmapProvider: CMapProvider | undefined },
  holding: HeldBytes | undefined,
): ReadonlyArray<PageColorants> => {
  const fonts = new FontCache(parts, cmapProvider, 'whole-call');
  const releaseFonts =
    holding === undefined
      ? undefined
      : fonts.holdIn(
          holding.elastic(
            'The font cache',
            bytes => {
              fonts.dropHeld(bytes);
            },
            'call',
            FONT_CACHE_HELD,
          ),
        );
  const optionalContent = mode === 'ignore' ? 'ignore' : new OptionalContent(parts, mode, holding?.account('The optional content'));
  const held: Scan['held'] =
    holding === undefined
      ? {}
      : {
          held: holding.account('The content interpretation'),
          kept: {
            clips: holding.account('The clipping paths', CLIP_PATHS_HELD),
            content: holding.account('The kept content'),
            fonts: holding.account('The dropped fonts kept', HELD_FONTS_HELD),
          },
        };
  const context: Scan = { document: parts, fonts, cache: createInheritedCache(), shared: new Map(), limits, optionalContent, held };
  try {
    let warningsLeft = MAX_INSPECT_WARNINGS;
    return pages.map(index => {
      const warnings = new PageWarnings('distinct', warningsLeft);
      const page = scanPage(context, index, warnings);
      warningsLeft -= warnings.size;
      return page;
    });
  } finally {
    releaseFonts?.();
    if (optionalContent !== 'ignore') {
      optionalContent.releaseHeld();
    }
  }
};
