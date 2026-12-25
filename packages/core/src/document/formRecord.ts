import type { OptionalContentObjects } from '../content/optionalContent.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { SourceData } from '../save/emitter.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { BoxName } from './loadedPage.ts';
import type { PdfDocument } from './pdfDocument.ts';
import type { DocumentRecords } from './resourceRecord.ts';
import type { PdfOptionalContentGroup } from './writeOptionalContent.ts';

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
     * `added` is true when this call first prepared the group's copy for this target. Copies are saved only if a form using them is drawn or content is drawn under one of their `target` handles.
     * `target` is the group in the target, for `ContentBuilder.optionalContent` in content drawn into the target: one frozen handle for each target group, which every placement that carries the group reports, and which only this target accepts. The handle resolves to the object the group is written as, which the target chooses when it writes the form, on each save of a created target and on the first draw into a loaded one. Drawing content under it registers the optional content of the placement that first prepared the group, its groups, usage applications and radio button groups, as drawing that placement's form does, whether or not a form is drawn. For a document placing itself, it is the source's own group.
     * Reuse is scoped to one LoadedDocument: two loadDocument calls on identical bytes each report `added: true` and save two target groups, the second separated by a Usage dictionary, with a `target` handle for each. A document placing itself reports the groups the page reaches with `added: false`.
     */
    readonly groups: ReadonlyArray<{
      readonly source: PdfReference;
      readonly name: string;
      readonly state: 'on' | 'off';
      readonly added: boolean;
      readonly target: PdfOptionalContentGroup;
    }>;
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
  /** The placements whose optional content is registered: in a loaded target for as long as the target lives, in a created one for one save. */
  readonly registered: Set<object>;
  readonly catalogEdits: Set<FormCatalogEdit>;
}

export type OptionalContentVersion = 0 | 15 | 16;

/** The page form and the objects it reaches, written on the first draw that needs them. */
export interface FormRecord {
  readonly optionalContentVersion: OptionalContentVersion;
  /** The groups created in the target that a form placed from the target itself names, each the reference the target keeps for it. */
  readonly createdGroups: ReadonlyArray<PdfReference>;
  readonly build: (objects: FormObjects) => number;
}

/** A target group a placement carries, as the `target` handle of its report entry stands for it, resolved through the placement that first prepared the group. */
export interface PlacedGroupRecord {
  readonly kind: 'placed';
  /** What that placement's form needs, which drawing the group needs too. */
  readonly optionalContentVersion: OptionalContentVersion;
  /** Writes the copies of the groups that placement carries and registers its optional content, as building its form does. */
  readonly register: (objects: FormObjects) => void;
  /** The group's object among the copies written, by copy, or undefined before `register` has written it. */
  readonly reference: (copies: ReadonlyMap<object, number>) => PdfReference | undefined;
}

type FormRecords = WeakMap<PdfForm, FormRecord>;
type PlacementRecords = Pick<DocumentRecords, 'forms' | 'optionalContentGroups' | 'placedOptionalContentGroups' | 'createdGroups'>;
const documents = new WeakMap<PdfDocument | LoadedDocument, PlacementRecords>();

export const registerFormRecords = (document: PdfDocument | LoadedDocument, records: PlacementRecords): void => {
  documents.set(document, records);
};

export const formRecordsOf = (document: PdfDocument | LoadedDocument): PlacementRecords | undefined => documents.get(document);

/** Returns the form's record if this document owns it. */
export const formRecord = (records: FormRecords, form: PdfForm): FormRecord => {
  const record = records.get(form);
  if (record === undefined) {
    throw new ValidationError('form was not placed into this document', 'foreign-form');
  }
  return record;
};
