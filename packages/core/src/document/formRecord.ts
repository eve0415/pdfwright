import type { OptionalContentObjects } from '../content/optionalContent.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { SourceData } from '../save/emitter.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { BoxName } from './loadedPage.ts';
import type { PdfDocument } from './pdfDocument.ts';

import { ValidationError } from '../error/validationError.ts';

/** What a placement preserves from the source page and what it leaves behind. */
export interface PlacementReport {
  /** The selected box and its bounds after intersecting it with MediaBox, in source coordinates. */
  readonly box: BoxName;
  readonly bbox: readonly [number, number, number, number];
  /** The clockwise page rotation, normalized to one revolution. */
  readonly rotate: 0 | 90 | 180 | 270;
  readonly userUnit: number;
  /** The form's transparency group, if any; added means the page had no group. colorSpace is the PDF name of the blending space or the first name of its array definition. */
  readonly group: { readonly isolated: boolean; readonly knockout: boolean; readonly colorSpace: string | undefined; readonly added: boolean } | undefined;
  /** Where the effective resources come from; shared denotes an indirect resources dictionary used by more than one page. Absent when `report.resources` is false. */
  readonly resources?: 'own' | 'inherited' | 'shared';
  /** New copied objects, their estimated heap bytes including direct roots, and objects reused from earlier placements. */
  readonly copied: { readonly objects: number; readonly bytes: number; readonly reused: number };
  /** The bytes this call processed reading source objects it does not copy, as `maxStructureBytes` counts them. */
  readonly structureBytes: number;
  /** Colorant names declared by copied Separation and DeviceN colour spaces, sorted by name bytes with #xx escapes decoded. Each name is an array of its own. */
  readonly colorants: ReadonlyArray<Uint8Array<ArrayBuffer>>;
  /** Whether a copied graphics state enables stroking or nonstroking overprint. */
  readonly overprint: boolean;
  /** The source's output intent names, which stay with that document. Absent when `report.outputIntents` is false. */
  readonly outputIntents?: ReadonlyArray<{ readonly subtype: string; readonly outputConditionIdentifier: string }>;
  /** The optional content reached by the form, and under `optionalContent: 'merge-all'` every group the source lists unless the target is the source. */
  readonly optionalContent: {
    /**
     * Every group the form carries, in the order the source's OCProperties OCGs array lists them, including groups an earlier placement already prepared; under `optionalContent: 'merge-all'` that is every group the array lists, reached or not, except for a document placing itself, which keeps its own groups, copies none and reports the groups the page reaches.
     * `source` is the group in the source document; references compare by object number and generation, and no key helper is exported. `name` is the group's Name decoded as a text string, and `state` its state under the source's default configuration.
     * `added` is true when this call first prepared the group's copy for this target. Copies are saved only if a form using them is drawn.
     * Reuse is scoped to one LoadedDocument: two loadDocument calls on identical bytes each report `added: true` and save two target groups, the second separated by a Usage dictionary. A document placing itself reports the groups the page reaches with `added: false`.
     */
    readonly groups: ReadonlyArray<{ readonly source: PdfReference; readonly name: string; readonly state: 'on' | 'off'; readonly added: boolean }>;
    /** Carried groups that are off under the source's default configuration, counting reused groups and excluding usage overrides. */
    readonly hidden: number;
    /** Under an `optionalContent` selection, the groups the source's OCProperties OCGs array lists, in its order, that the page's content names, in a property list of marked content or a form or image OC entry, directly or through a membership dictionary, and that the selection turns on; references compare by object number and generation. Empty for every other `optionalContent`, and `groups` is empty and `hidden` 0 under a selection, since nothing is carried. */
    readonly kept: ReadonlyArray<PdfReference>;
    /** Number of source alternate configurations that stay with the source. Absent when `report.alternateConfigurations` is false. */
    readonly alternateConfigurations?: number;
  };
  /** Printable annotations and entries left behind, the source document's structure tree presence, and objects that use the caller's resources. */
  readonly leftBehind: {
    /** Absent when `report.printableAnnotations` is false. */
    readonly printableAnnotations?: number;
    /** Whether the source catalog has a StructTreeRoot entry. */
    readonly sourceHasStructureTree: boolean;
    readonly severedReferences: number;
    readonly droppedEntries: number;
    readonly resourceless: number;
  };
}

/** A placed page, with its upright width and height in PDF points, usable by content drawn in its target document. */
export interface PdfForm {
  readonly kind: 'PdfForm';
  readonly width: number;
  readonly height: number;
  readonly placement: PlacementReport;
}

export type FormCatalogObjects = OptionalContentObjects & Partial<Pick<EditedObjects, 'watchObjects'>>;

export interface FormCatalogUpdate {
  readonly changed: boolean;
  readonly installed: () => void;
}

/** Updates the catalog after the form objects for one draw or save have been written. */
export type FormCatalogEdit = (catalog: PdfDictionaryEntries, objects: FormCatalogObjects) => FormCatalogUpdate;

/** Allocates an object number before visiting its references, so cycles and shared objects require one number each. */
export interface FormObjects {
  readonly firstNewObject?: number;
  /** What the writer does with copied stream data still in a paged source: reads it now, for output written outside any operation, or keeps it as a range that the target's save reads. */
  readonly sourceData: SourceData;
  readonly reserve: () => number;
  readonly write: (number: number, value: PdfObject) => void;
  readonly copies: Map<object, number>;
  readonly catalogEdits: Set<FormCatalogEdit>;
}

export type OptionalContentVersion = 0 | 15 | 16;

/** The page form and the objects it reaches, written on the first draw that needs them. */
export interface FormRecord {
  readonly optionalContentVersion: OptionalContentVersion;
  readonly build: (objects: FormObjects) => number;
}

type FormRecords = WeakMap<PdfForm, FormRecord>;
const documents = new WeakMap<PdfDocument | LoadedDocument, FormRecords>();

export const registerFormRecords = (document: PdfDocument | LoadedDocument, records: FormRecords): void => {
  documents.set(document, records);
};

export const formRecordsOf = (document: PdfDocument | LoadedDocument): FormRecords | undefined => documents.get(document);

/** Returns the form's record if this document owns it. */
export const formRecord = (records: FormRecords, form: PdfForm): FormRecord => {
  const record = records.get(form);
  if (record === undefined) {
    throw new ValidationError('form was not placed into this document', 'foreign-form');
  }
  return record;
};
