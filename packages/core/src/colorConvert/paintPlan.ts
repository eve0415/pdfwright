import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfName, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { NamedInlineImage } from './inlineResources.ts';
import type { ColorEntryState, FormUse, OverprintNames } from './rewriteContent.ts';
import type { SpaceCache } from './sourceSpace.ts';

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
export interface Conversion extends PlannedOutput {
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
