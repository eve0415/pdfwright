import type { ContentLimits, InterpreterLimits } from '../content/interpreterLimits.ts';
import type { OptionalContent } from '../content/optionalContent.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { UsedNames } from './resourceNames.ts';

import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { interpreterLimits } from '../content/interpreterLimits.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { referenceKey } from '../object/objectValues.ts';
import { readTransientContent } from '../parse/contentOperations.ts';

import { ResourceNameKeys } from './resourceNames.ts';

/** The operations and decoded content bytes a layer filter may read, with the bytes its render-mode wrappers add, as `renderPage`'s `maxOperations` and `maxContentBytes` bound what it interprets, with what the filter has read so far; one budget is shared by every stream a placement filters. */
export interface LayerFilterBudget extends Pick<InterpreterLimits, 'maxContentBytes' | 'maxOperations'> {
  operations: number;
  contentBytes: number;
}

/** Where a form is drawn: in content that a group the selection keeps makes optional, or in content outside any optional content. Under `unlayered: 'keep'` the two draw alike, so every form is filtered as `unlayered`. */
export type FormScope = 'in-kept-layer' | 'unlayered';

/** What one content stream draws once filtered. */
export interface FilteredContent {
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** The XObject names the renamed Do operators of `bytes` draw, each with the form variant or alternate image it draws; the XObject resources of the resource dictionary the stream reads have no entry of that name, so one is added to a copy of them. A name is unique within one XObject dictionary only, whichever resource dictionaries name it. */
  readonly names: ReadonlyMap<string, FormVariant | AlternateImage>;
}

/** An alternate image drawn in place of a base image its own OC entry hides (ISO 32000-1:2008, 8.9.5.4), one instance for each image. */
export interface AlternateImage {
  readonly image: PdfReference;
}

/** A form XObject filtered under the state it is drawn in, which every draw in an equal state shares. */
export interface FormVariant {
  /** The source form, whose dictionary the variant copies without its OC entry. */
  readonly form: PdfReference;
  readonly scope: FormScope;
  /** The render mode the form inherits from its caller, or undefined when the variant draws alike in every mode because no hidden show reads it (ISO 32000-1:2008, 8.10.1, 9.3.6, Table 106). */
  readonly renderMode: number | undefined;
  /** Whether the font the form inherits is a Type 3 font or one that cannot be resolved, or undefined when no hidden show reads it. */
  readonly type3: boolean | undefined;
  /** The resource dictionary the form's names resolve against: its own Resources, one instance for every form that holds one object by reference, or, without them, the page's (7.8.3). */
  readonly resources: PdfDictionaryEntries | undefined;
  /** What the form draws, or undefined when it keeps nothing, so that the Do drawing it is removed. */
  readonly content: FilteredContent | undefined;
  /** The operations and the content bytes the variant's pass counted, its nested forms and render-mode wrappers included, which every later draw of the variant counts again. */
  readonly operations: number;
  readonly contentBytes: number;
  /** How many forms deep the variant's nested forms go, and the most marked-content sequences it holds open at once, so that a later draw checks the nesting limits as its first pass did. */
  readonly height: number;
  readonly marked: number;
}

// The variants of one form in one scope, and what of the inherited text state they read, which is the same for every pass, since it depends only on the form's own operators.
interface FormEntry {
  readonly readsMode: boolean;
  readonly readsFont: boolean;
  readonly variants: Map<string, FormVariant>;
}

// The names made for variants and alternate images in one XObject dictionary, and the number of the next.
interface Names {
  readonly byVariant: Map<FormVariant | AlternateImage, string>;
  next: number;
}

/** What filtering the streams of one placement makes beyond their bytes, shared by every stream it filters: the form variants and the images whose OC and Alternates entries are dropped. */
export class LayerPlan {
  /** Every variant made, in the order of its first draw. */
  readonly variants: Array<FormVariant> = [];
  /** The images drawn in kept content or by a stream copied unfiltered whose dictionary has an OC entry (ISO 32000-1:2008, 8.11.3.3) or alternate images (8.9.5.4), by reference, which are copied without either: an alternate, which can name a group of its own (Table 91), is for a reader to draw in place of the image, and the selection draws the image. */
  readonly images: Map<string, PdfReference> = new Map();
  /** The alternate images drawn in place of hidden base images, by reference. */
  readonly alternates: Map<string, AlternateImage> = new Map();
  /** The keys `used` and every other set of resource names holds a name under. */
  readonly nameKeys: ResourceNameKeys = new ResourceNameKeys();
  /** The variants by form, scope and the inherited state they read. */
  readonly entries: Map<string, FormEntry> = new Map();
  /** The forms being filtered, by reference. */
  readonly active: Set<string> = new Set();
  /** The names made in each XObject dictionary, by its reference or, for one written directly, its identity, so that the resource dictionaries that name one share them and one copy of it can hold them all. */
  readonly names: Map<PdfDictionaryEntries | string | undefined, Names> = new Map();
  /** How many forms deep the pass is. */
  depth = 0;
  /** The resource names the operations each stream keeps look up, by the resource dictionary they are looked up in: the page's for the page and for a form without Resources (7.8.3), and a form's own otherwise. A form variant that keeps nothing adds none, since it is not drawn. */
  readonly used: Map<PdfDictionaryEntries, UsedNames> = new Map();
  /** The Resources of forms whose kept operations name a resource absent from them, whose copies keep every category whole but Properties, as qpdf's QPDFPageObjectHelper::removeUnreferencedResourcesHelper leaves such a dictionary unpruned; Properties keeps only the entries named, since a property list is reached only by a name that BDC or DP gives. */
  readonly unresolved: Set<PdfDictionaryEntries> = new Set();
  /** The resource dictionaries held by reference, by that reference, so that every holder naming one object reads one instance of it, however often the source reads the object again. */
  readonly shared: Map<string, PdfDictionaryEntries> = new Map();
}

/** What a layer filter reads its content with: the source's objects, the optional content reader that decides visibility, what happens to content outside any optional content, the budget it counts against and the plan it records form variants and images in. */
export interface LayerFilter {
  readonly document: Pick<DocumentInternals, 'objects' | 'maxNesting' | 'maxDecodedBytes'>;
  readonly optionalContent: OptionalContent;
  /** `keep` copies content whose visibility is `none` throughout; `drop` treats it as hidden. */
  readonly unlayered: 'keep' | 'drop';
  readonly budget: LayerFilterBudget;
  readonly plan: LayerPlan;
}

/** A budget with nothing read yet, with the limits and defaults of the content interpreter; a limit that is not a non-negative safe integer throws InvalidArgumentError naming `caller`. */
export const layerFilterBudget = (caller: string, options: Pick<ContentLimits, 'maxContentBytes' | 'maxOperations'>): LayerFilterBudget => {
  const { maxOperations, maxContentBytes } = interpreterLimits(caller, options);
  return { maxOperations, maxContentBytes, operations: 0, contentBytes: 0 };
};

/** The operations of one decoded content stream whose names `resources` resolves, the spaces that measure its inline images among them (ISO 32000-1:2008, 8.9.7). */
export const transientOperations = (
  { objects, maxNesting }: LayerFilter['document'],
  content: StreamBytes,
  resources: PdfDictionaryEntries | undefined,
): ReturnType<typeof readTransientContent> => {
  const components = inlineSpaceComponents(
    value => objects.deref(value),
    () => resources,
  );
  return readTransientContent([content], maxNesting, undefined, undefined, undefined, components);
};

export const tooManyOperations = (limit: number): ResourceLimitError =>
  new ResourceLimitError('max-operations', `the filtered content has more than maxOperations (${String(limit)}) content operations`);

export const tooManyBytes = (limit: number): ResourceLimitError =>
  new ResourceLimitError('max-content-bytes', `the filtered content is more than maxContentBytes (${String(limit)} bytes)`);

/** The resource dictionary a stream or font holds as its own Resources entry `value`, resolved to `object`: for a reference, the instance the plan first read of it. */
export const ownResources = (plan: LayerPlan, value: PdfDirectObject | undefined, object: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (object?.kind !== 'dictionary') {
    return undefined;
  }
  if (value?.kind !== 'reference') {
    return object.entries;
  }
  const key = referenceKey(value);
  const known = plan.shared.get(key);
  if (known !== undefined) {
    return known;
  }
  plan.shared.set(key, object.entries);
  return object.entries;
};
