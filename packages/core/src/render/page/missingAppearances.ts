import type { MissingAppearanceEvent } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfDictionaryEntries, PdfObject } from '../../object/pdfObject.ts';

import { appearanceOfState } from '../../content/interpreter.ts';
import { unreadable } from '../../error/unreadable.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { dictionaryOf, nameEquals, numberOf } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { annotationFlags } from '../../resourceGraph/annotationFlags.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledCount } from '../keptStateScale.ts';

import { quotedName } from './renderWarnings.ts';
import { referenceSubject } from './warningSubject.ts';

const ANNOTS = pdfName('Annots').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const BORDER = pdfName('Border').bytes;
const BORDER_STYLE = pdfName('BS').bytes;
const WIDTH = pdfName('W').bytes;
const COLOUR = pdfName('C').bytes;
const RECT = pdfName('Rect').bytes;
const FLAGS = pdfName('F').bytes;
const FIELD_TYPE = pdfName('FT').bytes;
const PARENT = pdfName('Parent').bytes;
const APPEARANCE = pdfName('AP').bytes;
const NORMAL_APPEARANCE = pdfName('N').bytes;
const APPEARANCE_STATE = pdfName('AS').bytes;

// The most distinct subtypes a warning names; the annotations of the rest are counted.
const MAX_NAMED_SUBTYPES = 8;

// The most parent fields for which whether their field type is Sig is kept, about 65 bytes each, at the default keptStateScaleBytes, which scales it.
const MAX_KEPT_FIELD_TYPES = 1024;

// The processed bytes charged for each parent field a widget's Parent chain walks to.
const PARENT_STEP_BYTES = 16;

type Reason = MissingAppearanceEvent['reason'];

/** One `annotation-not-drawn` warning: its subject, the reason it reports and its detail. */
export interface AnnotationWarning {
  readonly reason: Reason;
  readonly detail: string;
}

interface Tally {
  count: number;
  readonly subtypes: Array<string>;
  others: number;
}

/**
 * The annotations of one page that the annotations mode and optional content show but whose normal appearance is not drawn as it stands, counted by the reason the content interpreter reports, with the subtypes of each reason.
 * ISO 32000-1:2008, 12.5.5 and Table 164 leave drawing an annotation without an appearance to the reader, so nothing is drawn for one and it is reported instead.
 * A Popup and a Link with no visible border are not counted, since they draw nothing without an appearance: a Link's border is visible when its colour C is not the empty array, which Table 164 makes transparent, and its border style dictionary BS, which makes Border ignored when present (Table 164) and is absent when null (7.3.7) or unreadable, has a width W other than 0 (1 by default, Table 166), or else when its Border array has a width other than 0, `[0 0 1]` by default (Table 164; 12.5.4: "If neither the Border nor the BS entry is present, the border shall be drawn as a solid line with a width of 1 point").
 * A widget whose Rect has no width or no height is not counted either, since any appearance is mapped onto that Rect (12.5.5), and neither is a signature field's widget with no appearance that can be drawn that is written to be invisible, whether or not the interactive form sets NeedAppearances, its NoView flag set (12.5.3, Table 165; its Rect empty is the case above, and a Hidden annotation is shown in no annotations mode), its field type FT being Sig on the widget or inherited from a parent field (12.7.3.1, Table 220).
 * A subtype is named by its first 256 bytes, and subtypes alike in those are counted as one, so that annotations sharing a name of any length each read at most 256 bytes of it.
 * It keeps whether the field type is Sig for at most 1,024 parent fields, about 65 bytes each, whatever the length of the type's name, and charges 16 processed bytes for each step a widget's Parent chain takes to a parent field and the bytes of an AS name it looks up in an appearance subdictionary.
 */
export class MissingAppearances {
  private readonly document: DocumentInternals;
  private readonly pageIndex: number;
  private annotations: ReadonlyArray<PdfObject> | undefined;
  private readonly tallies = new Map<Reason, Tally>();
  private parentReads = 0;
  // Whether the field type of each parent field read, by its reference, is Sig, false for one with none, as the document's objects were at `revision`; an edit of them, which a fontProvider drawing an appearance may make, drops them.
  private readonly fieldTypes = new Map<string, boolean>();
  private revision: number;

  // MAX_KEPT_FIELD_TYPES scaled by `keptStateScaleBytes`.
  private readonly maxFieldTypes: number;

  /** `keptStateScaleBytes` is renderPage's option of that name, DEFAULT_KEPT_STATE_SCALE_BYTES by default, which scales the 1,024 parent fields for which whether the field type is Sig is kept (`scaledCount`). */
  constructor(document: DocumentInternals, pageIndex: number, keptStateScaleBytes: number = DEFAULT_KEPT_STATE_SCALE_BYTES) {
    this.document = document;
    this.pageIndex = pageIndex;
    this.maxFieldTypes = scaledCount(MAX_KEPT_FIELD_TYPES, keptStateScaleBytes);
    this.revision = document.objects.objectRevision;
  }

  /** The parent fields read to find the field types of widgets: each of the first 1,024 at the default keptStateScaleBytes read through a reference once in a render however many widgets share it, and every other parent each time a widget's Parent chain reaches it. Read by tests alone. */
  get parentsRead(): number {
    return this.parentReads;
  }

  /** Counts the annotation an interpreter event reports, unless optional content hides it or it would draw nothing without an appearance. */
  add(event: MissingAppearanceEvent): void {
    if (event.hidden) {
      return;
    }
    const annotation = dictionaryOf(this.read(this.annotationsOf()[event.index]));
    const subtype = this.read(annotation?.get(SUBTYPE));
    if (nameEquals(subtype, 'Popup') || (nameEquals(subtype, 'Link') && annotation !== undefined && !this.borderVisible(annotation))) {
      return;
    }
    if (
      nameEquals(subtype, 'Widget') &&
      annotation !== undefined &&
      (this.emptyRect(annotation) || (!this.drawable(annotation, event.reason) && this.invisibleSignature(annotation)))
    ) {
      return;
    }
    let tally = this.tallies.get(event.reason);
    if (tally === undefined) {
      tally = { count: 0, subtypes: [], others: 0 };
      this.tallies.set(event.reason, tally);
    }
    tally.count++;
    const name = subtype?.kind === 'name' ? quotedName(subtype.bytes) : 'no Subtype';
    if (!tally.subtypes.includes(name)) {
      if (tally.subtypes.length < MAX_NAMED_SUBTYPES) {
        tally.subtypes.push(name);
      } else {
        tally.others++;
      }
    }
  }

  /** One warning for each reason an annotation was counted for, in the order the reasons were first met. */
  warnings(): ReadonlyArray<AnnotationWarning> {
    return Array.from(this.tallies, ([reason, { count, subtypes, others }]) => {
      const named = `${subtypes.join(', ')}${others === 0 ? '' : others === 1 ? ' and 1 annotation of another subtype' : ` and ${String(others)} annotations of other subtypes`}`;
      const one = count === 1;
      const counted = `${String(count)} ${one ? 'annotation' : 'annotations'} (${named})`;
      const detail =
        reason === 'need-appearances'
          ? `the interactive form sets NeedAppearances, so ${counted} ${one ? 'is' : 'are'} drawn from the appearance ${one ? 'it has' : 'they have'}, if any, rather than one constructed for ${one ? 'its' : 'their'} field`
          : `${counted} ${one ? 'has' : 'have'} no normal appearance that can be drawn, and ${one ? 'is' : 'are'} not drawn`;
      return { reason, detail };
    });
  }

  // An object read only for a warning: one that cannot be read is undefined, as the content interpreter reads it, and a limit the read passes ends the page.
  private read(value: PdfObject | undefined): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value;
    }
    try {
      return this.document.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
  }

  private annotationsOf(): ReadonlyArray<PdfObject> {
    if (this.annotations === undefined) {
      const page = this.document.pages[this.pageIndex];
      const list = page === undefined ? undefined : this.read(dictionaryOf(this.read(page.reference))?.get(ANNOTS));
      this.annotations = list?.kind === 'array' ? list.items : [];
    }
    return this.annotations;
  }

  private borderVisible(annotation: PdfDictionaryEntries): boolean {
    const colour = this.read(annotation.get(COLOUR));
    if (colour?.kind === 'array' && colour.items.length === 0) {
      return false;
    }
    // ISO 32000-1:2008, 7.3.7: a dictionary entry whose value is null "shall be treated the same as if the entry does not exist"; 7.3.10: a reference to an object that does not exist is a reference to null. A BS that cannot be read is absent too, as the content interpreter reads such an object.
    const style = this.read(annotation.get(BORDER_STYLE));
    if (style !== undefined && style.kind !== 'null') {
      return (numberOf(this.read(dictionaryOf(style)?.get(WIDTH))) ?? 1) !== 0;
    }
    const border = this.read(annotation.get(BORDER));
    if (border?.kind !== 'array') {
      return true;
    }
    return (numberOf(this.read(border.items[2])) ?? 1) !== 0;
  }

  // 7.9.5: a rectangle is "a pair of diagonally opposite corners"; one whose corners share an x or a y encloses no area.
  private emptyRect(annotation: PdfDictionaryEntries): boolean {
    const rect = this.read(annotation.get(RECT));
    if (rect?.kind !== 'array' || rect.items.length !== 4) {
      return false;
    }
    const [x1, y1, x2, y2] = rect.items.map(item => numberOf(this.read(item)));
    return x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined && (x1 === x2 || y1 === y2);
  }

  // Whether the annotation has a normal appearance that can be drawn: none for `no-normal-appearance`, which the content interpreter reports for an appearance it cannot draw or decode, under NeedAppearances too; for `need-appearances`, which it reports whatever else the annotation has, a stream that N in AP gives, or the state of an N subdictionary that AS names (12.5.5), with a Rect of four numbers, read as the interpreter reads them.
  private drawable(annotation: PdfDictionaryEntries, reason: Reason): boolean {
    if (reason === 'no-normal-appearance') {
      return false;
    }
    const normal = dictionaryOf(this.read(annotation.get(APPEARANCE)))?.get(NORMAL_APPEARANCE);
    const resolved = this.read(normal);
    let appearance = resolved;
    if (resolved?.kind === 'dictionary') {
      const state = this.read(annotation.get(APPEARANCE_STATE));
      appearance = state?.kind === 'name' ? this.read(appearanceOfState(resolved.entries, state.bytes)) : undefined;
    }
    const rect = this.read(annotation.get(RECT));
    return (
      appearance?.kind === 'stream' && rect?.kind === 'array' && rect.items.length === 4 && rect.items.every(item => numberOf(this.read(item)) !== undefined)
    );
  }

  private invisibleSignature(annotation: PdfDictionaryEntries): boolean {
    return annotationFlags(this.read(annotation.get(FLAGS))).noView && this.signatureField(annotation);
  }

  // Table 220: FT is inheritable, so a widget without one takes its nearest parent field's; an FT of null, or referring to null or to no object, is absent (7.3.7, 7.3.10), as is one that cannot be read. A Parent chain that returns to a field already read ends the search.
  // Whether the type found is Sig, compared by its bytes, is kept for each parent field read through a reference on the way, so that widgets sharing ancestors read each of them once in a render, until MAX_KEPT_FIELD_TYPES parents are kept; a parent past them, and every parent that is a direct dictionary, is read again by each widget whose chain reaches it.
  // Each step to a parent is charged PARENT_STEP_BYTES as it is taken, so that a chain of direct dictionaries, which the document parses once however many widgets walk it, costs each widget its length.
  private signatureField(widget: PdfDictionaryEntries): boolean {
    if (this.document.objects.objectRevision !== this.revision) {
      this.revision = this.document.objects.objectRevision;
      this.fieldTypes.clear();
    }
    const walked: Array<string> = [];
    const seen = new Set<number>();
    let signature = false;
    let field: PdfDictionaryEntries | undefined = widget;
    while (field !== undefined) {
      const own = this.read(field.get(FIELD_TYPE));
      if (own !== undefined && own.kind !== 'null') {
        signature = own.kind === 'name' && nameIs(own.bytes, 'Sig');
        break;
      }
      const parent = field.get(PARENT);
      if (parent?.kind === 'reference') {
        const key = referenceSubject(parent);
        if (this.fieldTypes.has(key)) {
          signature = this.fieldTypes.get(key) === true;
          break;
        }
        if (seen.has(parent.objectNumber)) {
          break;
        }
        seen.add(parent.objectNumber);
        walked.push(key);
      }
      if (parent !== undefined) {
        currentMeter().charge(PARENT_STEP_BYTES);
        this.parentReads++;
      }
      field = dictionaryOf(this.read(parent));
    }
    for (const key of walked) {
      if (this.fieldTypes.size >= this.maxFieldTypes) {
        break;
      }
      this.fieldTypes.set(key, signature);
    }
    return signature;
  }
}
