import type { ContentOperand } from '../content/contentOperations.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { EncodingTable } from '../font/encoding/simpleEncodings.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfName, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { InlineNameIndex, NamedInlineImage } from './inlineResources.ts';
import type { NameRead, PageNames } from './nameReads.ts';
import type { OverprintSearch } from './overprintResources.ts';
import type { ResourceCarrier } from './resourceCarriers.ts';
import type {
  ColorEntryState,
  ContentUses,
  ConvertedColor,
  FormUse,
  KeptGlyphs,
  OverprintNames,
  RewriteColorOptions,
  SelectedFont,
  SiteColor,
  StartText,
  StartUse,
  TextFont,
} from './rewriteContent.ts';
import type { SourceSpace, SpaceCache } from './sourceSpace.ts';
import type { Paints, Shape } from './type3Glyphs.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { directValues, readContentByteSpans } from '../content/contentOperations.ts';
import { inlineImageParameters } from '../content/inlineImageParameters.ts';
import { pageContent } from '../content/pageContent.ts';
import { requireInternals } from '../document/documentInternals.ts';
import { effectiveResources, inherited } from '../document/loadedPage.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { WorkBudget } from '../error/workBudget.ts';
import { decodeStreamBytes } from '../filter/decodeStream.ts';
import { simpleGlyphNames } from '../font/simpleFont.ts';
import { streamMd5 } from '../hash/streamMd5.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { byteAt, byteRange, byteView, SpanView } from '../object/spanView.ts';
import { memoryStreamBytes, sameStreamBytes, streamBytesFromSpans, streamSpans } from '../object/streamBytes.ts';
import { currentMeter, mustPropagate } from '../operation/operation.ts';
import { shadingPatternState } from '../resourceGraph/shadingPatternState.ts';

import { CategoryWalk } from './categoryItems.ts';
import { combineContentStreams } from './combinedContent.ts';
import { asReadText } from './functionText.ts';
import { inlineNameIndex, movedImageEntries } from './inlineResources.ts';
import { namedIntent } from './namedIntent.ts';
import { FORM_VALUE, NameMemo, NotedNames, readKey, readValue, spaceReads, spaceSteps, stateFont } from './nameReads.ts';
import { searchOverprintNames } from './overprintResources.ts';
import { pageResources } from './pageResources.ts';
import { carrierSeen, directFontKey, pageHolderKey, referenceKey, resourceCarriers } from './resourceCarriers.ts';
import {
  COLOR_OPERATORS,
  contentUses,
  DEFAULT_STATE,
  noteStartUse,
  REWRITE_MAX_NESTING,
  rewriteContentColors,
  STARTED_TEXT,
  StartUses,
  TEXT_FILL,
  TEXT_SHOW,
  TEXT_STROKE,
  textAfter,
  withoutColors,
} from './rewriteContent.ts';
import { convertsDefinition, convertsSamples, convertsTint, resolveSourceSpace, spaceCache, spaceKey } from './sourceSpace.ts';
import { glyphProcedure, NO_DESCRIPTOR, shapeOf } from './type3Glyphs.ts';

// Every scan of a conversion charges the same repeat-work budget.
export const carrierScanBudget = (maxCarrierScanSteps?: number): WorkBudget => {
  const limit = maxCarrierScanSteps ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new InvalidArgumentError('maxCarrierScanSteps must be a non-negative integer');
  }
  return new WorkBudget(limit, 'max-carrier-scan-steps', `repeated carrier work takes more than maxCarrierScanSteps (${String(limit)}) steps`);
};

/** What one conversion of a content stream writes. */
export interface PlannedOutput {
  /** Whether conversion rewrote any operator or added any overprint state. */
  readonly changed: boolean;
  readonly bytes: StreamBytes;
  readonly overprintAdjustments: number;
  readonly newInlineImages: ReadonlyArray<NamedInlineImage>;
  readonly overprintNames: OverprintNames;
  /** The inline images, by their place in the content, that keep the space they name because places that share the conversion paint them with different intents or in different spaces. */
  readonly keptImages: ReadonlySet<number>;
}

/** What one conversion of a stream makes of it, with a small integer for what it writes, and the images that `RewrittenContent.ownImages` tells. */
interface Conversion extends PlannedOutput {
  readonly id: number;
  readonly ownImages: ReadonlyMap<number, string>;
}

/** A Do operator of planned content and the converted form it paints. */
export interface PlannedDo {
  readonly use: FormUse;
  readonly form: PlannedForm;
}

/** One converted version of a form XObject: the original object, or a copy when another version keeps it. */
export interface PlannedForm {
  readonly reference: PdfReference;
  readonly stream: PdfStream;
  /** The resource dictionary its names resolve in: its own Resources, or its painter's. */
  readonly resources: PdfDictionaryEntries;
  /** The identity of `resources` that `PaintPlan.borrowed` is keyed by. */
  readonly scope: number;
  /** The resources of a page that its conversion serves. */
  readonly page: PdfDictionaryEntries;
  /** The state that `output` was converted from, which holds no colour that its conversion does not depend on, since places that paint it with other colours share it. */
  readonly start: ColorEntryState;
  readonly output: PlannedOutput;
  readonly dos: ReadonlyArray<PlannedDo>;
  readonly clone: boolean;
  /** The decoded length of its content, and whether an earlier planned form came from the same conversion of it, which writing this one repeats. */
  readonly decodedLength: number;
  readonly repeated: boolean;
}

/** The Do operators of a page's content and the converted forms they paint. */
export interface PlannedPage {
  readonly index: number;
  readonly reference: PdfReference;
  readonly resources: PdfDictionaryEntries;
  /** The identity of `resources` that `PaintPlan.borrowed` is keyed by, which pages that share one resource dictionary share. */
  readonly scope: number;
  readonly dos: ReadonlyArray<PlannedDo>;
}

/** A coloured tiling pattern, annotation appearance or d0 Type 3 glyph and the one conversion every place that paints it agrees on. */
export interface PlannedCarrier {
  readonly kind: 'pattern' | 'appearance' | 'glyph';
  readonly reference: PdfReference;
  readonly stream: PdfStream;
  /** The resource dictionary its names resolve in: its own Resources, or its painter's or its page's, of which the form pass gives a pattern or appearance without them a copy when its conversion adds overprint states or image XObjects. */
  readonly resources: PdfDictionaryEntries;
  /** The identity of `resources` that `PaintPlan.borrowed` is keyed by. */
  readonly scope: number;
  /** The resources of a page that its conversion serves. */
  readonly page: PdfDictionaryEntries;
  readonly start: ColorEntryState;
  readonly output: PlannedOutput;
  readonly dos: ReadonlyArray<PlannedDo>;
}

/** What the plan scan decided: every converted form, the forms each page paints, and the carriers converted once. */
export interface PaintPlan {
  readonly forms: ReadonlyArray<PlannedForm>;
  readonly pages: ReadonlyArray<PlannedPage>;
  readonly carriers: ReadonlyArray<PlannedCarrier>;
  /** For each resource dictionary, by the identity of its scope, the names, in hexadecimal, that Do operators of content without Resources of its own look up in it, which must keep the forms they name. */
  readonly borrowed: ReadonlyMap<number, ReadonlySet<string>>;
  /** The Do operators of each stream that content paints, in the graphics state at each, with the resource dictionary their names resolve in. */
  readonly painted: ReadonlyArray<{ readonly resources: PdfDictionaryEntries; readonly uses: ReadonlyArray<FormUse> }>;
  readonly budget: WorkBudget;
  readonly cache: SpaceCache;
  /** The forms, patterns and appearances, by `referenceKey`, that had no Resources and to which the form pass gave Resources made from those of the content that paints them; a pattern found in them was defined in that content's resources, so it keeps starting in the state of their painter's owner. */
  readonly inherited: Set<string>;
  /** The patterns and appearances whose conversion the form pass wrote. */
  readonly written: Set<PlannedCarrier>;
  /** The name of the Pattern space over DeviceCMYK that converted content selects, as `rewriteContentColors` takes it. */
  readonly patternSpace: PdfName | undefined;
}

/** The rendering intents that content paints each shading with: indirect shadings by object number, direct shadings by `useKey` of the scope that holds them, and the direct shadings of shading patterns by the pattern's object number, or for a direct pattern by `useKey` of the scope that holds it. */
export interface ShadingIntents {
  readonly indirect: Map<number, RenderingIntent>;
  readonly direct: Map<string, RenderingIntent>;
  readonly patterns: Map<number, RenderingIntent>;
  readonly directPatterns: Map<string, RenderingIntent>;
}

const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;
const SHADING = pdfName('Shading').bytes;
const FONT = pdfName('Font').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const OVERPRINT_MODE = pdfName('OPM').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const PROPERTIES = pdfName('Properties').bytes;
const DEFAULT_RGB = pdfName('DefaultRGB').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const PAINT_TYPE = pdfName('PaintType').bytes;
const IMAGE_MASK = pdfName('ImageMask').bytes;
const INTENT = pdfName('Intent').bytes;
const FILTER = pdfName('Filter').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;
const ENCODING = pdfName('Encoding').bytes;
const DIFFERENCES = pdfName('Differences').bytes;
const BASE_ENCODING = pdfName('BaseEncoding').bytes;
const RENDERING_INTENT = pdfName('RI').bytes;
const ANNOTS = pdfName('Annots').bytes;
const AP = pdfName('AP').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const GROUP = pdfName('G').bytes;
const APPEARANCE_STATES = ['N', 'R', 'D'].map(state => pdfName(state).bytes);
const PAGE_OVERPRINT_NAMES = { off: 'PWOPM0', on: 'PWOPM1' } as const satisfies OverprintNames;
// A converted glyph that needs overprint states is refused, so the names those states would take never reach its content.
const GLYPH_OVERPRINT_NAMES = PAGE_OVERPRINT_NAMES;
const NULL = { kind: 'null' } as const satisfies PdfDirectObject;
const NO_IMAGES: ReadonlySet<number> = new Set();

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

// A scope is a page or form reference, or a carrier key, which for an indirect carrier is the same `referenceKey`. Scopes and names can both contain spaces, so the name is written in hexadecimal, which has none, and the key's last space separates the two.
export const useKey = (scope: string, name: Uint8Array): string => `${scope} ${hex(name)}`;

/** A resource dictionary that content's names resolve in, with the identity the scan memoises by and the keys that the resource carrier listing gives its holder. */
interface Scope {
  readonly entries: PdfDictionaryEntries;
  readonly id: string;
  /** `id` as a small integer, which keys contain in its place. */
  readonly uid: number;
  /** A small integer for the dictionary itself, which streams that share one indirect Resources dictionary share, so that the values of its categories are found once for all of them. */
  readonly dictionary: number;
  /** The key of the page or carrier whose own Resources this is, as `directFontKey` takes it. */
  readonly holder: string;
  /** The key under which a direct shading in this dictionary is planned: the page's `referenceKey`, or the carrier's key. */
  readonly useScope: string;
  readonly page: boolean;
}

/** The font a graphics state shows text in, resolved: `id` tells fonts apart for keys, and a Type 3 font also carries what showing its glyphs reads. */
interface ShownFont {
  readonly id: string;
  /** `id` as a small integer, which keys contain in its place. */
  readonly uid: number;
  readonly type3?: ShownType3;
}

interface ShownType3 {
  readonly entries: PdfDictionaryEntries;
  readonly scope: Scope | undefined;
  readonly charProcs: PdfDictionaryEntries | undefined;
}

const OTHER_FONT: ShownFont = { id: 'other', uid: -1 };

interface Start {
  readonly state: ColorEntryState;
  readonly font: ShownFont;
  /** False for a carrier scanned from its own start for shading intents, whose start intent is that of content the scan does not know. */
  readonly intentKnown: boolean;
}

/** The start of page content, the default graphics state (ISO 32000-1:2008, 8.4.1, Table 52), which annotation appearance streams also start in, as the standard defines no start state of their own. */
const PAGE_START: Start = { state: DEFAULT_STATE, font: OTHER_FONT, intentKnown: true };

type StreamKind = 'page' | 'appearance' | 'form' | 'pattern' | 'glyph';

interface PageRoot {
  readonly index: number;
  readonly reference: PdfReference;
  readonly scope: Scope;
}

interface Invocation {
  readonly kind: StreamKind;
  /** `referenceKey` of the stream, or `page:<index>` for page contents. */
  readonly id: string;
  readonly reference: PdfReference | undefined;
  readonly stream: PdfStream | undefined;
  readonly scope: Scope;
  readonly ownResources: boolean;
  readonly start: Start;
  /** The start of the stream whose own Resources `scope` is, or of the page whose resources it is, which a pattern that `scope` defines starts in (ISO 32000-1:2008, 8.7.2 and 8.7.3.1). */
  readonly owner: Start;
  readonly page: PageRoot;
  /** Reached from a carrier that nothing paints, which keeps the conversion that converts it on its own. */
  readonly fallback: boolean;
  /** What the scan follows from the content: everything it paints, only the forms it paints, or nothing, as for carriers that nothing paints. */
  readonly follow: 'all' | 'forms' | 'none';
}

/** A name whose value conversion reads, with `slot`, a small integer for its kind and name, which keys contain in place of the name. */
type Read = (NameRead | GeneratedRead) & { readonly slot: number };

/** The names of a category that the names conversion adds to it must differ from. */
type GeneratedRead = { readonly kind: 'overprint-names' } | { readonly kind: 'image-names' };

type Intern = (text: string) => number;

/** A name that content looks up in a category of its resources, with `slot`, a small integer for the category and the name. */
interface Lookup {
  readonly category: Uint8Array;
  readonly name: Uint8Array;
  readonly slot: number;
}

/** The text of the value a read takes in a resource dictionary, and the steps resolving it reads. */
interface ResolvedValue {
  readonly text: string;
  readonly steps: number;
}

interface Facts {
  /** A small integer for the stream and the way it is read, which keys contain in their place. */
  readonly id: number;
  readonly encoded: number;
  readonly decoded: number;
  readonly reads: ReadonlyArray<Read>;
  /** The names its Do and Tf operators select, whose value is whether each is an image mask and which Type 3 font each is, which conversion reads only under overprint mode 1. */
  readonly masks: ReadonlyArray<Read>;
  /** Whether it shows text, which can be in the font it starts with. */
  readonly shows: boolean;
  /** Whether an ri operator selects a rendering intent. */
  readonly selectsIntent: boolean;
  /** In plan mode, the uses it makes of the colours it starts with, without the intents that its operators select and the fonts that its graphics states do. */
  readonly startUses: ReadonlyArray<StartUse>;
  /** In plan mode, every name its operators look up in its resources, which Resources written for it from its scope must hold as that scope does. */
  readonly lookups: ReadonlyArray<Lookup>;
  bytes: StreamBytes | undefined;
  reached: boolean;
  /** The values of its lookups were computed for a reach, so computing them for another is charged. */
  footprinted: boolean;
}

interface Interpretation {
  readonly id: number;
  readonly uses: ContentUses;
  /** The state the content was interpreted starting in, which holds of the state each invocation starts in what conversion depends on, but for the font: a use that holds the font of this one shows the font each invocation starts with. */
  readonly start: ColorEntryState;
  readonly output: Conversion | undefined;
  /** A site's children depend on the font the content starts with. */
  readonly needsFont: boolean;
  /** Its conversion depends on names of the page, which glyphs of its text or forms they draw look up, and so serves only the pages that give them the same values. */
  readonly readsPage: boolean;
  /** Its sites have been resolved once, so resolving them again, in another scope or for another page, is charged. */
  entered: boolean;
}

interface Reach {
  /** Its position in the scan's list of reaches. */
  readonly index: number;
  readonly invocation: Invocation;
  readonly interpretation: Interpretation;
  /** The forms the content's Do operators paint, from its first visit. */
  readonly dos: Array<{ readonly use: FormUse; readonly child: Reach }>;
  /** The tiling patterns without Resources of their own that its content paints, and in content that nothing paints the forms without them, which look their names up in its scope and so in Resources written for it, from its first visit. */
  readonly inheriting: Array<Reach>;
  /** The coloured tiling patterns its content paints with, by the name, in hexadecimal, that selects each, from its first visit. */
  readonly patterns: Array<{ readonly name: string; readonly child: Reach }>;
  /** As `PaintScan.footprint` computed it. */
  footprint: number | undefined;
  /** The page bindings it was visited for, as `binding` gives them. */
  readonly pages: Set<number>;
  pageDependent: boolean;
  complete: boolean;
  /** Its sites have been resolved once. */
  visited: boolean;
  /** Whether what it paints paints with the fill or the stroke colour it starts with, for each page binding it was visited for, as `binding` gives them: what a page-dependent reach paints can differ between pages. */
  readonly paints: Map<number, Paints>;
  /** How many levels of content nest below it, for each page binding it was visited for. */
  readonly heights: Map<number, number>;
  /** For a page-dependent reach, the reach of the same conversion visited for each further page binding, as `bound` gives it. */
  readonly bound: Map<number, Reach>;
}

/** A reach that a visit meets, and whether the visit made it. */
interface Reached {
  readonly reach: Reach;
  readonly fresh: boolean;
}

const NO_PAINT: Paints = { fill: false, stroke: false };
const BOTH_PAINT: Paints = { fill: true, stroke: true };

type Edge = 'root' | 'do' | 'pattern' | 'glyph';

interface Child {
  readonly invocation: Invocation;
  readonly edge: Edge;
  readonly use?: FormUse | undefined;
  /** For a pattern, the name the content selects it by. */
  readonly name?: Uint8Array | undefined;
  /** The Do or text-showing operator of the content that paints it, by its index among the content's form uses followed by its text uses. */
  readonly site?: number | undefined;
}

interface Frame {
  readonly reach: Reach;
  readonly invocation: Invocation;
  readonly edge: Edge;
  readonly first: boolean;
  readonly children: Array<Child>;
  next: number;
  readonly depth: number;
  /** Its site in the content of the frame below it. */
  readonly site: number | undefined;
  /** For each Do or text-showing operator of the content, whether what it paints paints with the colours in force there. */
  readonly sitePaints: Array<Paints | undefined>;
  /** Its sites were resolved before, so resolving any of them again is charged. */
  readonly charged: boolean;
  /** The patterns that its sites paint with have been followed. */
  deferred: boolean;
  /** How many levels of content nest below it, as far as the visit has found. */
  below: number;
}

type Mode = 'plan' | 'intents';

/** What the walk for carriers that nothing paints goes through next: a resource dictionary, with the key it is gone through once under, the holder of one, or a font. */
type WalkItem =
  | { readonly kind: 'resources'; readonly key: string | undefined; readonly value: PdfDirectObject }
  | { readonly kind: 'owner' | 'font'; readonly value: PdfDirectObject | undefined };

/** Where resolving sites puts the children it finds, and what it charges for the work. */
interface Sink {
  readonly children: Array<Child>;
  readonly charge: (steps: number) => void;
  /** What the Do and text-showing operators whose paint the resolving decides paint with, by site. */
  readonly paints: Array<Paints | undefined>;
  /** Whether what one of them paints was found in the resources of the page, which another page can give other values, as a d1 glyph of a font without Resources finds its XObjects. */
  pageDependent: boolean;
}

/** What a d1 glyph paints with the colours of the text that shows it, and whether it looks a name up in the resources of the page. */
interface StencilPaint extends Paints {
  readonly readsPage: boolean;
}

const BOTH_STENCIL: StencilPaint = { ...BOTH_PAINT, readsPage: false };

/** What `stencil` finds: what a d1 glyph paints, and whether a form it paints looks a name up in the resources of the page. */
interface Stencil {
  readonly paint: StencilPaint;
  readonly nested: boolean;
}

/** A d1 glyph, or a form that it paints, whose names `stencil` is resolving: `below` tells whether a form it paints looks a name up in the resources of the page. */
interface StencilNode {
  readonly id: string | undefined;
  readonly names: ReadonlyArray<Uint8Array>;
  readonly forms: PdfDictionaryEntries | undefined;
  next: number;
  fill: boolean;
  stroke: boolean;
  readonly readsPage: boolean;
  below: boolean;
}

const addStencil = (node: StencilNode, paint: StencilPaint): void => {
  node.fill ||= paint.fill;
  node.stroke ||= paint.stroke;
  node.below ||= paint.readsPage;
};

const stencilPaint = (node: StencilNode): StencilPaint => ({ fill: node.fill, stroke: node.stroke, readsPage: node.readsPage || node.below });

/** Whether what a d1 glyph paints, as `paint` gives it, in content with scope `content` on a page with resources `page` can differ between pages: it looks a name up in the page's resources, which are not the content's own. */
const pageStencil = (paint: StencilPaint, page: Scope, content: Scope): boolean => paint.readsPage && page.uid !== content.uid;

/** The rendering intents under which content paints with the fill and with the stroke colour it starts with, undefined for the intent it starts with. */
interface StartIntents {
  readonly fill: ReadonlySet<RenderingIntent | undefined>;
  readonly stroke: ReadonlySet<RenderingIntent | undefined>;
  /** Whether a form that it draws or a glyph that it shows looks names up in the resources of the page, which another page can give other values. */
  readonly readsPage: boolean;
}

/** A form or glyph whose uses of the colours it starts with `startIntents` is following. */
interface IntentNode {
  readonly invocation: Invocation;
  /** The use that the content below it on the stack makes of it. */
  readonly use: StartUse | undefined;
  readonly uses: ReadonlyArray<StartUse>;
  /** The XObject category that the names it draws are looked up in. */
  readonly objects: PdfDictionaryEntries | undefined;
  next: number;
  /** The forms that its uses before `next` draw and the glyphs that they show, still to be followed. */
  readonly drawn: Array<{ readonly use: StartUse; readonly invocation: Invocation }>;
  readonly intents: { readonly fill: Set<RenderingIntent | undefined>; readonly stroke: Set<RenderingIntent | undefined> };
  readsPage: boolean;
}

/** What content that paints with both colours under no intent of its own makes of them. */
const OWN_INTENT: StartIntents = { fill: new Set([undefined]), stroke: new Set([undefined]), readsPage: false };

/** `found` for a glyph, which keeps the colours it starts with as they are where the text is shown, whatever intent it selects. */
const inOneIntent = ({ fill, stroke, readsPage }: StartIntents): StartIntents => ({
  fill: fill.size === 0 ? fill : OWN_INTENT.fill,
  stroke: stroke.size === 0 ? stroke : OWN_INTENT.stroke,
  readsPage,
});

/** Gives `node` the intents that `found` tells what its use `use` draws paints with, which starts with the intent in force there. */
const joinIntents = (node: IntentNode | undefined, use: StartUse | undefined, found: StartIntents): void => {
  if (node === undefined || use === undefined) {
    return;
  }
  node.readsPage ||= found.readsPage;
  for (const channel of ['fill', 'stroke'] as const) {
    for (const intent of use[channel] ? found[channel] : []) {
      node.intents[channel].add(intent ?? use.intent);
    }
  }
};

/** Gives `node` what its use `use` paints itself, of which `paints` tells whether it takes the fill and the stroke colour. */
const joinPaints = (node: IntentNode, use: StartUse, paints: Paints): void => {
  joinIntents(node, { ...use, fill: use.fill && paints.fill, stroke: use.stroke && paints.stroke }, OWN_INTENT);
};

// A form without Resources that nothing paints looks its names up in the content that draws it, and one that is painted in the page's resources; what text paints that a form or glyph shows before it selects a rendering mode and font depends on those it starts with.
const intentsKey = ({ kind, id, scope, fallback, start }: Invocation): string =>
  `${id}|${kind === 'glyph' ? 'glyph' : ''}|${String(scope.uid)}|${fallback ? 'fallback' : ''}|${String(start.state.textRenderMode)}|${String(start.font.uid)}`;

/** Whether text with the character codes `codes` can paint anything in the text rendering mode `mode`: mode 3 is the only one that "shall have any effect on text displayed in a Type 3 font" (ISO 32000-1:2008, 9.3.6), and it paints no glyph of any font, nor does text without a code (9.4.3). */
const paintsText = (mode: number, codes: Uint8Array): boolean => mode !== 3 && codes.some(byte => byte !== 0);

const isPattern = (color: SiteColor): color is Uint8Array => color !== undefined && color !== 'inherited';

const addPaints = (frame: Frame | undefined, site: number | undefined, paints: Paints | undefined): void => {
  if (frame === undefined || site === undefined || paints === undefined) {
    return;
  }
  const known = frame.sitePaints[site] ?? NO_PAINT;
  frame.sitePaints[site] = { fill: known.fill || paints.fill, stroke: known.stroke || paints.stroke };
};

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-operator');
};

/** The decoded data of `stream` with its Filter and DecodeParms looked up through `lookUp`, or the reason it cannot be decoded. */
const decoded = (
  internals: DocumentInternals,
  stream: PdfStream,
  lookUp: (value: PdfDirectObject | undefined) => PdfObject | undefined,
): StreamBytes | string => {
  try {
    return decodeStreamBytes(stream, {
      maxDecodedBytes: internals.maxDecodedBytes,
      meter: currentMeter(),
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; reading the data reports what it lacks.
      },
      deref: value => lookUp(value),
    });
  } catch (error) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return error.message;
    }
    throw error;
  }
};

const BLANK_CONTENT = new Uint8Array(4096).fill(0x20);

// Page discovery reads inline-image parameters under the document's limit; the colour rewrite uses its own limit for the operations that remain.
const pageDiscoveryContent = (data: StreamBytes, maxNesting: number): StreamBytes => {
  if (maxNesting === REWRITE_MAX_NESTING) {
    return data;
  }
  const view = byteView(data);
  const nextB = (start: number): number => (SpanView.is(view) ? view.indexOf(0x42, start, view.length) : view.indexOf(0x42, start));
  let mayHoldImage = false;
  for (let index = nextB(0); index >= 0 && !mayHoldImage; index = nextB(index + 1)) {
    mayHoldImage = byteAt(view, index + 1) === 0x49;
  }
  if (!mayHoldImage) {
    return data;
  }
  const parts: Array<Uint8Array> = [];
  let start = 0;
  for (const operation of readContentByteSpans(data, maxNesting)) {
    if (maxNesting < REWRITE_MAX_NESTING || operation.inlineImage === undefined) {
      continue;
    }
    for (const span of streamSpans(byteRange(view, start, operation.start))) {
      if (span.length > 0) {
        parts.push(span);
      }
    }
    // Reuse white space of the same length so later Do operators keep their offsets.
    for (let length = operation.end - operation.start; length > 0; length -= BLANK_CONTENT.length) {
      parts.push(length >= BLANK_CONTENT.length ? BLANK_CONTENT : BLANK_CONTENT.subarray(0, length));
    }
    start = operation.end;
  }
  if (start === 0) {
    return data;
  }
  if (start < view.length) {
    for (const span of streamSpans(byteRange(view, start, view.length))) {
      parts.push(span);
    }
  }
  return streamBytesFromSpans(parts, view.length);
};

const addReads = (reads: Map<string, Read>, intern: Intern, found: ReadonlyArray<NameRead | GeneratedRead>): void => {
  for (const read of found) {
    const text = read.kind === 'overprint-names' || read.kind === 'image-names' ? read.kind : readKey(read);
    if (!reads.has(text)) {
      reads.set(text, { ...read, slot: intern(text) });
    }
  }
};

/** What tells the lookup of `name` in `category` from every other. */
const lookupText = (category: Uint8Array, name: Uint8Array): string => `lookup ${latin1(category)} ${hex(name)}`;

const lookupAdd = (lookups: Map<string, Lookup>, intern: Intern, category: Uint8Array, value: ContentOperand | undefined): void => {
  if (value?.kind !== 'name') {
    return;
  }
  const text = lookupText(category, value.bytes);
  if (!lookups.has(text)) {
    lookups.set(text, { category, name: value.bytes, slot: intern(text) });
  }
};

interface StreamReads {
  readonly shows: boolean;
  readonly selectsIntent: boolean;
  readonly startUses: ReadonlyArray<StartUse>;
  readonly reads: Array<Read>;
  readonly masks: Array<Read>;
  readonly lookups: Array<Lookup>;
}

/**
 * The names whose values in its scope a stream's conversion depends on, taken from the operators that resolve them: the colour spaces cs, CS and inline images name, DefaultRGB where content reaches DeviceRGB, the graphics states gs selects, and, for content whose conversion adds overprint states or image XObjects, the names those take.
 * Names that Do, Tf, scn, SCN and sh select are not reads, because they select what the content paints rather than how it converts, and names in other operands are not read at all; the names that Do and Tf select are given apart, because under overprint mode 1 an image mask, which paints with the nonstroking colour, is converted as a path is, and what text in a Type 3 font paints depends on its glyphs.
 * In plan mode it also gives every name the operators look up in the stream's resources, those reads and the names Do, Tf, scn, SCN, sh, BDC and DP look up (ISO 32000-1:2008, Table 33), which Resources written for the stream from its scope must hold.
 */
const readsOf = (bytes: StreamBytes, config: { mode: Mode; kind: StreamKind; maxNesting: number; intern: Intern }): StreamReads => {
  const { mode, kind, maxNesting, intern } = config;
  const reads = new Map<string, Read>();
  const masks = new Map<string, Read>();
  const lookups = new Map<string, Lookup>();
  let shows = false;
  let selectsIntent = false;
  const startUses = new StartUses();
  let started = BOTH_PAINT;
  let text = STARTED_TEXT;
  const saved: Array<{ readonly started: Paints; readonly text: StartText }> = [];
  for (const operation of readContentByteSpans(bytes, maxNesting)) {
    const { operator, operands } = operation;
    const [operand] = operands;
    if (operator === 'gs' && operand?.kind === 'name') {
      addReads(reads, intern, [{ kind: 'state', name: operand.bytes }]);
    }
    if (mode === 'intents') {
      continue;
    }
    shows ||= TEXT_SHOW.has(operator);
    selectsIntent ||= operator === 'ri';
    if (operator === 'q') {
      saved.push({ started, text });
    } else if (operator === 'Q') {
      ({ started, text } = saved.pop() ?? { started, text });
    } else if (operator === 'Tf' || operator === 'Tr') {
      text = textAfter(text, operation);
    } else if (COLOR_OPERATORS.has(operator)) {
      started = operator === operator.toUpperCase() ? { ...started, stroke: false } : { ...started, fill: false };
    } else {
      noteStartUse(startUses, operation, { started, intent: undefined, text });
    }
    if (operator === 'Do') {
      lookupAdd(lookups, intern, XOBJECT, operand);
      if (operand?.kind === 'name') {
        addReads(masks, intern, [{ kind: 'image-mask', name: operand.bytes }]);
      }
    } else if (operator === 'Tf') {
      lookupAdd(lookups, intern, FONT, operand);
      if (operand?.kind === 'name') {
        addReads(masks, intern, [{ kind: 'type3-font', name: operand.bytes }]);
      }
    } else if (operator === 'sh') {
      lookupAdd(lookups, intern, SHADING, operand);
    } else if (operator === 'scn' || operator === 'SCN') {
      lookupAdd(lookups, intern, PATTERN, operands.at(-1));
    } else if (operator === 'BDC' || operator === 'DP') {
      // ISO 32000-1:2008, 14.6.2: the property list operand of BDC and DP is a dictionary or the name of one in the Properties subdictionary.
      lookupAdd(lookups, intern, PROPERTIES, operands[1]);
    }
    if ((operator === 'cs' || operator === 'CS') && operand?.kind === 'name') {
      addReads(reads, intern, spaceReads(operand, true));
    } else if (operator === 'rg' || operator === 'RG') {
      addReads(reads, intern, [{ kind: 'default-rgb' }]);
    } else if (operator === 'BI' && operation.inlineImage !== undefined) {
      // ISO 32000-1:2008, 8.9.7, Table 93: an inline image names its colour space by CS or ColorSpace, and converting one in RGB or in an Indexed space over RGB reads DefaultRGB.
      const space = inlineImageParameters(directValues(operation.inlineImage.parameters)).get('ColorSpace');
      addReads(reads, intern, [{ kind: 'default-rgb' }, { kind: 'image-names' }, ...spaceReads(space, false)]);
    }
  }
  if (mode === 'plan' && kind !== 'page' && kind !== 'glyph') {
    addReads(reads, intern, [{ kind: 'overprint-names' }]);
  }
  for (const read of mode === 'plan' ? reads.values() : []) {
    if (read.kind === 'space' || read.kind === 'image-space') {
      lookupAdd(lookups, intern, COLOR_SPACE, { kind: 'name', bytes: read.name });
    } else if (read.kind === 'default-rgb') {
      lookupAdd(lookups, intern, COLOR_SPACE, { kind: 'name', bytes: DEFAULT_RGB });
    } else if (read.kind === 'state') {
      lookupAdd(lookups, intern, EXT_G_STATE, { kind: 'name', bytes: read.name });
    }
  }
  return { reads: [...reads.values()], masks: [...masks.values()], lookups: [...lookups.values()], shows, selectsIntent, startUses: startUses.list() };
};

const colorKey = (color: ConvertedColor | undefined): string => (color === undefined ? '' : `${color.components.join(' ')} ${color.operator}`);

/** A colour that content which starts with it can give again, which one of an uncoloured pattern, whose name the resources of the content that set it hold, is not. */
const carriedColor = (color: ConvertedColor | undefined): ConvertedColor | undefined => (color?.operator.startsWith('/') === true ? undefined : color);

/** The parts of a start state that conversion of a stream reads, as text whose colour spaces are the small integers `spaceId` gives them. */
const startKey = (start: Start, mode: Mode, options: RewriteColorOptions, spaceId: (space: SourceSpace) => number): string => {
  const { state } = start;
  // ISO 32000-1:2008, 9.3.6: only rendering mode 3 changes how a Type 3 font paints, and the other modes matter to conversion only through whether text fills or strokes.
  const mode3 = state.textRenderMode === 3;
  const fills = TEXT_FILL.has(state.textRenderMode);
  const strokes = TEXT_STROKE.has(state.textRenderMode);
  if (mode === 'intents') {
    // Whether text fills or strokes decides whether it paints with the pattern a colour selects.
    return `${start.intentKnown ? state.intent : '?'}|${String(mode3)}|${String(fills)}|${String(strokes)}`;
  }
  const intent = options.intent === undefined || options.intent === 'document' ? state.intent : '';
  return [
    spaceId(state.fill),
    spaceId(state.stroke),
    intent,
    state.fillOverprint,
    state.strokeOverprint,
    state.overprintMode === 1,
    state.modeReplaced,
    state.fillConvertedZero,
    state.strokeConvertedZero,
    fills,
    strokes,
    mode3,
  ].join('|');
};

// ISO 32000-1:2008, 7.8.3: the resources of a form without Resources "shall be inherited from the resource dictionary of the page on which they are used", whatever Resources the content that paints it has or is given, while a carrier that nothing paints keeps the conversion it had before painted content was followed, in which such a form looks its names up in the resources of the content that paints it.
const looksUpInPage = (invocation: Invocation): boolean => invocation.kind === 'form' && !invocation.ownResources && !invocation.fallback;

// A glyph procedure is read as a glyph, which only d0 content paints, and converted with fixed overprint state names, while the same stream painted as a form or pattern is read as content of its own, so the two are kept apart.
const factsKey = (invocation: Invocation): string => `${invocation.id}\u0001${invocation.kind === 'glyph' ? 'glyph' : 'content'}`;

const integerIs = (value: PdfObject | undefined, expected: number): boolean => value?.kind === 'integer' && value.value === expected;

const entriesOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

const nameIs = (value: PdfObject | undefined, text: string): boolean => value?.kind === 'name' && latin1(value.bytes) === text;

const nameBytes = (value: PdfObject | undefined): Uint8Array => (value?.kind === 'name' ? value.bytes : new Uint8Array());

const identityText = (value: PdfReference): string => `R${String(value.objectNumber)}.${String(value.generation)}`;

// The subtypes of external objects that the passes convert by identity: forms and PostScript XObjects.
const IDENTITY_XOBJECTS = new Set(['Form', 'PS']);

/** What `PaintScan.entryValue` finds for an entry. */
interface EntryValue {
  readonly id: number;
  /** It is an image whose samples the intent at the Do that paints it converts. */
  readonly image: boolean;
}

/** An array, dictionary or stream that `canonical` is walking: the values it holds with the label each takes in its text, the tokens of those walked so far, and what its small integer is kept under. */
interface ValueFrame {
  readonly parts: ReadonlyArray<readonly [string, PdfDirectObject]>;
  readonly steps: number;
  readonly head: string;
  readonly tail: string;
  /** Whether the references it holds stand for the content of what they name. */
  readonly content: boolean;
  /** Its own label in the text of the value that holds it. */
  readonly label: string;
  readonly memo: { readonly kind: 'object'; readonly key: string } | { readonly kind: 'direct'; readonly value: object };
  readonly tokens: Array<string>;
  next: number;
}

interface Parts {
  readonly parts: ReadonlyArray<readonly [string, PdfDirectObject]>;
  /** One for each value it holds and one for each byte of its keys. */
  readonly steps: number;
}

/** The entries of a dictionary in the order of their keys, each labelled with its key in hexadecimal. */
const entryParts = (entries: PdfDictionaryEntries): Parts => {
  let steps = 0;
  const parts = [...entries.entries()].map(([key, item]) => {
    steps += 1 + key.length;
    return [`${hex(key)}=`, item] as const;
  });
  return { parts: parts.toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)), steps };
};

const compositeParts = (
  value: { readonly kind: 'array'; readonly items: ReadonlyArray<PdfDirectObject> } | { readonly kind: 'dictionary'; readonly entries: PdfDictionaryEntries },
): Parts & { readonly head: string; readonly tail: string } =>
  value.kind === 'array'
    ? { parts: value.items.map(item => ['', item] as const), steps: value.items.length, head: '[', tail: ']' }
    : { ...entryParts(value.entries), head: '<', tail: '>' };

class PaintScan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  readonly mode: Mode;
  readonly budget: WorkBudget;
  readonly cache: SpaceCache;
  readonly intents: ShadingIntents = { indirect: new Map(), direct: new Map(), patterns: new Map(), directPatterns: new Map() };
  readonly reaches: Array<Reach> = [];
  readonly pageReaches: Array<Reach> = [];
  readonly painted = new Set<string>();
  private readonly fallbacks = new Set<string>();
  /** Glyph procedures that do not start with d0, by `referenceKey`, with what their shapes paint. */
  private readonly shapes = new Map<string, Shape>();
  /** What each such procedure paints in each XObject category its Do operators look their names up in, by `referenceKey` and category, and also by the page's category when a form it paints looks a name up there. */
  private readonly shapePaints = new Map<string, StencilPaint>();
  /** The procedures whose Do operators have looked their names up in some XObject category. */
  private readonly shapesResolved = new Set<string>();
  /** The shape of each form that a d1 glyph paints, by `referenceKey`, or undefined for one that cannot be read. */
  private readonly formShapes = new Map<string, Shape | undefined>();
  /** What each such form paints with the colours of the text, by `referenceKey`, and also by the page's XObject category when it looks a name up there. */
  private readonly formPaints = new Map<string, StencilPaint>();
  /** The forms whose names `stencil` has looked up. */
  private readonly formsResolved = new Set<string>();
  private readonly objects = new Map<string, PdfObject | undefined>();
  private readonly facts = new Map<string, Facts | undefined>();
  /** What `startIntents` found for each form in each scope, by `intentsKey`, and also by the page's scope where a form it draws looks its names up there. */
  private readonly formIntents = new Map<string, StartIntents>();
  /** The uses that content which selects rendering intents, or fonts by a graphics state, makes of the colours it starts with, by its facts and what its graphics states select. */
  private readonly intentUses = new Map<string, ReadonlyArray<StartUse>>();
  /** The interpretations of streams, by what their conversion depends on beside names of the page. */
  private readonly interpretations = new Map<string, NameMemo<Interpretation>>();
  private readonly keptGlyphs: KeptGlyphs = new WeakMap();
  private readonly reachKeys = new Map<string, Reach>();
  /** The value each read takes in each category, as the small integer of its text. */
  private readonly values = new Map<string, number>();
  /** The entry each lookup names in each category, as the small integer of its text, and whether it is an image whose samples are converted with the intent at the Do that paints it. */
  private readonly entryValues = new Map<string, EntryValue>();
  /** For each interpretation, the intents in force at the Do operators of each name, in hexadecimal. */
  private readonly doIntents = new WeakMap<Interpretation, ReadonlyMap<string, string>>();
  /** The token of each indirect object that `canonical` walked by content, by `referenceKey`. */
  private readonly objectValues = new Map<string, string>();
  /** The small integer of the canonical text of each direct array or dictionary that `canonical` walked, by content and without it, by the array or by the dictionary's entries. */
  private readonly directValues = { content: new WeakMap<object, number>(), identity: new WeakMap<object, number>() };
  /** Stream data by digest and length, each with the small integer that equal data shares. */
  private readonly data = new Map<string, Array<{ readonly bytes: StreamBytes; readonly id: number }>>();
  /** The small integer of each stream's data that `dataId` found, by the data. */
  private readonly dataIds = new WeakMap<StreamBytes, number>();
  /** The reads whose value has been resolved in some resource dictionary. */
  private readonly resolvedSlots = new Set<number>();
  /** The lookups whose image or shading has taken its colour space in some resource dictionary. */
  private readonly resolvedSpaces = new Set<number>();
  /** The small integer of each text that keys contain, so that a key holds an integer in place of a resolved value, a colour space or an identity however long their text is. */
  private readonly ids = new Map<string, number>();
  private readonly spaceIds = new WeakMap<SourceSpace, number>();
  private readonly fonts = new Map<string, ShownFont>();
  private readonly glyphNames = new Map<number, EncodingTable>();
  private readonly shadingKeys = new Map<string, string>();
  /** The glyph procedure each code of a font names, by font, or null for a code that names none. */
  private readonly glyphs = new Map<number, Array<PdfReference | null>>();
  private readonly shownGlyphs = new Map<string, ReadonlyArray<PdfReference>>();
  private readonly walked = new Set<PdfObject>();
  /** The Type 3 fonts whose glyphs have been given fallback roots: indirect ones by `referenceKey`, direct ones by their dictionary. */
  private readonly walkedFonts = new Set<string>();
  private readonly walkedDirectFonts = new WeakSet<PdfDictionaryEntries>();
  private readonly outputs = new Map<string, Array<{ readonly bytes: StreamBytes; readonly id: number }>>();
  private readonly fallbackScopes = new WeakMap<PdfDictionaryEntries, string>();
  /** What the walk for carriers that nothing paints has gone through, which every page shares. */
  private readonly walkedKeys = new Set<string>();
  private readonly overprintNames = new Map<string, OverprintSearch>();
  private readonly imageNames = new Map<string, InlineNameIndex>();
  /** The next of the numbers that stream data, interpretations, planned outputs and fallback scopes are told apart by. */
  private nextNumber = 0;
  private readonly inherited: ReadonlySet<string>;
  private readonly patternSpace: PdfName | undefined;
  phase: 'painted' | 'fallback' = 'painted';

  constructor(
    document: LoadedDocument,
    internals: DocumentInternals,
    run: {
      readonly options: RewriteColorOptions;
      readonly mode: Mode;
      readonly budget: WorkBudget;
      readonly cache: SpaceCache;
      readonly inherited?: ReadonlySet<string> | undefined;
      readonly patternSpace?: PdfName | undefined;
    },
  ) {
    this.document = document;
    this.internals = internals;
    this.options = run.options;
    this.mode = run.mode;
    this.budget = run.budget;
    this.cache = run.cache;
    this.inherited = run.inherited ?? new Set();
    this.patternSpace = run.patternSpace;
  }

  intern(text: string): number {
    let id = this.ids.get(text);
    if (id === undefined) {
      id = this.ids.size;
      this.ids.set(text, id);
    }
    return id;
  }

  private spaceId(space: SourceSpace): number {
    let id = this.spaceIds.get(space);
    if (id === undefined) {
      id = this.intern(`space ${spaceKey(space, this.cache)}`);
      this.spaceIds.set(space, id);
    }
    return id;
  }

  /** The scope of resources `entries` with identity `id`, which the page or carrier `holder` holds, in the dictionary that `dictionary` identifies. */
  scope(entries: PdfDictionaryEntries, place: { id: string; dictionary: string; holder: string; useScope: string; page: boolean }): Scope {
    const { id, dictionary, holder, useScope, page } = place;
    return { entries, id, uid: this.intern(`scope ${id}`), dictionary: this.intern(`dictionary ${dictionary}`), holder, useScope, page };
  }

  /** The scope of resources that `key`, a carrier key, holds, which `value` names when it refers to them. */
  ownScope(entries: PdfDictionaryEntries, key: string, value?: PdfDirectObject): Scope {
    return this.scope(entries, {
      id: key,
      dictionary: value?.kind === 'reference' ? `ref ${referenceKey(value)}` : key,
      holder: key,
      useScope: key,
      page: false,
    });
  }

  /** The scope of the Resources entry `value` of the carrier with key `key`, or undefined when it names no dictionary. */
  private resourcesScope(value: PdfDirectObject | undefined, key: string): Scope | undefined {
    const entries = this.dictionary(value);
    return entries === undefined ? undefined : this.ownScope(entries, key, value);
  }

  /** `value`, or the object it refers to, looked up once for the scan, because the parsed object cache parses an object too large for it again on each lookup. */
  lookUp(value: PdfDirectObject | undefined): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value;
    }
    const key = referenceKey(value);
    if (this.objects.has(key)) {
      return this.objects.get(key);
    }
    const object = this.internals.objects.deref(value);
    this.objects.set(key, object);
    return object;
  }

  private dictionary(value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined {
    const found = this.lookUp(value);
    return found?.kind === 'dictionary' ? found.entries : undefined;
  }

  /** The text of a category of `scope` that identifies it wherever it is named. */
  private categoryId(scope: Scope, key: Uint8Array): string {
    const value = scope.entries.get(key);
    return value?.kind === 'reference' ? `ref ${referenceKey(value)}` : `${String(scope.dictionary)} ${latin1(key)}`;
  }

  /**
   * The small integer of the canonical text of the entry that `lookup` names in `scope`, found once for each category, and for an XObject, shading or pattern once for each pair of that category and the ColorSpace category.
   * Colour spaces, graphics states, images, fonts other than Type 3 fonts, forms, shadings and patterns are compared by content: they paint alike wherever equal ones are named, as the later passes convert an image from its content, the colour space its ColorSpace entry takes in the dictionary that names it (ISO 32000-1:2008, 8.6.5.6) and the intent at the Do that paints it, which `footprint` adds, convert a shading, also one that a shading pattern names, from its content and the colour space its ColorSpace entry takes in the dictionary that names it, which is added for them, no pass converts a font other than a Type 3 font, and a form or tiling pattern converts from its content where it is painted, in its own Resources or, without them, where its names resolve, which the plan compares where it decides to write Resources from one scope for several.
   * Type 3 fonts and PostScript XObjects are compared as references, because a pass converts a Type 3 glyph by the text that shows it, and so are property lists, whose identity means something itself, as that of an optional content group does.
   */
  private entryValue(scope: Scope, lookup: Lookup): EntryValue {
    const xobject = sameBytes(lookup.category, XOBJECT);
    const spaced = xobject || sameBytes(lookup.category, SHADING) || sameBytes(lookup.category, PATTERN);
    const key = `${this.categoryId(scope, lookup.category)}|${spaced ? this.categoryId(scope, COLOR_SPACE) : ''}|${String(lookup.slot)}`;
    let value = this.entryValues.get(key);
    if (value === undefined) {
      const entry = this.dictionary(scope.entries.get(lookup.category))?.get(lookup.name);
      const image = xobject ? this.paintedImage(entry, scope) : undefined;
      const painted = xobject ? image : spaced ? this.paintedShading(entry, scope) : undefined;
      // An image or shading named again in another resource dictionary takes its colour space there again, which costs what resolving it reads.
      if (painted !== undefined && this.resolvedSpaces.has(lookup.slot)) {
        this.budget.charge(painted.steps);
      }
      if (painted !== undefined) {
        this.resolvedSpaces.add(lookup.slot);
      }
      const named = this.lookUp(entry);
      const form = xobject && named?.kind === 'stream' && nameIs(this.lookUp(named.dictionary.get(SUBTYPE)), 'Form') ? named : undefined;
      let text = entry === undefined ? '-' : this.canonical(entry, !sameBytes(lookup.category, PROPERTIES));
      if (form !== undefined) {
        // A form is compared by its dictionary and data, though a reference to one that a value holds stands for its identity.
        text = `F${this.canonical({ kind: 'dictionary', entries: form.dictionary }, true)}|${String(this.dataId(form.data))}`;
      }
      value = {
        id: this.intern(`entry ${text}|${painted?.space ?? ''}`),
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
      lookUp: object => this.lookUp(object),
    });
  }

  /**
   * For a shading that `entry` names, or a shading pattern that names one, the text of the colour space its ColorSpace entry takes in `scope` with the steps of resolving it, as `spaceSteps` counts them, which reads the DefaultRGB of `scope` only where it reaches DeviceRGB (ISO 32000-1:2008, 8.6.5.6); undefined for anything else.
   * ISO 32000-1:2008, Table 76: a shading pattern (PatternType 2) names its shading in its Shading entry; Table 78: a shading dictionary has a ShadingType and a ColorSpace.
   */
  private paintedShading(entry: PdfDirectObject | undefined, scope: Scope): { readonly space: string; readonly steps: number } | undefined {
    const named = entriesOf(this.lookUp(entry));
    const shading = integerIs(this.lookUp(named?.get(PATTERN_TYPE)), 2) ? entriesOf(this.lookUp(named?.get(SHADING))) : named;
    if (shading === undefined || this.lookUp(shading.get(SHADING_TYPE))?.kind !== 'integer') {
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
    const image = this.lookUp(entry);
    if (image?.kind !== 'stream' || !nameIs(this.lookUp(image.dictionary.get(SUBTYPE)), 'Image')) {
      return undefined;
    }
    const mask = this.lookUp(image.dictionary.get(IMAGE_MASK));
    const color = image.dictionary.get(COLOR_SPACE);
    if ((mask?.kind === 'boolean' && mask.value) || color === undefined) {
      return { space: '', steps: 0, intent: false };
    }
    const intent = image.dictionary.get(INTENT) === undefined;
    try {
      const space = this.definitionIn(scope, color);
      // The image pass converts the samples of an RGB or calibrated gray image, and keeps those of one in any other space and of a DCT or JPX image unless it transcodes them, while the Indexed and spot passes convert the lookup or tint transform of an image over either.
      const compressed = this.filterNames(image.dictionary.get(FILTER)).some(name => name === 'DCTDecode' || name === 'JPXDecode');
      const converted = convertsDefinition(space) || (convertsSamples(space) && (!compressed || this.options.compressedRgbImages === 'transcode'));
      return { space: spaceKey(space, this.cache), steps: spaceSteps(space), intent: intent && converted };
    } catch (error) {
      // The image pass raises the same error for the image in this dictionary.
      if (error instanceof Error && !mustPropagate(error)) {
        return { space: `!${error.name} ${error.message}`, steps: 1, intent };
      }
      throw error;
    }
  }

  /** The names of the filters that `value`, a stream's Filter entry, names. */
  private filterNames(value: PdfDirectObject | undefined): ReadonlyArray<string> {
    const filters = this.lookUp(value);
    const items = filters?.kind === 'array' ? filters.items : [value];
    return items.map(item => latin1(nameBytes(this.lookUp(item))));
  }

  /** The intents in force at the Do operators of `interpretation`, by name, found once for each interpretation; empty unless conversion takes intents from the content. */
  private intentsAtDo(interpretation: Interpretation): ReadonlyMap<string, string> {
    let known = this.doIntents.get(interpretation);
    if (known === undefined) {
      const intents = new Map<string, Set<string>>();
      if (this.options.intent === undefined || this.options.intent === 'document') {
        for (const use of interpretation.uses.formUses) {
          const name = hex(use.name);
          const set = intents.get(name) ?? new Set();
          set.add(use.entry.intent);
          intents.set(name, set);
        }
      }
      known = new Map([...intents].map(([name, set]) => [name, [...set].toSorted().join(',')]));
      this.doIntents.set(interpretation, known);
    }
    return known;
  }

  /** Whether `object`, which a reference names, is compared by its identity even by content: a Type 3 font or a form or PostScript XObject, which the passes convert by identity. */
  private comparedByIdentity(object: PdfObject | undefined): boolean {
    const subtype = latin1(nameBytes(this.lookUp(entriesOf(object)?.get(SUBTYPE))));
    return (object?.kind === 'dictionary' && subtype === 'Type3') || (object?.kind === 'stream' && IDENTITY_XOBJECTS.has(subtype));
  }

  /**
   * A short token that two values share only when they are equal: an array, dictionary or stream stands for the small integer of its canonical text, and a name or string for the small integer of its text, held directly or in an object of its own alike, so that a reference to one costs a token of the same size however long it is; in a canonical text every token starts with a character that tells its kind and holds no space, and a dictionary lists its entries in the order of their keys (ISO 32000-1:2008, 7.3.7: a dictionary is an associative table).
   * With `content`, a reference stands for the token of the object it names, so that a value held directly and an equal one in an object of its own are equal (7.3.10); a reference to an object compared by identity, met again inside the object it names, to an object that cannot be read, or to an object that is itself a reference, which the passes read as that reference and not as what it names, stands for its own identity, which only the same reference shares, as every reference does without `content`, and inside a Type 3 font stored directly, whose glyphs the passes convert by their identity.
   * The walk keeps its own stack, so nesting does not deepen the call stack, and finds each indirect object and each direct array or dictionary once for the scan; finding one costs a step for each value it holds and for each byte of its keys and of the names and strings it holds, while the data of a stream, an indirect object read once for the scan, is compared by its digest without a charge.
   */
  private canonical(root: PdfDirectObject, content: boolean): string {
    const active = new Set<string>();
    const stack: Array<ValueFrame> = [];
    let result = this.open(root, { content, active, stack, label: '' });
    while (stack.length > 0) {
      const top = stack.at(-1);
      if (top === undefined) {
        break;
      }
      const part = top.parts[top.next];
      if (part !== undefined) {
        top.next++;
        const [label, value] = part;
        const token = this.open(value, { content: top.content, active, stack, label });
        if (token !== undefined) {
          top.tokens.push(`${label}${token}`);
        }
        continue;
      }
      stack.pop();
      const id = this.intern(`canonical ${top.head}${top.tokens.join(' ')}${top.tail}`);
      const token = `@${String(id)}`;
      if (top.memo.kind === 'object') {
        this.objectValues.set(top.memo.key, token);
        active.delete(top.memo.key);
      } else {
        (top.content ? this.directValues.content : this.directValues.identity).set(top.memo.value, id);
      }
      const parent = stack.at(-1);
      if (parent === undefined) {
        result = token;
      } else {
        parent.tokens.push(`${top.label}${token}`);
      }
    }
    return result ?? '-';
  }

  /** The token of `value` when it needs no walk, or undefined after putting the walk of what it holds on `place.stack`. */
  private open(
    value: PdfDirectObject,
    place: { readonly content: boolean; readonly active: Set<string>; readonly stack: Array<ValueFrame>; readonly label: string },
  ): string | undefined {
    const { content, active, stack, label } = place;
    if (value.kind === 'reference') {
      const key = referenceKey(value);
      const known = content ? this.objectValues.get(key) : undefined;
      if (known !== undefined) {
        return known;
      }
      const identity = identityText(value);
      if (!content || active.has(key)) {
        return identity;
      }
      let object: PdfObject | undefined;
      try {
        object = this.lookUp(value);
      } catch (error) {
        if (error instanceof Error && !mustPropagate(error)) {
          return identity;
        }
        throw error;
      }
      if (this.comparedByIdentity(object)) {
        return identity;
      }
      if (object?.kind === 'stream') {
        // Equal dictionaries and equal encoded data decode alike; the data of a stream, an indirect object, is read once for the scan, so comparing it is not charged.
        active.add(key);
        this.push(stack, {
          ...entryParts(object.dictionary),
          head: 'S<',
          tail: `>${String(this.dataId(object.data))}`,
          label,
          content,
          memo: { kind: 'object', key },
        });
        return undefined;
      }
      if (object?.kind === 'array' || object?.kind === 'dictionary') {
        active.add(key);
        this.push(stack, { ...compositeParts(object), label, content, memo: { kind: 'object', key } });
        return undefined;
      }
      if (object?.kind === 'reference') {
        return identity;
      }
      const token = object === undefined ? 'N' : this.scalarText(object);
      this.objectValues.set(key, token);
      return token;
    }
    if (value.kind === 'array' || value.kind === 'dictionary') {
      // A Type 3 font stored directly has no identity of its own, so what it holds is compared by identity: its glyphs are converted as the objects they are.
      const walked = content && !(value.kind === 'dictionary' && this.comparedByIdentity(value));
      const target = value.kind === 'array' ? value : value.entries;
      const known = (walked ? this.directValues.content : this.directValues.identity).get(target);
      if (known !== undefined) {
        return `@${String(known)}`;
      }
      this.push(stack, { ...compositeParts(value), label, content: walked, memo: { kind: 'direct', value: target } });
      return undefined;
    }
    return this.scalarText(value);
  }

  private push(stack: Array<ValueFrame>, frame: Omit<ValueFrame, 'tokens' | 'next'>): void {
    this.budget.charge(frame.steps);
    stack.push({ ...frame, tokens: [], next: 0 });
  }

  /** The token of a value that holds no other value; a name, string or unreadable token stands for the small integer of its text, so that a token as long as its bytes is built once for each time it is charged, and an indirect one, whose token is kept for the scan, costs every further value that names it a token of the same size. */
  private scalarText(value: Exclude<PdfObject, { kind: 'array' | 'dictionary' | 'stream' | 'reference' }>): string {
    if (value.kind === 'null') {
      return 'N';
    }
    if (value.kind === 'boolean') {
      return value.value ? 'T' : 'F';
    }
    if (value.kind === 'integer') {
      return `I${String(value.value)}`;
    }
    if (value.kind === 'real') {
      return typeof value.value === 'number' ? `D${String(value.value)}` : `D${String(value.value.numerator)}/${String(value.value.denominator)}`;
    }
    this.budget.charge(value.bytes.length);
    const kind = value.kind === 'name' ? '/' : value.kind === 'string' ? '(' : '?';
    return `${kind}${String(this.intern(`scalar ${kind}${hex(value.bytes)}`))}`;
  }

  /** The small integer that equal stream data shares, found once for the data of each stream, which the scan reads once as an object of its own however many values name it (ISO 32000-1:2008, 7.3.8.1). */
  private dataId(bytes: StreamBytes): number {
    const known = this.dataIds.get(bytes);
    if (known !== undefined) {
      return known;
    }
    const key = `${hex(streamMd5(bytes))}|${String(bytes.byteLength)}`;
    const group = this.data.get(key) ?? [];
    // Equal digests group data, and the bytes decide, so that a collision cannot make different data equal.
    let id = group.find(item => sameStreamBytes(item.bytes, bytes))?.id;
    if (id === undefined) {
      id = this.nextNumber++;
      group.push({ bytes, id });
      this.data.set(key, group);
    }
    this.dataIds.set(bytes, id);
    return id;
  }

  /**
   * A small integer that two reaches of one stream share only when its reads take the same values in their scopes and every name its content looks up there names an equal value, as `entryValue` compares them, and so does every name that the tiling patterns without Resources of their own that it paints look up, and in content that nothing paints the forms without them, as they look them up in the same scope; Resources that the form pass writes for one of them from its scope then serve the other.
   * Computing it for a reach of a stream after the first costs a step for each lookup and each such pattern or form.
   */
  footprint(reach: Reach): number {
    const pending: Array<{ readonly reach: Reach; expanded: boolean }> = [{ reach, expanded: false }];
    const active = new Set<Reach>();
    while (pending.length > 0) {
      const top = pending.at(-1);
      if (top === undefined) {
        break;
      }
      if (top.reach.footprint !== undefined) {
        pending.pop();
        continue;
      }
      if (!top.expanded) {
        top.expanded = true;
        active.add(top.reach);
        for (const child of top.reach.inheriting) {
          if (child.footprint === undefined && !active.has(child)) {
            pending.push({ reach: child, expanded: false });
          }
        }
        continue;
      }
      pending.pop();
      active.delete(top.reach);
      const { invocation, inheriting } = top.reach;
      const facts = this.facts.get(factsKey(invocation));
      const lookups = facts?.lookups ?? [];
      if (facts?.footprinted === true) {
        this.budget.charge(lookups.length + inheriting.length);
      }
      if (facts !== undefined) {
        facts.footprinted = true;
      }
      // The values that conversion reads hold what an entry resolves to through other names of the scope, such as the DefaultRGB that an Indexed space over DeviceRGB takes as its base, which later passes convert into the entry; reaching the stream computed them already.
      const reads = (facts?.reads ?? []).map(read => String(this.value(invocation.scope, read)));
      // An image is converted with the intent at the Do that paints it, so reaches that paint equal images under different intents differ.
      const intents = this.intentsAtDo(top.reach.interpretation);
      const values = lookups.map(lookup => {
        const { id, image } = this.entryValue(invocation.scope, lookup);
        return image ? `${String(id)}:${intents.get(hex(lookup.name)) ?? ''}` : String(id);
      });
      // A pattern or form that paints the content that paints it is told by its place in the scan, which separates any two reaches that do not share it.
      const children = inheriting.map(child => (child.footprint === undefined ? `@${String(child.index)}` : String(child.footprint)));
      top.reach.footprint = this.intern(`footprint ${reads.join(',')}|${values.join(',')}|${children.join(',')}`);
    }
    return reach.footprint ?? -1;
  }

  /** The overprint state names that conversion in `scope` adds, found once for each ExtGState category, and the pairs of names the search examined. */
  private overprintNamesIn(scope: Scope): OverprintSearch {
    const id = this.categoryId(scope, EXT_G_STATE);
    const known = this.overprintNames.get(id);
    if (known !== undefined) {
      return known;
    }
    const result = searchOverprintNames(this.dictionary(scope.entries.get(EXT_G_STATE)));
    this.overprintNames.set(id, result);
    return result;
  }

  /** The indexes of the `PWIM` names that the XObject category of `scope` holds, the only names that moving inline images to image XObjects can take, found once for each category. */
  private imageNamesIn(scope: Scope): InlineNameIndex {
    const id = this.categoryId(scope, XOBJECT);
    const known = this.imageNames.get(id);
    if (known !== undefined) {
      return known;
    }
    const result = inlineNameIndex(this.dictionary(scope.entries.get(XOBJECT)));
    this.imageNames.set(id, result);
    return result;
  }

  private value(scope: Scope, read: Read): number {
    let category = COLOR_SPACE;
    if (read.kind === 'state' || read.kind === 'overprint-names') {
      category = EXT_G_STATE;
    } else if (read.kind === 'image-names' || read.kind === 'image-mask' || read.kind === 'drawn') {
      category = XOBJECT;
    } else if (read.kind === 'type3-font') {
      category = FONT;
    }
    const key = `${this.categoryId(scope, category)}|${String(read.slot)}`;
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
    const value = this.intern(`value ${text}`);
    this.values.set(key, value);
    return value;
  }

  /** Whether the graphics state `name` of `scope` sets overprint mode 1 (ISO 32000-1:2008, 8.4.5, Table 58). */
  private setsOverprintMode(scope: Scope, name: Uint8Array): boolean {
    const state = this.dictionary(this.dictionary(scope.entries.get(EXT_G_STATE))?.get(name));
    return integerIs(this.lookUp(state?.get(OVERPRINT_MODE)), 1);
  }

  /** What a Do operator of `invocation` draws with the colours in force there by a name for `reference` where the text state is `text`: a form, as an invocation from which only its content and text state are read, an image mask, or nothing. */
  private drawnObject(invocation: Invocation, reference: PdfDirectObject | undefined, text: StartText): Invocation | 'mask' | undefined {
    const stream = this.lookUp(reference);
    if (reference?.kind !== 'reference' || stream?.kind !== 'stream') {
      return undefined;
    }
    const subtype = this.lookUp(stream.dictionary.get(SUBTYPE));
    if (nameIs(subtype, 'Image')) {
      const mask = this.lookUp(stream.dictionary.get(IMAGE_MASK));
      return mask?.kind === 'boolean' && mask.value ? 'mask' : undefined;
    }
    if (!nameIs(subtype, 'Form')) {
      return undefined;
    }
    const own = this.resourcesScope(stream.dictionary.get(RESOURCES), referenceKey(reference));
    const painted = { reference, stream, scope: own ?? (invocation.fallback ? invocation.scope : invocation.page.scope), ownResources: own !== undefined };
    return this.child(invocation, { kind: 'form', ...painted, start: this.startingText(invocation, text), owner: PAGE_START });
  }

  /** The start of what `invocation` draws or shows where the text state is `text`, of which only the text state is read. */
  private startingText({ start, scope }: Invocation, { mode, font }: StartText): Start {
    return {
      ...PAGE_START,
      state: { ...DEFAULT_STATE, textRenderMode: mode === 'started' ? start.state.textRenderMode : mode },
      font: font === 'started' ? start.font : this.selectedFont(scope, font),
    };
  }

  /** The uses that the content of `invocation` makes of the colours it starts with, read once for each set of intents and fonts that its graphics states select. */
  private startUses(invocation: Invocation, facts: Facts): ReadonlyArray<StartUse> {
    const category = this.dictionary(invocation.scope.entries.get(EXT_G_STATE));
    const states = facts.reads.flatMap(read => (read.kind === 'state' ? [this.dictionary(category?.get(read.name))] : []));
    const intents = states.map(state => this.lookUp(state?.get(RENDERING_INTENT)));
    const fonts = states.map(state => stateFont(value => this.lookUp(value), state));
    if (facts.startUses.length === 0 || (!facts.selectsIntent && intents.every(intent => intent?.kind !== 'name') && fonts.every(font => font === undefined))) {
      return facts.startUses;
    }
    const key = `${String(facts.id)}|${intents.map(intent => hex(nameBytes(intent))).join(',')}|${fonts.map(font => font ?? '-').join(',')}`;
    let uses = this.intentUses.get(key);
    if (uses === undefined) {
      const content = facts.bytes ?? this.decodedAgain(invocation, facts);
      const lookUp = (value: PdfDirectObject | undefined): PdfObject | undefined => this.lookUp(value);
      uses = contentUses(this.document, content, { resources: invocation.scope.entries, options: this.options, lookUp }).startUses;
      this.intentUses.set(key, uses);
    }
    return uses;
  }

  /** What `startIntents` found for `invocation` before, for every page or, where a form it draws or a glyph it shows looks its names up in the page's resources, for this one. */
  private knownIntents(invocation: Invocation): StartIntents | undefined {
    const key = intentsKey(invocation);
    return this.formIntents.get(key) ?? this.formIntents.get(`${key}|${String(invocation.page.scope.uid)}`);
  }

  /** Joins to `node` what its use `use` paints itself, and keeps the forms that it draws or the glyphs that it shows to be followed. */
  private followUse(node: IntentNode, use: StartUse): void {
    const { invocation } = node;
    if (use.drawn !== undefined) {
      const object = this.drawnObject(invocation, node.objects?.get(use.drawn), use.text);
      if (object === 'mask') {
        joinPaints(node, use, { fill: true, stroke: false });
      } else if (object !== undefined) {
        node.readsPage ||= looksUpInPage(object);
        node.drawn.push({ use, invocation: object });
      }
      return;
    }
    if (use.codes === undefined) {
      joinIntents(node, use, OWN_INTENT);
      return;
    }
    const start = this.startingText(invocation, use.text);
    if (!paintsText(start.state.textRenderMode, use.codes)) {
      return;
    }
    const { paints, glyphs } = this.shownText(invocation, use.codes, start);
    joinPaints(node, use, paints);
    node.readsPage ||= paints.readsPage || glyphs.some(({ ownResources }) => !ownResources);
    for (const glyph of glyphs) {
      node.drawn.push({ use, invocation: glyph });
    }
  }

  /**
   * The rendering intents under which the content of `root` and of the forms it draws at any depth paint with the fill and with the stroke colour that `root` starts with, text as its rendering mode, or in a Type 3 font its glyphs, paint.
   * What a pattern or glyph that it paints with selects does not count, as those keep the colours they start with.
   */
  private startIntents(root: Invocation): StartIntents {
    // Forms nest as deep as content does, so they are followed from an explicit stack, which holds the contents that draw one another down to the one reached.
    const stack: Array<IntentNode> = [];
    const active = new Set<string>();
    const enter = (invocation: Invocation, use: StartUse | undefined, uses: ReadonlyArray<StartUse>): void => {
      active.add(invocation.id);
      stack.push({
        invocation,
        use,
        uses,
        objects: this.dictionary(invocation.scope.entries.get(XOBJECT)),
        next: 0,
        drawn: [],
        intents: { fill: new Set(), stroke: new Set() },
        readsPage: false,
      });
    };
    let found = this.knownIntents(root);
    if (found === undefined) {
      const facts = this.factsOf(root, undefined);
      enter(root, undefined, facts === undefined ? [] : this.startUses(root, facts));
    }
    for (let node = stack.at(-1); node !== undefined; node = stack.at(-1)) {
      const drawn = node.drawn.pop();
      if (drawn !== undefined) {
        const { invocation, use } = drawn;
        // Content that paints itself is not found yet, so it counts as painting with both colours.
        const known = active.has(invocation.id) ? OWN_INTENT : this.knownIntents(invocation);
        const facts = known === undefined ? this.factsOf(invocation, undefined) : undefined;
        const shape = known === undefined && facts === undefined ? this.shapes.get(invocation.id) : undefined;
        if (facts !== undefined) {
          enter(invocation, use, this.startUses(invocation, facts));
        } else if (shape === undefined) {
          joinIntents(node, use, known ?? OWN_INTENT);
        } else {
          const paints = this.shapePaint(invocation.id, shape, invocation.scope, invocation.page.scope);
          joinPaints(node, use, paints);
          node.readsPage ||= paints.readsPage;
        }
        continue;
      }
      const use = node.uses[node.next];
      if (use === undefined) {
        stack.pop();
        active.delete(node.invocation.id);
        found = { ...node.intents, readsPage: node.readsPage };
        if (node.invocation.kind === 'glyph') {
          found = inOneIntent(found);
        }
        const { scope, page } = node.invocation;
        this.formIntents.set(
          node.readsPage && scope.uid !== page.scope.uid ? `${intentsKey(node.invocation)}|${String(page.scope.uid)}` : intentsKey(node.invocation),
          found,
        );
        joinIntents(stack.at(-1), node.use, found);
        continue;
      }
      node.next++;
      this.followUse(node, use);
    }
    return found ?? invalid('intents of a form are missing');
  }

  /** Which of the converted colours that `invocation` starts with its content, or a form that it draws, paints with under another rendering intent than the one it starts with, and so converts again. */
  private convertedAgain(invocation: Invocation): Paints {
    const { state } = invocation.start;
    if ((this.options.intent !== undefined && this.options.intent !== 'document') || (state.fillColor === undefined && state.strokeColor === undefined)) {
      return NO_PAINT;
    }
    const { fill, stroke } = this.startIntents(invocation);
    const changes = (intents: ReadonlySet<RenderingIntent | undefined>): boolean =>
      [...intents].some(intent => intent !== undefined && intent !== state.intent);
    return { fill: state.fillColor !== undefined && changes(fill), stroke: state.strokeColor !== undefined && changes(stroke) };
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
      lookUp: object => this.lookUp(object),
      spaceOf: operand => this.definitionIn(scope, operand, true),
      cache: this.cache,
      intentsOnly: this.mode === 'intents',
    });
    if (typeof value !== 'string') {
      // A Type 3 font stored directly has no reference, so the category that holds it and its name there tell it.
      return { text: `${this.categoryId(scope, FONT)} ${readKey(read)}`, steps };
    }
    const entry = (category: Uint8Array, name: Uint8Array): string =>
      String(this.entryValue(scope, { category, name, slot: this.intern(lookupText(category, name)) }).id);
    if (read.kind === 'drawn' && value.startsWith(FORM_VALUE)) {
      // Pages can draw equal forms by one name; the names of the page that a form without Resources looks up are reads of their own.
      return { text: `${FORM_VALUE}${entry(XOBJECT, read.name)}`, steps };
    }
    if (read.kind === 'image-space' && space !== undefined && convertsTint(space)) {
      // An inline image that moves to an image XObject takes the whole definition with it.
      return { text: `${value} of ${entry(COLOR_SPACE, read.name)}`, steps };
    }
    return { text: value, steps };
  }

  /** The names of `scope`, the resources of a page, as a conversion that depends on what they mean there reads them. */
  private pageNames(scope: Scope): PageNames {
    return { entries: scope.entries, valueOf: read => this.value(scope, { ...read, slot: this.intern(readKey(read)) }) };
  }

  /** What reading `invocation`'s stream once tells: its lengths, first operator and reads; undefined for a glyph procedure that does not start with d0 (ISO 32000-1:2008, Table 113), which the scan does not follow. */
  private factsOf(invocation: Invocation, bytes: StreamBytes | undefined): Facts | undefined {
    const key = factsKey(invocation);
    if (this.facts.has(key)) {
      return this.facts.get(key);
    }
    let data = bytes;
    if (data === undefined) {
      const { stream } = invocation;
      if (stream === undefined) {
        return invalid('content stream is missing');
      }
      const read = decoded(this.internals, stream, value => this.lookUp(value));
      if (typeof read === 'string') {
        return invalid(`${invocation.kind === 'glyph' ? 'Type 3 glyph' : invocation.kind} content cannot be read: ${read}`);
      }
      data = read;
    }
    const [first] = readContentByteSpans(data, this.internals.maxNesting);
    if (invocation.kind === 'glyph' && first?.operator !== 'd0') {
      // A glyph that starts with d1 describes only a shape and its colour operators are ignored, so it is read once and not kept.
      this.facts.set(key, undefined);
      this.shapes.set(invocation.id, shapeOf(data, this.internals.maxNesting));
      if (invocation.reference !== undefined) {
        this.objects.delete(referenceKey(invocation.reference));
      }
      return undefined;
    }
    const facts: Facts = {
      id: this.intern(`facts ${key}`),
      encoded: invocation.stream?.data.byteLength ?? data.byteLength,
      decoded: data.byteLength,
      ...(invocation.kind === 'page'
        ? { reads: [], masks: [], lookups: [], shows: false, selectsIntent: false, startUses: [] }
        : readsOf(data, { mode: this.mode, kind: invocation.kind, maxNesting: this.internals.maxNesting, intern: text => this.intern(text) })),
      bytes: data,
      reached: false,
      footprinted: false,
    };
    this.facts.set(key, facts);
    return facts;
  }

  private bytesFor(invocation: Invocation, facts: Facts): StreamBytes {
    const { bytes } = facts;
    facts.bytes = undefined;
    return bytes ?? this.decodedAgain(invocation, facts);
  }

  private decodedAgain(invocation: Invocation, facts: Facts): StreamBytes {
    // A stream read again after its first conversion is decoded again, which costs its encoded and its decoded length.
    this.budget.charge(facts.encoded + facts.decoded);
    const { stream } = invocation;
    const read = stream === undefined ? 'content stream is missing' : decoded(this.internals, stream, value => this.lookUp(value));
    return typeof read === 'string' ? invalid(`${invocation.kind} content cannot be read: ${read}`) : read;
  }

  private outputId(bytes: StreamBytes, adjustments: number, images: ReadonlyArray<NamedInlineImage>): number {
    // An image XObject that conversion writes holds the image data, the entries of its dictionary, the profile it keeps and, for a transcoded JPEG, samples that the intent and source space produce.
    const imageText = images
      .map(
        image =>
          `${image.name}:${hex(streamMd5(image.data))}:${image.keptProfile === undefined ? '' : hex(image.keptProfile.identity)}:${image.produced ?? ''}:${asReadText(pdfDictionary(movedImageEntries(image, NULL)))}`,
      )
      .join(',');
    const key = `${hex(streamMd5(bytes))}|${String(bytes.byteLength)}|${String(adjustments)}|${imageText}`;
    const group = this.outputs.get(key) ?? [];
    // Equal digests group outputs, and the bytes decide, so that a collision cannot merge different content.
    const found = group.find(item => sameStreamBytes(item.bytes, bytes));
    if (found !== undefined) {
      return found.id;
    }
    const id = this.nextNumber++;
    group.push({ bytes, id });
    this.outputs.set(key, group);
    return id;
  }

  /** Converts the content of `invocation` as content that starts in `state`, asking `page` for the names of the page that its conversion depends on, while its inline images in `keptImages` keep the space they name; without the output for a page, whose content the page rewrite converts. */
  private convert(
    invocation: Invocation,
    facts: Facts,
    { state, page, keptImages }: { readonly state: ColorEntryState; readonly page: PageNames; readonly keptImages: ReadonlySet<number> },
  ): { readonly uses: ContentUses; readonly output: Conversion | undefined } {
    const { kind, scope } = invocation;
    const again = facts.bytes === undefined;
    const bytes = this.bytesFor(invocation, facts);
    let names: OverprintNames = PAGE_OVERPRINT_NAMES;
    if (kind === 'glyph') {
      names = GLYPH_OVERPRINT_NAMES;
    } else if (kind !== 'page') {
      ({ names } = this.overprintNamesIn(scope));
    }
    const content = kind === 'page' ? pageDiscoveryContent(bytes, this.internals.maxNesting) : bytes;
    const rewritten = rewriteContentColors(this.document, memoryStreamBytes(content), {
      skipInlineImages: kind === 'page',
      resources: scope.entries,
      page,
      glyphs: this.keptGlyphs,
      options: this.options,
      initialState: state,
      overprintNames: names,
      patternSpace: this.patternSpace,
      inlineNames: start => this.imageNamesIn(scope).free(start),
      movesImages: kind !== 'glyph',
      keptImages,
      lookUp: value => this.lookUp(value),
      cache: this.cache,
    });
    // Converting the content again decodes and converts its inline images again.
    if (again) {
      this.budget.charge(rewritten.inlineImageBytes);
    }
    if (kind === 'page') {
      return { uses: rewritten, output: undefined };
    }
    const { operators, overprintAdjustments, newInlineImages, ownImages } = rewritten;
    return {
      uses: rewritten,
      output: {
        changed: operators > 0 || overprintAdjustments > 0,
        bytes: rewritten.bytes,
        overprintAdjustments,
        newInlineImages,
        overprintNames: names,
        keptImages,
        ownImages,
        id: this.outputId(rewritten.bytes, overprintAdjustments, newInlineImages),
      },
    };
  }

  /** What the interpretation of `reach` writes when its inline images in `keptImages` keep the space they name, which reads its content again. */
  convertedKeeping({ invocation, interpretation }: Reach, keptImages: ReadonlySet<number>): Conversion | undefined {
    const facts = this.facts.get(factsKey(invocation));
    return facts === undefined
      ? undefined
      : this.convert(invocation, facts, { state: interpretation.start, page: this.pageNames(invocation.page.scope), keptImages }).output;
  }

  /** Reads the content of `invocation` as content that starts in `state`, noting in `page` the names of the page that its conversion depends on. */
  private interpret(invocation: Invocation, facts: Facts, state: ColorEntryState, page: NotedNames): Interpretation {
    const reading =
      this.mode === 'intents'
        ? {
            uses: contentUses(this.document, this.bytesFor(invocation, facts), {
              resources: invocation.scope.entries,
              options: this.options,
              initialState: state,
              lookUp: value => this.lookUp(value),
            }),
            output: undefined,
          }
        : this.convert(invocation, facts, { state, page, keptImages: NO_IMAGES });
    const { uses, output } = reading;
    const font = state.font;
    // A pattern that the content or what it paints paints with starts with the start of the content's owner, its font included.
    const needsFont =
      uses.patternUses.length > 0 ||
      uses.textUses.some(use => use.font === font || isPattern(use.colors.fill) || isPattern(use.colors.stroke)) ||
      uses.formUses.some(use => use.entry.font === font || isPattern(use.colors.fill) || isPattern(use.colors.stroke));
    return { id: this.nextNumber++, uses, start: state, output, needsFont, readsPage: page.noted.size > 0, entered: false };
  }

  /** The font that `font`, held by a use of `interpretation`, names for `invocation`: the font the invocation starts with, or one its content selects in its own scope. */
  private bind(invocation: Invocation, interpretation: Interpretation, font: TextFont | undefined): ShownFont {
    return font === interpretation.start.font ? invocation.start.font : this.selectedFont(invocation.scope, font);
  }

  /** The font that content whose names resolve in `scope` selects as `font`. */
  private selectedFont(scope: Scope, font: SelectedFont | undefined): ShownFont {
    if (font === undefined) {
      return OTHER_FONT;
    }
    if (font.kind === 'state') {
      return this.fontFor(font.font, { category: undefined, name: undefined, scope });
    }
    // Invocations that convert alike share one interpretation, so a font that Tf selects is looked up in the invocation's own scope.
    const category = scope.entries.get(FONT);
    return this.fontFor(this.dictionary(category)?.get(font.name), { category, name: font.name, scope });
  }

  // ISO 32000-1:2008, Table 112: a Type 3 font's glyphs name the resources of its Resources; a font whose Resources is missing takes the page's.
  private fontFor(value: PdfDirectObject | undefined, place: { category: PdfDirectObject | undefined; name: Uint8Array | undefined; scope: Scope }): ShownFont {
    const { category, name, scope } = place;
    let id: string | undefined;
    if (value?.kind === 'reference') {
      id = referenceKey(value);
    } else if (name !== undefined) {
      // A font stored directly has no reference, so the carrier listing keys it by the Font category it sits in, or for a direct category by its holder.
      id = directFontKey(category?.kind === 'reference' ? referenceKey(category) : scope.holder, name);
    }
    if (id === undefined) {
      return OTHER_FONT;
    }
    const known = this.fonts.get(id);
    if (known !== undefined) {
      return known;
    }
    const entries = entriesOf(this.lookUp(value));
    if (entries === undefined || !nameIs(this.lookUp(entries.get(SUBTYPE)), 'Type3')) {
      this.fonts.set(id, OTHER_FONT);
      return OTHER_FONT;
    }
    const uid = this.intern(`font ${id}`);
    const resourcesValue = entries.get(RESOURCES);
    const key = value?.kind !== 'reference' && resourcesValue?.kind === 'reference' ? referenceKey(resourcesValue) : id;
    const font: ShownFont = {
      id,
      uid,
      type3: { entries, scope: this.resourcesScope(resourcesValue, key), charProcs: this.dictionary(entries.get(CHAR_PROCS)) },
    };
    this.fonts.set(id, font);
    return font;
  }

  /**
   * The glyph names of a Type 3 font by character code, read once per font.
   * ISO 32000-1:2008, 9.6.6.1: they come from the Differences array of the font's encoding dictionary, which fonts can share, so walking an array that another font walked costs a step for each item and for each byte of the names it holds.
   */
  private namesOf(font: ShownFont, entries: PdfDictionaryEntries): EncodingTable {
    const known = this.glyphNames.get(font.uid);
    if (known !== undefined) {
      return known;
    }
    const encoding = this.lookUp(entries.get(ENCODING));
    const differences = encoding?.kind === 'dictionary' ? this.lookUp(encoding.entries.get(DIFFERENCES)) : undefined;
    const items = (differences?.kind === 'array' ? differences.items : []).map(item => {
      const found = this.lookUp(item);
      return found?.kind === 'integer' || found?.kind === 'name' ? found : NULL;
    });
    if (differences?.kind === 'array') {
      if (this.walked.has(differences)) {
        this.budget.charge(items.reduce((steps, item) => steps + 1 + (item.kind === 'name' ? item.bytes.length : 0), 0));
      }
      this.walked.add(differences);
    }
    // The Encoding is handed over with the parts the scan looked up in place of their references, so that reading it looks nothing up again.
    let read: PdfDirectObject | undefined = encoding?.kind === 'name' ? encoding : undefined;
    if (encoding?.kind === 'dictionary') {
      const shown = new PdfDictionaryEntries();
      const base = this.lookUp(encoding.entries.get(BASE_ENCODING));
      if (base?.kind === 'name') {
        shown.set(BASE_ENCODING, base);
      }
      if (differences?.kind === 'array') {
        shown.set(DIFFERENCES, pdfArray(items));
      }
      read = pdfDictionary(shown);
    }
    const { names } = simpleGlyphNames({
      source: this.internals,
      font: new PdfDictionaryEntries(read === undefined ? [] : [[ENCODING, read]]),
      subtype: 'Type3',
      descriptor: NO_DESCRIPTOR,
    });
    this.glyphNames.set(font.uid, names);
    return names;
  }

  private rememberIntent<Key>(values: Map<Key, RenderingIntent>, key: Key, intent: RenderingIntent): void {
    const previous = values.get(key);
    if (previous !== undefined && previous !== intent) {
      throw new ValidationError('one shading is used with different rendering intents', 'color-space');
    }
    values.set(key, intent);
  }

  private child(
    invocation: Invocation,
    spec: { kind: StreamKind; reference: PdfReference; stream: PdfStream; scope: Scope; ownResources: boolean; start: Start; owner: Start },
  ): Invocation {
    return {
      ...spec,
      id: referenceKey(spec.reference),
      page: invocation.page,
      fallback: invocation.fallback,
      follow: invocation.follow,
    };
  }

  /** The steps of binding `font`, held by a use of `interpretation`: a font that Tf selects is looked up by its name. */
  private bindCost(interpretation: Interpretation, font: TextFont | undefined): number {
    return font === undefined || font === interpretation.start.font || font.kind === 'state' ? 0 : font.name.length;
  }

  /**
   * What the sites of `invocation` paint: the forms its Do operators paint, the coloured tiling patterns it paints with, and the d0 glyphs its text shows; in intents mode it also records the intents of the shadings it paints.
   * When `charged`, the sites of the interpretation were resolved before, in another scope or for another page, and resolving each again costs a step and the length of each name it looks up.
   */
  private sites(invocation: Invocation, interpretation: Interpretation, charged: boolean): Sink {
    const { uses } = interpretation;
    const { scope, start } = invocation;
    const charge = (steps: number): void => {
      if (charged) {
        this.budget.charge(steps);
      }
    };
    const sink: Sink = { children: [], charge, paints: [], pageDependent: false };
    const { children } = sink;
    if (invocation.follow === 'none') {
      return sink;
    }
    const forms = this.dictionary(scope.entries.get(XOBJECT));
    for (const [site, use] of (forms === undefined ? [] : uses.formUses).entries()) {
      charge(1 + use.name.length);
      const value = forms?.get(use.name);
      const stream = this.lookUp(value);
      const subtype = stream?.kind === 'stream' ? this.lookUp(stream.dictionary.get(SUBTYPE)) : undefined;
      // ISO 32000-1:2008, 8.9.6.2: an image mask paints with the nonstroking colour, and any other image with colours of its own.
      if (stream?.kind === 'stream' && nameIs(subtype, 'Image')) {
        const mask = this.lookUp(stream.dictionary.get(IMAGE_MASK));
        sink.paints[site] = mask?.kind === 'boolean' && mask.value ? { fill: true, stroke: false } : NO_PAINT;
      }
      if (stream?.kind !== 'stream' || !nameIs(subtype, 'Form')) {
        continue;
      }
      if (value?.kind !== 'reference') {
        return invalid('form XObject must be an indirect stream');
      }
      // Content that nothing paints keeps naming the original of a form that painted content paints, which that content converts, so the form is not converted again in the scope of content that paints nothing.
      if (invocation.fallback && this.painted.has(referenceKey(value))) {
        continue;
      }
      const ownScope = this.resourcesScope(stream.dictionary.get(RESOURCES), referenceKey(value));
      // A form whose Resources the form pass made from the scope it was planned in looks its names up there, as it did before.
      const inherits = ownScope === undefined || this.inherited.has(referenceKey(value));
      charge(this.bindCost(interpretation, use.entry.font));
      // ISO 32000-1:2008, 8.10.1: a form inherits the graphics state in effect at Do.
      const childStart: Start = {
        state: { ...use.entry, fillColor: carriedColor(use.entry.fillColor), strokeColor: carriedColor(use.entry.strokeColor) },
        font: this.bind(invocation, interpretation, use.entry.font),
        intentKnown: start.intentKnown || !use.inherited,
      };
      children.push({
        edge: 'do',
        use,
        site,
        invocation: this.child(invocation, {
          kind: 'form',
          reference: value,
          stream,
          // ISO 32000-1:2008, 7.8.3: the resources a form without Resources references "shall be inherited from the resource dictionary of the page on which they are used", whatever content paints it, so a pattern it finds there was defined in the page's resources and starts with the page (8.7.2, 8.7.3.1).
          // A carrier that nothing paints keeps the conversion it had before painted content was followed, in which such a form looked its names up in the resources of the content that paints it.
          scope: ownScope ?? (invocation.fallback ? scope : invocation.page.scope),
          ownResources: ownScope !== undefined,
          start: childStart,
          owner: inherits ? (invocation.fallback ? invocation.owner : PAGE_START) : childStart,
        }),
      });
    }
    if (invocation.follow === 'forms') {
      return sink;
    }
    this.patternSites(invocation, uses.patternUses, sink);
    this.textSites(invocation, interpretation, sink);
    if (this.mode === 'intents') {
      const shadings = this.dictionary(scope.entries.get(SHADING));
      for (const use of shadings === undefined ? [] : uses.shadingUses) {
        charge(1 + use.name.length);
        if (!start.intentKnown && use.inherited) {
          continue;
        }
        const value = shadings?.get(use.name);
        if (value?.kind === 'reference') {
          this.rememberIntent(this.intents.indirect, value.objectNumber, use.intent);
        } else if (value?.kind === 'dictionary') {
          this.rememberIntent(this.intents.direct, this.directKey(scope, use.name), use.intent);
        }
      }
    }
    return sink;
  }

  /** `useKey` of a direct shading or pattern `name` in `scope`, built once for each scope and name, as a carrier key can be as long as the name of a font. */
  private directKey(scope: Scope, name: Uint8Array): string {
    const key = `${String(scope.uid)} ${hex(name)}`;
    let found = this.shadingKeys.get(key);
    if (found === undefined) {
      found = useKey(scope.useScope, name);
      this.shadingKeys.set(key, found);
    }
    return found;
  }

  // ISO 32000-1:2008, 8.7.3.1 b): a tiling pattern starts in "the graphics state that was in effect at the beginning of the pattern's parent content stream", which 8.7.2 defines as "the content stream in which the pattern is defined as a resource", so it starts with the owner of the scope its name resolves in, whichever content selects it.
  private patternSites(invocation: Invocation, names: ReadonlyArray<Uint8Array>, sink: Sink): void {
    const { children, charge } = sink;
    const { scope, owner } = invocation;
    const patterns = this.dictionary(scope.entries.get(PATTERN));
    for (const name of patterns === undefined ? [] : names) {
      charge(1 + name.length);
      const value = patterns?.get(name);
      const pattern = this.lookUp(value);
      const entries = entriesOf(pattern);
      const type = this.lookUp(entries?.get(PATTERN_TYPE));
      // ISO 32000-1:2008, Table 75: a coloured tiling pattern (PaintType 1) sets its colours in its content; an uncoloured one shall not.
      if (pattern?.kind === 'stream' && value?.kind === 'reference' && integerIs(type, 1) && integerIs(this.lookUp(pattern.dictionary.get(PAINT_TYPE)), 1)) {
        const own = this.resourcesScope(pattern.dictionary.get(RESOURCES), referenceKey(value));
        children.push({
          edge: 'pattern',
          name,
          invocation: this.child(invocation, {
            kind: 'pattern',
            reference: value,
            stream: pattern,
            scope: own ?? scope,
            ownResources: own !== undefined,
            start: { ...owner, state: withoutColors(owner.state) },
            owner,
          }),
        });
      } else if (this.mode === 'intents' && !invocation.fallback && entries !== undefined && integerIs(type, 2)) {
        // A shading pattern that content nothing paints selects paints nothing, so only painted content gives it an intent.
        this.shadingPattern({ value, entries, key: () => this.directKey(scope, name) }, owner);
      }
    }
  }

  // ISO 32000-1:2008, 11.6.7 and Table 76: a shading pattern paints with the parameters that "the content stream ... in which the pattern shall be defined as a resource" started with, augmented by its ExtGState, of which only those that affect sh, such as the rendering intent, are used.
  private shadingPattern(
    { value, entries, key }: { readonly value: PdfDirectObject | undefined; readonly entries: PdfDictionaryEntries; readonly key: () => string },
    start: Start,
  ): void {
    const state = this.dictionary(entries.get(EXT_G_STATE));
    const own = this.lookUp(state?.get(RENDERING_INTENT));
    let intent: RenderingIntent | undefined = start.intentKnown ? start.state.intent : undefined;
    if (own?.kind === 'name') {
      intent = namedIntent(own.bytes);
    }
    const shading = entries.get(SHADING);
    if (intent === undefined) {
      return;
    }
    if (shading?.kind === 'reference') {
      this.rememberIntent(this.intents.indirect, shading.objectNumber, intent);
    } else if (shading?.kind === 'dictionary') {
      if (value?.kind === 'reference') {
        this.rememberIntent(this.intents.patterns, value.objectNumber, intent);
      } else {
        this.rememberIntent(this.intents.directPatterns, key(), intent);
      }
    }
  }

  // ISO 32000-1:2008, 9.6.5 and 9.6.6.3: each code a text-showing operator shows names a glyph through the font's Encoding, whose procedure in CharProcs runs in the graphics state of that operator with the font's Resources, or the page's when it has none (Table 112).
  private textSites(invocation: Invocation, interpretation: Interpretation, sink: Sink): void {
    const { children, charge } = sink;
    const { formUses, textUses } = interpretation.uses;
    for (const [index, use] of textUses.entries()) {
      const site = formUses.length + index;
      charge(1);
      if (!paintsText(use.entry.textRenderMode, use.codes)) {
        continue;
      }
      charge(this.bindCost(interpretation, use.font));
      const { paints, glyphs } = this.shownText(invocation, use.codes, {
        state: withoutColors(use.neutralised ? { ...use.entry, overprintMode: 0, modeReplaced: true } : use.entry),
        font: this.bind(invocation, interpretation, use.font),
        intentKnown: invocation.start.intentKnown || !use.inherited,
      });
      sink.paints[site] = paints;
      sink.pageDependent ||= pageStencil(paints, invocation.page.scope, invocation.scope);
      for (const glyph of glyphs) {
        children.push({ edge: 'glyph', site, invocation: glyph });
      }
    }
  }

  /** What text of `invocation` with the character codes `codes`, shown in the state `start`, paints with its colours, itself or by the glyphs already found to start with d1, and its other glyphs. */
  private shownText(invocation: Invocation, codes: Uint8Array, start: Start): { readonly paints: StencilPaint; readonly glyphs: ReadonlyArray<Invocation> } {
    const { font, state } = start;
    const { type3 } = font;
    const glyphs: Array<Invocation> = [];
    if (type3 === undefined) {
      // Other text fills and strokes as its rendering mode selects.
      return { paints: { fill: TEXT_FILL.has(state.textRenderMode), stroke: TEXT_STROKE.has(state.textRenderMode), readsPage: false }, glyphs };
    }
    let [fill, stroke, readsPage] = [false, false, false];
    const scope = type3.scope ?? invocation.page.scope;
    for (const value of type3.charProcs === undefined ? [] : this.glyphsShown(font, type3.entries, type3.charProcs, codes)) {
      // A procedure already found to start with d1 is not looked up again.
      const id = referenceKey(value);
      const shape = this.shapes.get(id);
      if (shape !== undefined) {
        const paints = this.shapePaint(id, shape, scope, invocation.page.scope);
        fill ||= paints.fill;
        stroke ||= paints.stroke;
        readsPage ||= paints.readsPage;
        continue;
      }
      const stream = this.lookUp(value);
      if (stream?.kind !== 'stream') {
        continue;
      }
      glyphs.push(
        this.child(invocation, {
          kind: 'glyph',
          reference: value,
          stream,
          scope,
          ownResources: type3.scope !== undefined,
          start,
          // A glyph of a font without Resources looks its names up in the page's resources, whose owner is the page.
          owner: type3.scope === undefined ? PAGE_START : start,
        }),
      );
    }
    return { paints: { fill, stroke, readsPage }, glyphs };
  }

  /** The distinct glyph procedures that the codes `codes` of `font` name, each code looked up in the font's Encoding and CharProcs once for the scan and each set of codes resolved once. */
  private glyphsShown(font: ShownFont, entries: PdfDictionaryEntries, charProcs: PdfDictionaryEntries, codes: Uint8Array): ReadonlyArray<PdfReference> {
    const key = `${String(font.uid)} ${hex(codes)}`;
    const known = this.shownGlyphs.get(key);
    if (known !== undefined) {
      return known;
    }
    let procedures = this.glyphs.get(font.uid);
    if (procedures === undefined) {
      procedures = [];
      this.glyphs.set(font.uid, procedures);
    }
    const names = this.namesOf(font, entries);
    const shown = new Map<string, PdfReference>();
    for (let code = 0; code < 256; code++) {
      if (((codes[code >> 3] ?? 0) & (1 << (code % 8))) === 0) {
        continue;
      }
      let procedure = procedures[code];
      if (procedure === undefined) {
        procedure = glyphProcedure(charProcs, names[code]);
        procedures[code] = procedure;
      }
      if (procedure !== null) {
        shown.set(referenceKey(procedure), procedure);
      }
    }
    const glyphs = [...shown.values()];
    this.shownGlyphs.set(key, glyphs);
    return glyphs;
  }

  /**
   * What the shape of d1 glyph `id` paints with the colours of the text that shows it when its names resolve in `scope` and those of the forms it paints without Resources of their own in `page`, the resources of the page, as `stencil` finds, and whether it looks a name up in `page`.
   * It is found once for each XObject category of `scope` and, when a form it paints looks a name up in `page`, of `page`; finding it again in a further category costs a step for each name that the glyph and each form it paints again look up.
   */
  private shapePaint(id: string, shape: Shape, scope: Scope, page: Scope): StencilPaint {
    if (shape.names.length === 0) {
      return { ...shape.paints, readsPage: false };
    }
    const key = `${id}|${this.categoryId(scope, XOBJECT)}`;
    const pageKey = `${key}|${this.categoryId(page, XOBJECT)}`;
    const known = this.shapePaints.get(key) ?? this.shapePaints.get(pageKey);
    if (known !== undefined) {
      return known;
    }
    if (this.shapesResolved.has(id)) {
      this.budget.charge(shape.names.length);
    }
    this.shapesResolved.add(id);
    const { paint, nested } = this.stencil(shape, scope, page);
    this.shapePaints.set(nested ? pageKey : key, paint);
    return paint;
  }

  /**
   * What the XObjects that d1 glyph shape `shape` paints, named in `scope`, paint with the colours of the text that shows it, followed with an explicit stack: an image mask paints with the nonstroking colour, an image with colours of its own (ISO 32000-1:2008, 8.9.6.2), a form as its own paths, image masks and text do and as the XObjects its Do operators paint, named in its own Resources or, without them, in `page` (7.8.3), and anything else, a form that cannot be read and a form that paints itself through its Do operators with both colours.
   * Each form is found once for the scan, or once for each XObject category of `page` when it looks a name up there; `nested` tells whether a form did.
   */
  private stencil(shape: Shape, scope: Scope, page: Scope): Stencil {
    const pageCategory = this.categoryId(page, XOBJECT);
    const pageForms = this.dictionary(page.entries.get(XOBJECT));
    const root: StencilNode = {
      id: undefined,
      names: shape.names,
      forms: this.dictionary(scope.entries.get(XOBJECT)),
      next: 0,
      ...shape.paints,
      readsPage: scope.page,
      below: false,
    };
    const stack = [root];
    const active = new Set<string>();
    for (let node = stack.at(-1); node !== undefined; node = stack.at(-1)) {
      const name = node.names[node.next];
      if (name === undefined) {
        stack.pop();
        const parent = stack.at(-1);
        if (node.id === undefined || parent === undefined) {
          continue;
        }
        const paint = stencilPaint(node);
        active.delete(node.id);
        this.formPaints.set(paint.readsPage ? `${node.id}|${pageCategory}` : node.id, paint);
        addStencil(parent, paint);
        continue;
      }
      node.next++;
      const value = node.forms?.get(name);
      const stream = this.lookUp(value);
      const entries = stream?.kind === 'stream' ? stream.dictionary : undefined;
      const subtype = this.lookUp(entries?.get(SUBTYPE));
      if (nameIs(subtype, 'Image')) {
        const mask = this.lookUp(entries?.get(IMAGE_MASK));
        node.fill ||= mask?.kind === 'boolean' && mask.value;
        continue;
      }
      if (stream?.kind !== 'stream' || value?.kind !== 'reference' || !nameIs(subtype, 'Form')) {
        addStencil(node, BOTH_STENCIL);
        continue;
      }
      const id = referenceKey(value);
      const known = this.formPaints.get(id) ?? this.formPaints.get(`${id}|${pageCategory}`);
      const form = known === undefined && !active.has(id) ? this.formShape(id, stream) : undefined;
      if (form === undefined) {
        addStencil(node, known ?? BOTH_STENCIL);
        continue;
      }
      if (this.formsResolved.has(id)) {
        this.budget.charge(form.names.length);
      }
      this.formsResolved.add(id);
      const own = this.dictionary(stream.dictionary.get(RESOURCES));
      active.add(id);
      stack.push({
        id,
        names: form.names,
        forms: own === undefined ? pageForms : this.dictionary(own.get(XOBJECT)),
        next: 0,
        ...form.paints,
        readsPage: own === undefined && form.names.length > 0,
        below: false,
      });
    }
    return { paint: stencilPaint(root), nested: root.below };
  }

  /** The shape of form `id`, which a d1 glyph paints, read once for the scan, or undefined when it cannot be read. */
  private formShape(id: string, stream: PdfStream): Shape | undefined {
    if (!this.formShapes.has(id)) {
      const bytes = decoded(this.internals, stream, value => this.lookUp(value));
      this.formShapes.set(id, typeof bytes === 'string' ? undefined : shapeOf(bytes, this.internals.maxNesting));
    }
    return this.formShapes.get(id);
  }

  /** The reach of `invocation`, interpreting its stream when no earlier invocation converts alike, or undefined for a glyph the scan does not follow. */
  private reachOf(invocation: Invocation, bytes?: StreamBytes): { reach: Reach; fresh: boolean } | undefined {
    const facts = this.factsOf(invocation, bytes);
    if (facts === undefined) {
      return undefined;
    }
    const { state } = invocation.start;
    const startsWithZero = state.fillKeptZero || state.strokeKeptZero;
    // Whether a Do operator draws an image mask, which Type 3 font text is shown in, and whether a DeviceCMYK colour the content starts with has a zero component matter only under overprint mode 1, which the content starts in or a graphics state it selects sets, and where conversion replaced it.
    const overprinted =
      (facts.masks.length > 0 || facts.shows || startsWithZero) &&
      (state.overprintMode === 1 ||
        state.modeReplaced ||
        facts.reads.some(read => read.kind === 'state' && this.setsOverprintMode(invocation.scope, read.name)));
    const reads = overprinted ? [...facts.reads, ...facts.masks] : facts.reads;
    // What its Do operators draw can also select such a state.
    const keptZeros = startsWithZero && (overprinted || facts.masks.length > 0);
    // Reaching a stream again looks up the value of each of its reads and two keys of a few integers each.
    if (facts.reached) {
      this.budget.charge(1 + reads.length);
    }
    facts.reached = true;
    const values = reads.map(read => String(this.value(invocation.scope, read))).join(',');
    const kept = keptZeros ? `|${String(state.fillKeptZero)}|${String(state.strokeKeptZero)}` : '';
    const shown = overprinted && facts.shows ? `|${String(invocation.start.font.uid)}` : '';
    // The colours it starts with matter one by one only where they are converted again.
    const again = this.convertedAgain(invocation);
    const recolored: ColorEntryState = {
      ...state,
      fillColor: again.fill ? state.fillColor : undefined,
      strokeColor: again.stroke ? state.strokeColor : undefined,
    };
    const colors = again.fill || again.stroke ? `|${colorKey(recolored.fillColor)}|${colorKey(recolored.strokeColor)}` : '';
    const conversion = `${String(facts.id)}|${values}|${startKey(invocation.start, this.mode, this.options, space => this.spaceId(space))}${kept}${shown}${colors}`;
    const known = this.interpretations.get(conversion) ?? new NameMemo<Interpretation>();
    this.interpretations.set(conversion, known);
    const page = new NotedNames(this.pageNames(invocation.page.scope));
    let interpretation = known.find(read => {
      // As the names of its own resources are, those of the page behind the conversion are looked up again.
      this.budget.charge(1);
      return page.valueOf(read);
    });
    if (interpretation === undefined) {
      const start = keptZeros ? recolored : { ...recolored, fillKeptZero: false, strokeKeptZero: false };
      interpretation = this.interpret(invocation, facts, start, page);
      known.keep(page.noted, interpretation);
    }
    const key = [
      // An annotation names its appearance by the original object, which a form that Do paints alike need not keep, so the two are kept apart.
      invocation.kind,
      interpretation.id,
      invocation.scope.uid,
      interpretation.needsFont ? invocation.start.font.uid : '',
      // Content without Resources of its own converts alike for owners that start differently, while the patterns it paints start with the owner.
      invocation.ownResources && !this.inherited.has(invocation.id)
        ? ''
        : `${startKey(invocation.owner, this.mode, this.options, space => this.spaceId(space))}|${String(invocation.owner.font.uid)}`,
      invocation.fallback ? 'fallback' : '',
      invocation.follow,
    ].join('|');
    const reached = this.reachKeys.get(key);
    if (reached !== undefined) {
      return { reach: reached, fresh: false };
    }
    const reach: Reach = {
      index: this.reaches.length,
      invocation,
      interpretation,
      dos: [],
      inheriting: [],
      patterns: [],
      footprint: undefined,
      pages: new Set(),
      pageDependent: interpretation.readsPage && invocation.scope.uid !== invocation.page.scope.uid,
      complete: false,
      visited: false,
      paints: new Map(),
      heights: new Map(),
      bound: new Map(),
    };
    this.reachKeys.set(key, reach);
    this.reaches.push(reach);
    return { reach, fresh: true };
  }

  /** What a page-dependent reach is visited again for: in plan mode the page's resources, which pages that share one resource dictionary convert alike, and in intents mode the page, whose direct shadings the shading plans copy for each page. */
  private binding(page: PageRoot): number {
    return this.mode === 'plan' ? page.scope.uid : page.index;
  }

  private activeDo(stack: ReadonlyArray<Frame>, id: string): boolean {
    // ISO 32000-1:2008, 8.10.1: a form that paints itself through Do operators alone never ends, while a cycle through a pattern or glyph ends where its state repeats.
    for (let index = stack.length - 1; index >= 0; index--) {
      const frame = stack[index];
      if (frame === undefined) {
        break;
      }
      if (frame.reach.invocation.id === id) {
        return true;
      }
      if (frame.edge !== 'do') {
        return false;
      }
    }
    return false;
  }

  /** Visits `root` and everything it paints, depth first with an explicit stack so that nesting does not deepen the call stack. */
  visit(root: Invocation, bytes?: StreamBytes): Reach | undefined {
    const found = this.reachOf(root, bytes);
    if (found === undefined) {
      return undefined;
    }
    const stack: Array<Frame> = [];
    // A root reached before, such as an appearance that annotations on several pages name, is visited again only for a page whose resources it reaches.
    const { reach: rootReach, fresh } = found.fresh ? found : this.bound(found.reach, root);
    if (!fresh) {
      return rootReach;
    }
    this.enter(stack, rootReach, { edge: 'root', depth: 0, invocation: root, site: undefined });
    while (stack.length > 0) {
      const frame = stack.at(-1);
      if (frame === undefined) {
        break;
      }
      const child = frame.children[frame.next];
      if (child === undefined) {
        // The patterns that its Do and text-showing operators paint with are known once what they paint is.
        if (!frame.deferred) {
          frame.deferred = true;
          if (this.deferredPatterns(frame)) {
            continue;
          }
        }
        stack.pop();
        frame.reach.complete = true;
        const paints = this.paintsOf(frame);
        frame.reach.paints.set(this.binding(frame.invocation.page), paints);
        frame.reach.heights.set(this.binding(frame.invocation.page), frame.below);
        const parent = stack.at(-1);
        if (parent !== undefined) {
          parent.below = Math.max(parent.below, frame.below + 1);
        }
        if (parent !== undefined && frame.reach.pageDependent) {
          parent.reach.pageDependent = true;
        }
        addPaints(parent, frame.site, paints);
        continue;
      }
      frame.next++;
      if (child.edge === 'do' && this.activeDo(stack, child.invocation.id)) {
        throw new ResourceLimitError('recursive-form', 'recursive form XObject conversion is unsupported');
      }
      if (frame.depth + 1 > this.internals.maxNesting) {
        throw new ResourceLimitError('max-nesting', `content that carriers paint nests deeper than maxNesting (${String(this.internals.maxNesting)})`);
      }
      const reached = this.reachOf(child.invocation);
      if (reached === undefined) {
        const shape = this.shapes.get(child.invocation.id);
        const paint = shape === undefined ? undefined : this.shapePaint(child.invocation.id, shape, child.invocation.scope, child.invocation.page.scope);
        addPaints(frame, child.site, paint);
        if (paint !== undefined && pageStencil(paint, child.invocation.page.scope, frame.reach.invocation.scope)) {
          frame.reach.pageDependent = true;
        }
        continue;
      }
      const bound = reached.fresh ? reached : this.bound(reached.reach, child.invocation);
      const { reach } = bound;
      if (frame.first && child.edge === 'do' && child.use !== undefined) {
        frame.reach.dos.push({ use: child.use, child: reach });
      }
      if (frame.first && child.edge === 'pattern' && child.name !== undefined) {
        frame.reach.patterns.push({ name: hex(child.name), child: reach });
      }
      // A tiling pattern without Resources, which this scan accepts although ISO 32000-1:2008, Table 75 requires them, looks its names up in the scope of the content that paints it, and so in Resources written for that content, and so does a form without them in content that nothing paints; one that content paints looks them up in the page's resources whatever Resources the content that paints it is given (7.8.3).
      if (
        frame.first &&
        !child.invocation.ownResources &&
        child.invocation.scope.uid === frame.invocation.scope.uid &&
        (child.edge === 'pattern' || (child.edge === 'do' && !looksUpInPage(child.invocation)))
      ) {
        frame.reach.inheriting.push(reach);
      }
      // A reach is page dependent when content below it names a page's resources that it does not, or when it is part of a cycle, whose other reaches are not complete.
      if (!reach.complete && !bound.fresh) {
        frame.reach.pageDependent = true;
      } else if ((child.invocation.scope.page && child.invocation.scope.uid !== frame.reach.invocation.scope.uid) || reach.pageDependent) {
        frame.reach.pageDependent = true;
      }
      if (bound.fresh) {
        this.enter(stack, reach, { edge: child.edge, depth: frame.depth + 1, invocation: child.invocation, site: child.site });
      } else {
        // Content reached again nests below this content as deep as it did where it was visited, which a reach still being visited, part of a cycle, already does on the stack.
        const below = reach.complete ? this.heightFor(reach, child.invocation.page) : 0;
        if (frame.depth + 1 + below > this.internals.maxNesting) {
          throw new ResourceLimitError('max-nesting', `content that carriers paint nests deeper than maxNesting (${String(this.internals.maxNesting)})`);
        }
        frame.below = Math.max(frame.below, below + 1);
        // A reach that is still being visited is part of a cycle, whose paint is not known yet.
        addPaints(frame, child.site, reach.complete ? this.paintsFor(reach, child.invocation.page) : BOTH_PAINT);
      }
    }
    return rootReach;
  }

  /**
   * The reach that `invocation` visits the known reach `reach` as, and whether it is new: a page-dependent reach is visited again for each further page binding as a reach of its own, so that what its content paints there, the forms its Do operators paint among them, is kept apart from what it paints for other pages.
   * Any other reach, and one still being visited, is met as it is.
   */
  private bound(reach: Reach, invocation: Invocation): Reached {
    const binding = this.binding(invocation.page);
    if (!reach.complete || !reach.pageDependent || reach.pages.has(binding)) {
      return { reach, fresh: false };
    }
    const known = reach.bound.get(binding);
    if (known !== undefined) {
      return { reach: known, fresh: false };
    }
    const sibling: Reach = {
      index: this.reaches.length,
      invocation,
      interpretation: reach.interpretation,
      dos: [],
      inheriting: [],
      patterns: [],
      footprint: undefined,
      pages: new Set(),
      pageDependent: true,
      complete: false,
      visited: false,
      paints: new Map(),
      heights: new Map(),
      bound: new Map(),
    };
    reach.bound.set(binding, sibling);
    this.reaches.push(sibling);
    return { reach: sibling, fresh: true };
  }

  /**
   * Throws where the Do operators of the reaches found paint one another in a cycle, which no state change ends (ISO 32000-1:2008, 8.10.1).
   * The stack check during the visit sees only the forms painted since the last pattern or glyph, so a form that a pattern's content reached first and that Do operators reach again from its memo is found here, in one pass over the Do operators of every reach.
   */
  rejectRecursion(): void {
    const states = new Map<Reach, 'active' | 'done'>();
    for (const root of this.reaches) {
      if (states.has(root)) {
        continue;
      }
      states.set(root, 'active');
      const stack: Array<{ readonly reach: Reach; next: number }> = [{ reach: root, next: 0 }];
      while (stack.length > 0) {
        const top = stack.at(-1);
        if (top === undefined) {
          break;
        }
        const edge = top.reach.dos[top.next];
        if (edge === undefined) {
          stack.pop();
          states.set(top.reach, 'done');
          continue;
        }
        top.next++;
        const state = states.get(edge.child);
        if (state === 'active') {
          throw new ResourceLimitError('recursive-form', 'recursive form XObject conversion is unsupported');
        }
        if (state === undefined) {
          states.set(edge.child, 'active');
          stack.push({ reach: edge.child, next: 0 });
        }
      }
    }
  }

  private enter(stack: Array<Frame>, reach: Reach, place: { edge: Edge; depth: number; invocation: Invocation; site: number | undefined }): void {
    const { edge, depth, invocation, site } = place;
    const first = !reach.visited;
    reach.visited = true;
    reach.pages.add(this.binding(invocation.page));
    if (this.phase === 'painted') {
      this.painted.add(invocation.id);
    }
    const { interpretation } = reach;
    const charged = interpretation.entered;
    const sink = this.sites(invocation, interpretation, charged);
    interpretation.entered = true;
    if (sink.pageDependent) {
      reach.pageDependent = true;
    }
    stack.push({ reach, invocation, edge, first, children: sink.children, next: 0, depth, site, sitePaints: sink.paints, charged, deferred: false, below: 0 });
  }

  /** Follows the patterns that the Do and text-showing operators of `frame`'s content paint with, which are those whose colour what they paint paints with; whether it followed any. */
  private deferredPatterns(frame: Frame): boolean {
    const { invocation, sitePaints } = frame;
    if (invocation.follow !== 'all') {
      return false;
    }
    const { uses } = frame.reach.interpretation;
    const followed = new Set(uses.patternUses.map(name => hex(name)));
    const names: Array<Uint8Array> = [];
    const add = (color: SiteColor, paints: boolean): void => {
      if (paints && isPattern(color) && !followed.has(hex(color))) {
        followed.add(hex(color));
        names.push(color);
      }
    };
    for (const [site, colors] of [...uses.formUses, ...uses.textUses].map(use => use.colors).entries()) {
      const paints = sitePaints[site];
      add(colors.fill, paints?.fill ?? false);
      add(colors.stroke, paints?.stroke ?? false);
    }
    const before = frame.children.length;
    this.patternSites(invocation, names, {
      children: frame.children,
      paints: [],
      pageDependent: false,
      charge: steps => {
        if (frame.charged) {
          this.budget.charge(steps);
        }
      },
    });
    return frame.children.length > before;
  }

  /** How many levels of content nest below a complete reach on `page`, as `paintsFor` finds what it paints. */
  private heightFor(reach: Reach, page: PageRoot): number {
    const [first] = reach.heights.values();
    return reach.heights.get(this.binding(page)) ?? first ?? 0;
  }

  /** What a complete reach paints on `page`: a page-dependent reach was visited for the binding of every page that reaches it, and any other paints alike on every page. */
  private paintsFor(reach: Reach, page: PageRoot): Paints {
    const [first] = reach.paints.values();
    return reach.paints.get(this.binding(page)) ?? first ?? NO_PAINT;
  }

  /** Whether the content of `frame` paints with the colours it starts with: in its own paths and image masks, or through what a Do or text-showing operator paints while those colours are in force. */
  private paintsOf(frame: Frame): Paints {
    const { uses } = frame.reach.interpretation;
    let { fill, stroke } = uses.inheritedPaint;
    for (const [site, colors] of [...uses.formUses, ...uses.textUses].map(use => use.colors).entries()) {
      const paints = frame.sitePaints[site];
      fill ||= paints?.fill === true && colors.fill === 'inherited';
      stroke ||= paints?.stroke === true && colors.stroke === 'inherited';
    }
    return { fill, stroke };
  }

  /** The scope of page `index`'s resources, with the identity that the carrier listing and the shading plans give the page. */
  pageRoot(index: number, entry: PageEntry): PageRoot {
    const resources = effectiveResources(this.internals.objects, entry) ?? new PdfDictionaryEntries();
    // Pages that name or inherit one indirect Resources dictionary, or inherit one direct dictionary from a node of the page tree (ISO 32000-1:2008, 7.7.3.4), convert content in it alike, but the shading plans give each page its own copy of a direct shading, so shading intents are kept per page.
    const found = inherited(this.internals.objects, entry, { key: RESOURCES });
    const named = found?.value;
    let dictionary = `page:${String(index)}`;
    if (named?.kind === 'reference') {
      dictionary = `ref ${referenceKey(named)}`;
    } else if (found?.from !== undefined) {
      dictionary = `inherited ${referenceKey(found.from)}`;
    }
    const id = this.mode === 'plan' ? dictionary : `page:${String(index)}`;
    return {
      index,
      reference: entry.reference,
      scope: this.scope(resources, {
        id,
        dictionary,
        holder: pageHolderKey(index),
        useScope: referenceKey(entry.reference),
        page: true,
      }),
    };
  }

  /** Visits page `index`: its contents and each appearance stream of its annotations, which start in the default graphics state. */
  visitPage(index: number): void {
    const entry = this.internals.pages[index];
    if (entry === undefined) {
      return invalid('page entry is missing');
    }
    const page = this.pageRoot(index, entry);
    const content = pageContent(this.internals, entry);
    if (content.problems.length > 0) {
      throw new ValidationError(
        `page content cannot be read: ${content.problems.map(problem => problem.detail).join('; ')}`,
        this.mode === 'plan' ? 'color-operator' : 'color-space',
      );
    }
    const start = PAGE_START;
    const root: Invocation = {
      kind: 'page',
      id: `page:${String(index)}`,
      reference: entry.reference,
      stream: undefined,
      scope: page.scope,
      ownResources: true,
      start,
      owner: start,
      page,
      fallback: false,
      follow: 'all',
    };
    const reach = this.visit(root, combineContentStreams(content.streams));
    if (reach !== undefined) {
      this.pageReaches.push(reach);
    }
    const annotations = this.lookUp(entriesOf(this.lookUp(entry.reference))?.get(ANNOTS));
    for (const annotation of annotations?.kind === 'array' ? annotations.items : []) {
      const appearances = this.dictionary(entriesOf(this.lookUp(annotation))?.get(AP));
      // ISO 32000-1:2008, Table 168: each appearance entry is a stream or a subdictionary of streams keyed by appearance state.
      for (const state of appearances === undefined ? [] : APPEARANCE_STATES) {
        const value = appearances?.get(state);
        const found = this.lookUp(value);
        if (found?.kind !== 'dictionary') {
          this.visitAppearance(page, value, start, false);
          continue;
        }
        for (const [, item] of found.entries.entries()) {
          this.visitAppearance(page, item, start, true);
        }
      }
    }
  }

  private visitAppearance(page: PageRoot, value: PdfDirectObject | undefined, start: Start, variant: boolean): void {
    const stream = value?.kind === 'reference' ? this.lookUp(value) : undefined;
    if (value?.kind !== 'reference') {
      return;
    }
    if (stream?.kind !== 'stream') {
      // ISO 32000-1:2008, Table 168: an appearance subdictionary maps appearance states to appearance streams, so conversion refuses an entry that is not one; finding shading intents only skips it.
      if (variant && this.mode === 'plan') {
        throw new ValidationError('appearance is not a stream', 'color-space');
      }
      return;
    }
    const own = this.resourcesScope(stream.dictionary.get(RESOURCES), referenceKey(value));
    this.visit({
      kind: 'appearance',
      id: referenceKey(value),
      reference: value,
      stream,
      scope: own ?? page.scope,
      ownResources: own !== undefined,
      start,
      owner: start,
      page,
      fallback: false,
      follow: 'all',
    });
  }

  /** Visits a carrier that nothing painted, from its own start. */
  visitFallback(spec: { kind: 'pattern' | 'glyph'; reference: PdfReference; stream: PdfStream; scope: Scope; ownResources: boolean; page: PageRoot }): void {
    // A carrier that content paints keeps the conversion painting gives it, and one that nothing paints keeps the first, so each is visited from one fallback root.
    const id = referenceKey(spec.reference);
    if (this.painted.has(id) || this.fallbacks.has(id)) {
      return;
    }
    this.fallbacks.add(id);
    // Conversion converts such a pattern and the forms it paints, and such a glyph, in the default state; the shading scan follows everything, from a start whose intent it does not know.
    let follow: Invocation['follow'] = 'all';
    if (this.mode === 'plan') {
      follow = spec.kind === 'pattern' ? 'forms' : 'none';
    }
    const start: Start = { state: DEFAULT_STATE, font: OTHER_FONT, intentKnown: this.mode === 'plan' };
    this.visit({
      ...spec,
      id: referenceKey(spec.reference),
      start,
      owner: start,
      fallback: true,
      follow,
    });
  }

  /** Visits glyph procedure `value` from its own start when no earlier root reached it, looking it up only then. */
  fallbackGlyph(value: PdfDirectObject, place: { scope: Scope; ownResources: boolean; page: PageRoot }): void {
    if (value.kind !== 'reference') {
      return;
    }
    const id = referenceKey(value);
    if (this.painted.has(id) || this.fallbacks.has(id) || this.shapes.has(id)) {
      return;
    }
    const stream = this.lookUp(value);
    if (stream?.kind === 'stream') {
      this.visitFallback({ kind: 'glyph', reference: value, stream, ...place });
    }
  }

  /** The decoded length of the stream with id `id`, as its first read found it. */
  lengthOf(id: string): number {
    return this.facts.get(`${id}\u0001content`)?.decoded ?? 0;
  }

  fallbackScope(entries: PdfDictionaryEntries): Scope {
    let id = this.fallbackScopes.get(entries);
    if (id === undefined) {
      id = `visit ${String(this.nextNumber++)}`;
      this.fallbackScopes.set(entries, id);
    }
    return this.scope(entries, { id, dictionary: id, holder: id, useScope: id, page: false });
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
      const own = this.resourcesScope(pattern.dictionary.get(RESOURCES), referenceKey(value));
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
      const entries = entriesOf(this.walkRead(value));
      if (entries === undefined || !nameIs(this.walkRead(entries.get(SUBTYPE)), 'Type3')) {
        continue;
      }
      // A glyph that nothing shows paints nothing, so it keeps the conversion it had before shown glyphs were followed: with its font's Resources, or the resource dictionary that names a font without them.
      const own = this.dictionary(entries.get(RESOURCES));
      this.fallbackFont(entries, value, { scope: own === undefined ? scope : this.fallbackScope(own), ownResources: own !== undefined, page });
    }
  }

  /** `value`, or the object it refers to, as the walk for carriers that nothing paints reads it, refusing an object that cannot be read. */
  private walkRead(value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.lookUp(value);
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
    return [...(entriesOf(this.walkRead(value))?.entries() ?? [])].map(([, item]) => item);
  }

  /**
   * Gives a fallback root to every coloured tiling pattern and d0 glyph that page `page` reaches through its resources and its annotations' appearances, walking as `walkResources` does: through the Font, XObject, Pattern and ExtGState categories of each resource dictionary to the Resources of Type 3 fonts, forms, patterns and soft-mask groups, and to those of the appearance streams of the page's annotations (ISO 32000-1:2008, Table 168), each dictionary given its roots when the walk reaches it.
   * Every page shares the record of what the walk went through, so a resource dictionary, holder, font or category that pages share is gone through once for the scan.
   * Throws ValidationError `unreadable-resource` for an object the walk cannot read.
   */
  fallbackWalk(page: PageRoot): void {
    const items: Array<WalkItem> = [{ kind: 'resources', key: `page ${String(page.scope.dictionary)}`, value: pdfDictionary(page.scope.entries) }];
    const annotations = this.walkRead(entriesOf(this.walkRead(page.reference))?.get(ANNOTS));
    for (const annotation of annotations?.kind === 'array' ? annotations.items : []) {
      const appearances = entriesOf(this.walkRead(entriesOf(this.walkRead(annotation))?.get(AP)));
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
        const resources = this.firstWalk(item.key) ? entriesOf(this.walkRead(item.value)) : undefined;
        if (resources !== undefined) {
          this.walkDictionary(resources, page, items);
        }
        continue;
      }
      if (!this.firstWalk(reference === undefined ? undefined : `${item.kind} ${reference}`)) {
        continue;
      }
      const entries = entriesOf(this.walkRead(item.value));
      // ISO 32000-1:2008, Table 112: a Type 3 font without Resources looks its names up in the page's resources, which the walk goes through already.
      if (item.kind === 'font' && !nameIs(this.walkRead(entries?.get(SUBTYPE)), 'Type3')) {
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
      const state = entriesOf(this.walkRead(value));
      const font = this.walkRead(state?.get(FONT));
      return { font: font?.kind === 'array' ? [font.items[0]] : [], mask: entriesOf(this.walkRead(state?.get(SOFT_MASK))) };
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
    for (const [, glyph] of this.dictionary(entries.get(CHAR_PROCS))?.entries() ?? []) {
      this.fallbackGlyph(glyph, place);
    }
  }
}

/**
 * The rendering intents with which content paints shadings, found by following, from every page and annotation appearance, the forms that content paints, the coloured tiling patterns it paints with and the d0 glyphs of Type 3 fonts its text shows, each in the graphics state it starts in, and then the patterns and glyphs of carriers that nothing paints from their own start, where only intents their content selects are known and the shading patterns it selects take none.
 * A direct shading or shading pattern is recorded under the page or carrier key of the resource dictionary its name resolves in, as the shading plans key it.
 * Throws ValidationError `color-space` when one shading is painted with different intents.
 */
const scanShadingIntents = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  budget: WorkBudget,
  inherited: ReadonlySet<string> = new Set(),
): ShadingIntents => {
  const internals = requireInternals(document);
  const scan = new PaintScan(document, internals, { options, mode: 'intents', budget, cache: spaceCache(), inherited });
  const seen = carrierSeen();
  const listed: Array<{ readonly page: number; readonly carriers: ReadonlyArray<ResourceCarrier> }> = [];
  let shaded = false;
  const categories = new CategoryWalk({ deref: value => scan.lookUp(value) });
  const names = (resources: PdfDictionaryEntries): boolean => {
    if (resources.has(SHADING)) {
      return true;
    }
    return [...categories.entries(resources, PATTERN)].some(([, value]) => integerIs(scan.lookUp(entriesOf(scan.lookUp(value))?.get(PATTERN_TYPE)), 2));
  };
  for (const { index, entry, entries: resources, first } of pageResources(internals)) {
    const carriers = resourceCarriers(internals, { index, reference: entry.reference, resources }, seen);
    listed.push({ page: index, carriers });
    shaded ||= (first && names(resources)) || carriers.some(carrier => names(carrier.resources));
  }
  // Content can paint a shading only when some page or carrier names one, so documents without one do not pay for reading every carrier.
  if (!shaded) {
    return scan.intents;
  }
  for (let index = 0; index < document.pageCount; index++) {
    scan.visitPage(index);
  }
  scan.phase = 'fallback';
  for (const { page, carriers } of listed) {
    const entry = internals.pages[page];
    if (entry === undefined) {
      continue;
    }
    const root = scan.pageRoot(page, entry);
    for (const carrier of carriers) {
      const { owner } = carrier;
      const scope = scan.ownScope(carrier.resources, carrier.key);
      for (const object of carrier.objects) {
        if (
          carrier.role === 'tiling-pattern' &&
          object.kind === 'stream' &&
          owner.kind === 'object' &&
          integerIs(scan.lookUp(object.dictionary.get(PAINT_TYPE)), 1)
        ) {
          scan.visitFallback({ kind: 'pattern', reference: owner.reference, stream: object, scope, ownResources: true, page: root });
        } else if (carrier.role === 'type3') {
          const entries = entriesOf(object);
          if (entries !== undefined) {
            scan.fallbackFont(entries, owner.kind === 'object' ? owner.reference : undefined, { scope, ownResources: true, page: root });
          }
        }
      }
    }
  }
  scan.rejectRecursion();
  return scan.intents;
};

/** The intents that `scanShadingIntents` finds for shadings, or none where the options give every shading one intent; within `maxCarrierScanSteps` steps when no budget is given. */
export const shadingIntents = (document: LoadedDocument, options: RewriteColorOptions, budget?: WorkBudget, inherited?: ReadonlySet<string>): ShadingIntents =>
  options.intent === undefined || options.intent === 'document'
    ? scanShadingIntents(document, options, budget ?? carrierScanBudget(options.maxCarrierScanSteps), inherited)
    : { indirect: new Map(), direct: new Map(), patterns: new Map(), directPatterns: new Map() };

const NO_OWN_IMAGES: ReadonlyMap<number, string> = new Map();

const sharedCarrier = (): UnsupportedFeatureError =>
  new UnsupportedFeatureError('a pattern, appearance or Type 3 glyph is painted in ways that convert it differently', 'shared-carrier');

/** Decides, from the outputs of the reaches the plan scan found, which converted forms to write and which conversion each carrier keeps. */
class Planner {
  readonly forms: Array<PlannedForm> = [];
  private readonly scan: PaintScan;
  private readonly streams = new Map<string, Array<Reach>>();
  private readonly keys = new Map<Reach, number>();
  /** The id of each distinct key text: a key names the conversions its Do operators paint by their ids, so its length is that of its list of Do operators however deep they nest. */
  private readonly keyIds = new Map<string, number>();
  private readonly pinned = new Set<string>();
  private readonly spans = new Map<string, boolean>();
  private readonly groups = new Map<string, Map<number, Reach>>();
  private readonly originals = new Map<string, number>();
  private readonly planned = new Map<string, PlannedForm>();
  private readonly written = new Set<Interpretation>();
  /** As `deep` gives them. */
  private readonly deeps = new Map<Reach, number>();
  private readonly deepIds = new Map<string, number>();
  /** The inline images of each stream, by their place in it, that keep the space they name. */
  private readonly keptImages = new Map<string, Set<number>>();
  /** What the interpretations of those streams write, with how many images they kept then. */
  private readonly keeping = new Map<Interpretation, { readonly kept: number; readonly conversion: Conversion | undefined }>();

  constructor(scan: PaintScan) {
    this.scan = scan;
    for (const reach of scan.reaches) {
      const list = this.streams.get(reach.invocation.id) ?? [];
      list.push(reach);
      this.streams.set(reach.invocation.id, list);
    }
  }

  get streamReaches(): ReadonlyMap<string, ReadonlyArray<Reach>> {
    return this.streams;
  }

  /** The reaches of a stream that decide its conversion: those that painted content reached, or, for a stream that nothing paints, those of the carriers that name it. */
  relevant(id: string): Array<Reach> {
    const reaches = this.streams.get(id) ?? [];
    const painted = reaches.filter(reach => !reach.invocation.fallback);
    return painted.length > 0 ? painted : reaches;
  }

  isForm(id: string): boolean {
    return (this.streams.get(id) ?? []).some(reach => reach.invocation.kind === 'form');
  }

  /** What the interpretation of `reach` writes, with the images of its stream that keep the space they name as they are. */
  conversion(reach: Reach): Conversion | undefined {
    const { invocation, interpretation } = reach;
    const { output } = interpretation;
    const images = this.keptImages.get(invocation.id);
    if (output === undefined || images === undefined || [...output.ownImages.keys()].every(place => !images.has(place))) {
      return output;
    }
    let known = this.keeping.get(interpretation);
    if (known?.kept !== images.size) {
      known = { kept: images.size, conversion: this.scan.convertedKeeping(reach, new Set(images)) };
      this.keeping.set(interpretation, known);
    }
    return known.conversion;
  }

  /** Whether the conversion of `reach` adds overprint states or image XObjects to its resources. */
  private addsResources(reach: Reach): boolean {
    const conversion = this.conversion(reach);
    return conversion !== undefined && (conversion.overprintAdjustments > 0 || conversion.newInlineImages.length > 0);
  }

  /** The id that two reaches of a stream share exactly when they write the same conversion of it: the output of its interpretation and the conversions of the forms its Do operators paint, and, when its conversion takes its scope's resources with it, the values its content looks up there. */
  key(reach: Reach): number {
    // Do operators nest as deep as content does, so the forms they paint are keyed first from an explicit stack.
    const pending: Array<{ readonly reach: Reach; expanded: boolean }> = [{ reach, expanded: false }];
    while (pending.length > 0) {
      const top = pending.at(-1);
      if (top === undefined) {
        break;
      }
      if (this.keys.has(top.reach)) {
        pending.pop();
        continue;
      }
      if (!top.expanded) {
        top.expanded = true;
        for (const { child } of top.reach.dos) {
          if (!this.keys.has(child)) {
            pending.push({ reach: child, expanded: false });
          }
        }
        continue;
      }
      pending.pop();
      const { invocation, dos } = top.reach;
      const spans = this.pinned.has(invocation.id) && this.spansScopes(invocation.id);
      // A form whose conversion adds overprint states or image XObjects is written with Resources made from one scope for every scope it is painted in, and paints through them the forms of that scope, so those are told apart by their conversions alone; any other form may keep looking its names up in each scope.
      const written = spans && this.addsResources(top.reach);
      // A form without Resources of its own that is given none looks each name up where it is painted, and a form painted there that took no copy keeps its original, which a form given none can only name, so the forms its Do operators paint tell its conversions nothing apart, whichever forms they are.
      const looksUp = !invocation.ownResources && !this.pinned.has(invocation.id);
      const children = looksUp
        ? ''
        : dos
            .map(({ child }) => {
              const key = String(this.keys.get(child) ?? -1);
              return written ? key : `${child.invocation.id}:${key}`;
            })
            .join(',');
      const pin = spans ? String(this.scan.footprint(top.reach)) : '';
      const text = `${String(this.conversion(top.reach)?.id ?? -1)}|${children}|${pin}`;
      let id = this.keyIds.get(text);
      if (id === undefined) {
        id = this.keyIds.size;
        this.keyIds.set(text, id);
      }
      this.keys.set(top.reach, id);
    }
    return this.keys.get(reach) ?? -1;
  }

  /** The reaches of each distinct conversion of stream `id`, first reached first. */
  private groupsOf(id: string): Map<number, Reach> {
    let groups = this.groups.get(id);
    if (groups === undefined) {
      groups = new Map();
      for (const reach of this.relevant(id)) {
        const key = this.key(reach);
        if (!groups.has(key)) {
          groups.set(key, reach);
        }
      }
      this.groups.set(id, groups);
    }
    return groups;
  }

  /** Decides which conversion each stream keeps, refusing a form that needs more than one where it cannot have copies, as `carrier` refuses a pattern, appearance or glyph. */
  plan(): void {
    let conflicts = this.decide();
    while (conflicts.length > 0 && this.keepNames(conflicts)) {
      // Every reach is keyed again.
      this.scan.budget.charge(this.scan.reaches.length);
      conflicts = this.decide();
    }
    if (conflicts.some(([reach]) => reach !== undefined && this.isForm(reach.invocation.id))) {
      throw sharedCarrier();
    }
  }

  /**
   * Has inline images keep the space they name, which the passes over the resources convert as a definition, in the streams of `conflicts` and of the forms and patterns that those paint: the images that the places which paint a stream convert differently, or when there are none every image, so that a document in which no other colour needs two conversions of one stream is not refused.
   * Whether any image keeps its space that did not before.
   */
  private keepNames(conflicts: ReadonlyArray<ReadonlyArray<Reach>>): boolean {
    const streams = new Set<string>();
    const found = new Set(conflicts.flat());
    // A set iterates over what is added to it on the way.
    for (const reach of found) {
      streams.add(reach.invocation.id);
      for (const { child } of [...reach.dos, ...reach.patterns]) {
        found.add(child);
      }
    }
    for (const every of [false, true]) {
      let changed = false;
      for (const id of streams) {
        const [first, ...others] = this.relevant(id).map(reach => this.conversion(reach)?.ownImages ?? NO_OWN_IMAGES);
        const places = new Set([first, ...others].flatMap(images => [...(images?.keys() ?? [])]));
        const kept = this.keptImages.get(id) ?? new Set();
        for (const place of places) {
          if (every || others.some(images => images.get(place) !== first?.get(place))) {
            kept.add(place);
            changed = true;
          }
        }
        if (kept.size > 0) {
          this.keptImages.set(id, kept);
        }
      }
      if (changed) {
        return true;
      }
    }
    return false;
  }

  /** Decides which forms take Resources of their own and which conversion each original keeps, and gives the reaches of each stream that must share one conversion and do not: of the forms or, where all of those do, of the patterns, appearances and glyphs. */
  private decide(): ReadonlyArray<ReadonlyArray<Reach>> {
    this.pinned.clear();
    this.originals.clear();
    this.deeps.clear();
    const forms = [...this.streams.keys()].filter(id => this.isForm(id));
    // A form without Resources that writes Resources of its own takes those of the scope it was converted in, so scopes that hold different values for the names it looks up get copies of their own; it writes them when it adds overprint states or image XObjects, or names a form that has more than one copy.
    // Each pass after the first follows one that pinned a form; a third pass or later follows pins that other pins caused, and keys every reach again, which is charged.
    for (let changed = true, pass = 0; changed; pass++) {
      changed = false;
      if (pass > 1) {
        this.scan.budget.charge(this.scan.reaches.length);
      }
      this.keys.clear();
      this.groups.clear();
      for (const id of forms) {
        const reaches = this.relevant(id);
        if (this.pinned.has(id) || reaches.some(reach => reach.invocation.ownResources)) {
          continue;
        }
        const pin = reaches.some(reach => this.addsResources(reach) || reach.dos.some(({ child }) => this.groupsOf(child.invocation.id).size > 1));
        if (pin) {
          this.pinned.add(id);
          changed = true;
        }
      }
    }
    const fixed = new Map<string, Array<Reach>>();
    // Whether a stream's Do operators can name a copy is decided once for the stream, from all its reaches.
    for (const [id, reaches] of this.streams) {
      if (reaches[0]?.invocation.kind === 'page' || this.isForm(id) || this.renamable(id)) {
        continue;
      }
      for (const carrier of reaches) {
        for (const { child } of carrier.invocation.fallback ? [] : carrier.dos) {
          const list = fixed.get(child.invocation.id) ?? [];
          list.push(child);
          fixed.set(child.invocation.id, list);
        }
      }
    }
    const conflicts = forms.flatMap(id => {
      const required = this.chooseOriginal(id, fixed.get(id) ?? []);
      return required.length === 0 ? [] : [required];
    });
    if (conflicts.length > 0) {
      return conflicts;
    }
    return [...this.streams].flatMap(([id, [reach]]) =>
      reach === undefined || reach.invocation.kind === 'page' || this.isForm(id) || !this.disagrees(id) ? [] : [this.relevant(id)],
    );
  }

  /**
   * Whether the Do operators of the pattern or appearance `id` can name a copy of a form: a glyph's cannot, and neither can those of a carrier without Resources of its own that content paints in resource dictionaries that hold different values for the names it looks up, because the Resources written for it from one of them would change what it paints in the others.
   * ISO 32000-1:2008, Table 112: a glyph looks its names up in its font's or its page's resources, never in a dictionary of its own.
   */
  renamable(id: string): boolean {
    const reaches = this.relevant(id);
    const [first] = reaches;
    if (first === undefined || first.invocation.kind === 'glyph') {
      return false;
    }
    // Content that paints no form has no Do operator to rename, so its scopes are not compared for it.
    return reaches.every(reach => reach.dos.length === 0) || this.takesResources(id);
  }

  /** Whether the reaches of stream `id` that decide its conversion look its names up in more than one resource dictionary, which a stream with Resources of its own never does. */
  private spansScopes(id: string): boolean {
    let spans = this.spans.get(id);
    if (spans === undefined) {
      const reaches = this.relevant(id);
      const [first] = reaches;
      spans = first !== undefined && reaches.some(reach => reach.invocation.scope.uid !== first.invocation.scope.uid);
      this.spans.set(id, spans);
    }
    return spans;
  }

  /** Whether Resources written for stream `id` from the scope of one of its reaches serve every reach: its reaches share one resource dictionary, or they find equal values for every name it looks up. */
  private takesResources(id: string): boolean {
    const [first, ...others] = this.relevant(id);
    if (first === undefined || !this.spansScopes(id)) {
      return true;
    }
    const footprint = this.scan.footprint(first);
    return others.every(reach => this.scan.footprint(reach) === footprint);
  }

  /**
   * Chooses the conversion that the original of form `id` keeps, or gives the reaches that need it when those convert it differently.
   * A Do operator that cannot name a copy, as those of `fixed` cannot, needs the original of the form it names, and an annotation, a Pattern category or CharProcs names its appearance, pattern or glyph by the original object, so those uses keep the original.
   */
  private chooseOriginal(id: string, fixed: ReadonlyArray<Reach>): ReadonlyArray<Reach> {
    const reaches = [...fixed, ...this.relevant(id).filter(({ invocation }) => invocation.kind !== 'form')];
    const required = new Set(reaches.map(reach => this.key(reach)));
    if (required.size > 1) {
      return reaches;
    }
    const [original] = required.size === 0 ? this.groupsOf(id).keys() : required;
    if (original !== undefined) {
      this.originals.set(id, original);
    }
    return [];
  }

  /** The planned form `reach` converts to, planned after the forms its Do operators paint. */
  formOf(reach: Reach): PlannedForm {
    const pending: Array<{ readonly reach: Reach; expanded: boolean }> = [{ reach, expanded: false }];
    let result: PlannedForm | undefined;
    while (pending.length > 0) {
      const top = pending.at(-1);
      if (top === undefined) {
        break;
      }
      const id = `${top.reach.invocation.id}\u0001${String(this.key(top.reach))}`;
      const known = this.planned.get(id);
      if (known !== undefined) {
        pending.pop();
        result = known;
        continue;
      }
      if (!top.expanded) {
        top.expanded = true;
        for (const { child } of top.reach.dos) {
          pending.push({ reach: child, expanded: false });
        }
        continue;
      }
      pending.pop();
      result = this.create(top.reach);
      this.planned.set(id, result);
    }
    if (result === undefined) {
      return invalid('planned form is missing');
    }
    return result;
  }

  private create(reach: Reach): PlannedForm {
    const { invocation, interpretation } = reach;
    const key = this.key(reach);
    const representative = this.groupsOf(invocation.id).get(key) ?? reach;
    const { reference, stream } = invocation;
    const output = this.conversion(reach);
    if (reference === undefined || stream === undefined || output === undefined) {
      return invalid('planned form has no content');
    }
    const repeated = this.written.has(interpretation);
    this.written.add(interpretation);
    const form: PlannedForm = {
      reference,
      stream,
      resources: representative.invocation.scope.entries,
      scope: representative.invocation.scope.uid,
      page: invocation.page.scope.entries,
      start: interpretation.start,
      output,
      dos: this.dosOf(representative),
      clone: key !== this.originals.get(invocation.id),
      decodedLength: this.scan.lengthOf(invocation.id),
      repeated,
    };
    this.forms.push(form);
    return form;
  }

  /** The Do operators of `reach` and the planned forms they paint, which are planned already. */
  dosOf(reach: Reach): Array<PlannedDo> {
    return reach.dos.map(({ use, child }) => {
      const form = this.planned.get(`${child.invocation.id}\u0001${String(this.key(child))}`) ?? this.formOf(child);
      return { use, form };
    });
  }

  /** The reach whose conversion a pattern, appearance or glyph stream keeps, refusing one that painted content converts in more than one way. */
  carrier(id: string): Reach | undefined {
    if (this.disagrees(id)) {
      throw sharedCarrier();
    }
    return this.relevant(id)[0];
  }

  /** Whether painted content converts the pattern, appearance or glyph stream `id` in more than one way. */
  private disagrees(id: string): boolean {
    const reaches = this.relevant(id);
    const [first] = reaches;
    if (first === undefined || first.invocation.fallback) {
      return false;
    }
    // Overprint states and image XObjects that conversion adds are written into Resources of the carrier's own, made from the scope of the reach it keeps, and so is a Do renamed to name a copy.
    const writesResources = this.addsResources(first);
    const carrier = first.invocation.kind !== 'glyph';
    if (carrier && writesResources && !this.takesResources(id)) {
      return true;
    }
    const renamed = this.renamable(id) && first.dos.some(({ child }) => this.copied(child));
    // Through such Resources every reach paints the forms and patterns of the first reach's scope, which must then paint what its own would.
    const written = carrier && !first.invocation.ownResources && this.spansScopes(id) && (writesResources || renamed);
    return new Set(reaches.map(reach => (written ? String(this.deep(reach)) : this.carrierKey(reach)))).size > 1;
  }

  /** Whether a Do operator that reaches `child` paints a copy of the form, which takes a new name. */
  private copied(child: Reach): boolean {
    return this.key(child) !== this.originals.get(child.invocation.id);
  }

  /**
   * A small integer that two reaches share when everything their content paints is written alike: the output of their interpretation, the conversion of each form their Do operators paint, by its key, and what each coloured tiling pattern they paint with, by the name that selects it, writes, down to what those paint in turn.
   * A form without Resources of its own stands for its key alone, as it looks its names up in the page's resources whatever Resources the content that paints it is given, and a form that one of them needs a copy of makes it take Resources and a copy of its own, which its key shows.
   * A reach whose content paints content that paints it again stands for its place in the scan where that content meets it, which only it shares.
   */
  private deep(root: Reach): number {
    const pending: Array<{ readonly reach: Reach; expanded: boolean }> = [{ reach: root, expanded: false }];
    const active = new Set<Reach>();
    const children = (reach: Reach): Array<Reach> => [
      ...reach.dos.flatMap(({ child }) => (looksUpInPage(child.invocation) ? [] : [child])),
      ...reach.patterns.map(({ child }) => child),
    ];
    while (pending.length > 0) {
      const top = pending.at(-1);
      if (top === undefined) {
        break;
      }
      if (this.deeps.has(top.reach)) {
        pending.pop();
        continue;
      }
      if (!top.expanded) {
        top.expanded = true;
        active.add(top.reach);
        for (const child of children(top.reach)) {
          if (!this.deeps.has(child) && !active.has(child)) {
            pending.push({ reach: child, expanded: false });
          }
        }
        continue;
      }
      pending.pop();
      active.delete(top.reach);
      const token = (reach: Reach): string => String(this.deeps.get(reach) ?? `@${String(reach.index)}`);
      const dos = top.reach.dos.map(({ child }) => (looksUpInPage(child.invocation) ? String(this.key(child)) : `${String(this.key(child))}:${token(child)}`));
      const patterns = top.reach.patterns.map(({ name, child }) => `${name}=${token(child)}`).toSorted();
      const text = `${String(this.conversion(top.reach)?.id ?? -1)}|${dos.join(',')}|${patterns.join(',')}`;
      let id = this.deepIds.get(text);
      if (id === undefined) {
        id = this.deepIds.size;
        this.deepIds.set(text, id);
      }
      this.deeps.set(top.reach, id);
    }
    return this.deeps.get(root) ?? -1;
  }

  /**
   * The text that two reaches of a pattern, appearance or glyph share exactly when the one conversion written for it serves both: its output, and each Do operator, by its place in the content, whose name resolves there to a form that needs a copy, with that copy.
   * The name resolves in the reach's own resource dictionary, so reaches painted in different dictionaries can resolve it to different forms, or to none; a name that resolves to a form that keeps its original, or to nothing, keeps its name, whichever form that is.
   */
  private carrierKey(reach: Reach): string {
    const copies = reach.dos.flatMap(({ use, child }) => {
      const key = this.key(child);
      return key === this.originals.get(child.invocation.id) ? [] : [`${String(use.start)}:${child.invocation.id}:${String(key)}`];
    });
    return `${String(this.conversion(reach)?.id ?? -1)}|${copies.join(',')}`;
  }
}

/**
 * Plans the conversion of everything that pages and annotation appearances paint: each form XObject in each graphics state and resource scope it is painted in, the coloured tiling patterns content paints with and the d0 glyphs of Type 3 fonts its text shows, each in the state it starts in (ISO 32000-1:2008, 8.10.1, 8.7.3.1 and 9.6.5), and then the coloured tiling patterns and d0 glyphs that nothing paints, in the default state with their own Resources or, without them, the resources that name them.
 * Throws UnsupportedFeatureError with reason `shared-carrier` when painted content converts one pattern, appearance or glyph to different content or needs different copies of a form at one of its Do operators, where a name that resolves to a form that keeps its original, or to nothing, needs none, when Do operators that cannot name a copy need two conversions of one form, or when a pattern or appearance without Resources of its own whose conversion adds overprint states or image XObjects is painted in resource dictionaries that hold values for the names it looks up that differ, as `entryValue` compares them, or whose forms and patterns convert differently there; ValidationError `overprint-mode-change` or `color-operator` when a converted glyph that text shows would need an overprint state or an image XObject, which its font cannot name, while such a glyph that nothing shows is left as it is; ValidationError `color-operator` for unreadable content; and ResourceLimitError for a recursive form, content nested deeper than maxNesting, or repeated work past `budget`.
 */
export const scanPaint = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  budget: WorkBudget = carrierScanBudget(options.maxCarrierScanSteps),
  patternSpace?: PdfName,
): PaintPlan => {
  const internals = requireInternals(document);
  const cache = spaceCache();
  const scan = new PaintScan(document, internals, { options, mode: 'plan', budget, cache, patternSpace });
  for (let index = 0; index < document.pageCount; index++) {
    scan.visitPage(index);
  }
  scan.phase = 'fallback';
  for (let index = 0; index < document.pageCount; index++) {
    const entry = internals.pages[index];
    if (entry !== undefined) {
      scan.fallbackWalk(scan.pageRoot(index, entry));
    }
  }
  scan.rejectRecursion();
  const planner = new Planner(scan);
  planner.plan();
  const carriers: Array<PlannedCarrier> = [];
  for (const id of planner.streamReaches.keys()) {
    if (planner.isForm(id)) {
      for (const reach of planner.relevant(id)) {
        planner.formOf(reach);
      }
      continue;
    }
    const chosen = planner.carrier(id);
    const invocation = chosen?.invocation;
    const output = chosen === undefined ? undefined : planner.conversion(chosen);
    if (chosen === undefined || invocation === undefined || output === undefined || invocation.reference === undefined || invocation.stream === undefined) {
      continue;
    }
    const { kind } = invocation;
    if (kind === 'page' || kind === 'form') {
      continue;
    }
    // ISO 32000-1:2008, Table 112: glyph descriptions look names up in the font's Resources, or the page's when the font has none, never in the glyph stream, so a glyph cannot name the overprint states or image XObjects its conversion would add.
    // A glyph that nothing shows paints nothing, so such a glyph is left as it is rather than refused.
    if (kind === 'glyph' && invocation.fallback && (output.overprintAdjustments > 0 || output.newInlineImages.length > 0)) {
      continue;
    }
    if (kind === 'glyph' && output.overprintAdjustments > 0) {
      throw new ValidationError('a converted Type 3 glyph would need overprint states that its font cannot name', 'overprint-mode-change');
    }
    if (kind === 'glyph' && output.newInlineImages.length > 0) {
      throw new ValidationError('a converted Type 3 glyph would need an image XObject that its font cannot name', 'color-operator');
    }
    carriers.push({
      kind,
      reference: invocation.reference,
      stream: invocation.stream,
      resources: invocation.scope.entries,
      scope: invocation.scope.uid,
      page: invocation.page.scope.entries,
      start: chosen.interpretation.start,
      output,
      // A carrier whose Do operators cannot name a copy keeps every name, which then names an original that the plan keeps.
      dos: planner.renamable(id) ? planner.dosOf(chosen) : [],
    });
  }
  const pages = scan.pageReaches.map(reach => ({
    index: reach.invocation.page.index,
    reference: reach.invocation.page.reference,
    resources: reach.invocation.scope.entries,
    scope: reach.invocation.scope.uid,
    dos: planner.dosOf(reach),
  }));
  // ISO 32000-1:2008, 7.8.3 and Table 112: a form, or a glyph of a Type 3 font, without Resources of its own looks its names up in the resources of the page on which it is used, and a pattern or appearance without them in the scope of the content that paints it, so a copy that content without Resources paints is given a new name rather than the one that content looks up; pages that share one resource dictionary share these names, as they share the reaches that found them.
  const borrowed = new Map<number, Set<string>>();
  for (const { invocation, dos } of scan.reaches) {
    if (invocation.ownResources || invocation.kind === 'page') {
      continue;
    }
    const names = borrowed.get(invocation.scope.uid) ?? new Set();
    for (const { use } of dos) {
      names.add(hex(use.name));
    }
    borrowed.set(invocation.scope.uid, names);
  }
  const painted = scan.reaches.flatMap(({ invocation, interpretation }) =>
    invocation.fallback ? [] : [{ resources: invocation.scope.entries, uses: interpretation.uses.formUses }],
  );
  return { forms: planner.forms, pages, carriers, borrowed, painted, budget, cache, inherited: new Set(), written: new Set(), patternSpace };
};
