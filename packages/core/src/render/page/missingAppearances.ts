import type { MissingAppearanceEvent } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfDictionaryEntries, PdfObject } from '../../object/pdfObject.ts';

import { unreadable } from '../../content/unreadable.ts';
import { dictionaryOf, nameOf, numberOf } from '../../font/fontValues.ts';
import { pdfName } from '../../object/pdfObject.ts';

const ANNOTS = pdfName('Annots').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const BORDER = pdfName('Border').bytes;
const BORDER_STYLE = pdfName('BS').bytes;
const WIDTH = pdfName('W').bytes;

// The most distinct subtypes a warning names; the annotations of the rest are counted.
const MAX_NAMED_SUBTYPES = 8;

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
 * A Popup and a Link with no visible border are not counted, since they draw nothing without an appearance: a Link's border is visible when its border style dictionary BS, which makes Border ignored when present (Table 164) and is absent when null (7.3.7) or unreadable, has a width W other than 0 (1 by default, Table 166), or else when its Border array has a width other than 0, `[0 0 1]` by default (Table 164; 12.5.4: "If neither the Border nor the BS entry is present, the border shall be drawn as a solid line with a width of 1 point").
 */
export class MissingAppearances {
  private readonly document: DocumentInternals;
  private readonly pageIndex: number;
  private annotations: ReadonlyArray<PdfObject> | undefined;
  private readonly tallies = new Map<Reason, Tally>();

  constructor(document: DocumentInternals, pageIndex: number) {
    this.document = document;
    this.pageIndex = pageIndex;
  }

  /** Counts the annotation an interpreter event reports, unless optional content hides it or it would draw nothing without an appearance. */
  add(event: MissingAppearanceEvent): void {
    if (event.hidden) {
      return;
    }
    const annotation = dictionaryOf(this.read(this.annotationsOf()[event.index]));
    const subtype = nameOf(this.read(annotation?.get(SUBTYPE)));
    if (subtype === 'Popup' || (subtype === 'Link' && annotation !== undefined && !this.borderVisible(annotation))) {
      return;
    }
    let tally = this.tallies.get(event.reason);
    if (tally === undefined) {
      tally = { count: 0, subtypes: [], others: 0 };
      this.tallies.set(event.reason, tally);
    }
    tally.count++;
    const name = subtype ?? 'no Subtype';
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
}
