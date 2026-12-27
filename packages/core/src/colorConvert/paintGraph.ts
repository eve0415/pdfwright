import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { Conversion } from './paintPlan.ts';
import type { ColorEntryState, ContentUses, FormUse } from './rewriteContent.ts';
import type { Paints } from './type3Glyphs.ts';

import { referenceKey } from '../object/objectValues.ts';

import { DEFAULT_STATE } from './rewriteContent.ts';

/** What a scan is for: planning the conversion of what content paints, or finding the intents it paints shadings with. */
export type Mode = 'plan' | 'intents';

/** A resource dictionary that content's names resolve in, with the identity the scan memoises by and the keys that the resource carrier listing gives its holder. */
export interface Scope {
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
export interface ShownFont {
  readonly id: string;
  /** `id` as a small integer, which keys contain in its place. */
  readonly uid: number;
  readonly type3?: { readonly entries: PdfDictionaryEntries; readonly scope: Scope | undefined; readonly charProcs: PdfDictionaryEntries | undefined };
}

export const OTHER_FONT: ShownFont = { id: 'other', uid: -1 };

export interface Start {
  readonly state: ColorEntryState;
  readonly font: ShownFont;
  /** False for a carrier scanned from its own start for shading intents, whose start intent is that of content the scan does not know. */
  readonly intentKnown: boolean;
}

/** The start of page content, the default graphics state (ISO 32000-1:2008, 8.4.1, Table 52), which annotation appearance streams also start in, as the standard defines no start state of their own. */
export const PAGE_START: Start = { state: DEFAULT_STATE, font: OTHER_FONT, intentKnown: true };

export type StreamKind = 'page' | 'appearance' | 'form' | 'pattern' | 'glyph';

export interface PageRoot {
  readonly index: number;
  readonly reference: PdfReference;
  readonly scope: Scope;
}

export interface Invocation {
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

/** A stream that the content of `invocation` paints or shows, found on the same page and followed as that content is. */
export const childOf = (
  { page, fallback, follow }: Invocation,
  spec: {
    readonly kind: StreamKind;
    readonly reference: PdfReference;
    readonly stream: PdfStream;
    readonly scope: Scope;
    readonly ownResources: boolean;
    readonly start: Start;
    readonly owner: Start;
  },
): Invocation => ({ ...spec, id: referenceKey(spec.reference), page, fallback, follow });

export interface Interpretation {
  readonly id: number;
  readonly uses: ContentUses;
  /** The state the content was interpreted starting in, which holds of the state each invocation starts in what conversion depends on, but for the font: a use that holds the font of this one shows the font each invocation starts with. */
  readonly start: ColorEntryState;
  readonly output: Conversion | undefined;
  /** A site's children depend on the font the content starts with. */
  readonly needsFont: boolean;
  /** Its conversion depends on what glyphs of its text need where names of the page decide that, and so serves only the pages where they need the same. */
  readonly readsPage: boolean;
  /** Its sites have been resolved once, so resolving them again, in another scope or for another page, is charged. */
  entered: boolean;
}

export interface Reach {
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

export const NO_PAINT: Paints = { fill: false, stroke: false };
export const BOTH_PAINT: Paints = { fill: true, stroke: true };

// ISO 32000-1:2008, 7.8.3: the resources of a form without Resources "shall be inherited from the resource dictionary of the page on which they are used", whatever Resources the content that paints it has or is given, while a carrier that nothing paints keeps the conversion it had before painted content was followed, in which such a form looks its names up in the resources of the content that paints it.
export const looksUpInPage = (invocation: Invocation): boolean => invocation.kind === 'form' && !invocation.ownResources && !invocation.fallback;
