import type { ObjectEditHistory } from '../../document/editedObjects.ts';
import type { FontModel } from '../../font/fontModel.ts';
import type { ReadSet } from '../../font/readSet.ts';
import type { WrittenForm } from '../../font/writtenForm.ts';
import type { EmbeddedCmap } from './glyphEvidence.ts';

import { unreadable } from '../../error/unreadable.ts';
import { fontDictionaryForm, sameFontDictionary } from '../../font/fontValueComparison.ts';

/** A font the page shows glyphs with. */
export interface TextFont {
  /** The font's key, as `listFonts` reports it. */
  readonly key: string;
  /** Whether this is a simple TrueType font with character names from its Encoding; false when the page shows the font from loads that may draw from different programs (see `cmap`). */
  readonly simpleTrueType: boolean;
  /**
   * The Unicode cmap of the font's embedded TrueType program (FontFile2, ISO 32000-1:2008, Table 122), for a Type 0 font with a CIDFontType2 descendant, whose glyph indexes are known from CIDToGIDMap (Table 117).
   * Undefined for other fonts, when the program has no readable Unicode cmap, and when shows of a font may draw from different programs, in which case `matchText` judges those glyphs by text alone.
   * Two loads of a font may draw from different programs when an edit between the loads changed an object either load read, including the program stream and its decoding dependencies.
   * For a font written directly in a resource dictionary, differing font dictionaries may also name different programs; the page keeps the canonical form of the first shown dictionary, an encoding of its values, rather than the dictionary, and compares other dictionaries with it in at most 4,096 steps, past which they count as unequal.
   * A font read again after its cache dropped it keeps the evidence when no edit between the two loads changed an object either load read, the reads that decode its program included, and, for a font written directly, its dictionaries are equal. A load made after the cache forgot the record of a dropped font, in a call with no edit before it, counts as reading every object, since it may take the widths and program an earlier load of its key built, so any edit between it and another load withholds the evidence, as it does for a load its cache dropped while the content still draws with it once that load reads the program such a load decoded.
   */
  readonly cmap: EmbeddedCmap | undefined;
  /** Whether such a font embeds a TrueType program whose Unicode cmap is absent or cannot be read, so that nothing in the program confirms which glyph a code shows. */
  readonly cmapMissing: boolean;
}

interface ComparedReads {
  readonly first: ReadonlyArray<number>;
  readonly other: ReadonlyArray<number>;
}

interface ComparedInterval extends ComparedReads {
  readonly earlier: number;
  readonly later: number;
}

// A font dictionary a shown font compares later loads with: the mark it gave the dictionary in its call's `ShownMarks`, and the dictionary's canonical form (`fontDictionaryForm`), for a model that keeps a copy the form of the dictionary as written, at most about 36 KiB and kept for the call.
interface KeptDictionary {
  readonly mark: object;
  readonly form: WrittenForm;
}

// The mark of each font dictionary a call's shown fonts compare later loads with, so that a shown font tells the dictionary when a later load holds it again: a weak map keeps nothing alive once the dictionary is unreachable, where a weak reference keeps its target to the end of the job, which the call is. Each call has its own, so that a call made during it, such as from a `cmapProvider`, marks the dictionaries it shows in its own map. A later font of the same call marking the same dictionary replaces the mark, so that the earlier font compares the dictionary's form instead, which counts as unequal past MAX_COMPARED_FONT_STEPS.
type ShownMarks = WeakMap<object, object>;

const keptDictionary = (marks: ShownMarks, { dictionary, written }: FontModel): KeptDictionary => {
  const mark = {};
  marks.set(written, mark);
  return { mark, form: fontDictionaryForm(dictionary) };
};

// The first contributing show's font supplies the evidence for its key.
// Keep its read set, which gains objects on lazy reads, and for a direct font with program evidence a mark of its font dictionary in a weak map and the dictionary's canonical form, so later loads can be compared to it without the dictionary being kept.
interface ShownFont {
  readonly key: string;
  readonly identitySerial: number;
  readonly direct: boolean;
  readonly dictionary: KeptDictionary | undefined;
  equalSerial: number;
  readonly reads: ReadSet | undefined;
  readonly loadRevision: number;
  programRead: boolean;
  comparedInterval: ComparedInterval | undefined;
  readonly contributed: boolean;
  mixed: boolean;
  simpleTrueType: boolean;
  embeddedCmap: FontModel['embeddedCmap'] | undefined;
}

// What a shown font reports, from `font`.
const shownFont = (marks: ShownMarks, font: FontModel, contributed: boolean): ShownFont => {
  const direct = font.reference === undefined;
  const simpleTrueType = font.subtype === 'TrueType';
  const embeddedCmap = font.descendant?.subtype === 'CIDFontType2' ? font.embeddedCmap : undefined;
  return {
    key: font.key,
    identitySerial: font.identitySerial,
    direct,
    dictionary: direct && (simpleTrueType || embeddedCmap !== undefined) ? keptDictionary(marks, font) : undefined,
    equalSerial: font.identitySerial,
    reads: font.reads,
    loadRevision: font.loadRevision,
    programRead: false,
    comparedInterval: undefined,
    contributed,
    mixed: false,
    simpleTrueType,
    embeddedCmap,
  };
};

// The reading of a program's cmap through `read`, a program that cannot be read giving `unreadable`.
const readingOf = (read: NonNullable<ShownFont['embeddedCmap']>): ReturnType<typeof read> => {
  try {
    return read();
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return { kind: 'unreadable', reason: 'the program cannot be read' };
  }
};

// Whether a font dictionary is the kept one or equal to it as FontCache compares direct values, the kept one on the left.
const sameDictionary = (marks: ShownMarks, kept: KeptDictionary, shown: FontModel): boolean =>
  marks.get(shown.written) === kept.mark || sameFontDictionary(kept.form, shown.dictionary);

// Whether an edit between the two loads changed an object either read; when none did, the checked interval is recorded in `shown`. Each interval shares the first show's load revision as an endpoint. Extend a known interval only where it has not yet been checked for these dependencies.
const checkEditsAndExtendInterval = (changedBetween: ObjectEditHistory, shown: ShownFont, reads: ReadSet, otherReads: ReadSet, revision: number): boolean => {
  const earlier = Math.min(shown.loadRevision, revision);
  const later = Math.max(shown.loadRevision, revision);
  const first = reads.membership;
  const other = otherReads.membership;
  const previous = shown.comparedInterval;
  const read = (number: number): boolean => reads.has(number) || otherReads.has(number);
  if (previous?.first === first && previous.other.length === other.length && previous.other.every((number, index) => number === other[index])) {
    if (
      (earlier < previous.earlier && changedBetween(earlier, previous.earlier, read)) ||
      (later > previous.later && changedBetween(previous.later, later, read))
    ) {
      return true;
    }
    shown.comparedInterval = { first, other, earlier: Math.min(earlier, previous.earlier), later: Math.max(later, previous.later) };
  } else {
    if (changedBetween(earlier, later, read)) {
      return true;
    }
    shown.comparedInterval = { first, other, earlier, later };
  }
  return false;
};

// Whether `font` may draw from a program other than the shown font's, recording in `shown` what it checked: the identity serial of an equal dictionary, the interval checked for edits and the program's cmap as read.
// Check the dependencies already known to either load before decoding a lazy program that an edit may have made irrelevant.
// If the program still matters, keep its cmap as read now and include any dependencies its decoding added.
const compareAndRecordLoad = (changedBetween: ObjectEditHistory, marks: ShownMarks, shown: ShownFont, font: FontModel): boolean => {
  const { reads, embeddedCmap, dictionary } = shown;
  if (reads === undefined || font.reads === undefined || (shown.direct && dictionary === undefined)) {
    return true;
  }
  if (dictionary !== undefined && font.identitySerial !== shown.equalSerial) {
    if (!sameDictionary(marks, dictionary, font)) {
      return true;
    }
    shown.equalSerial = font.identitySerial;
  }
  const otherReads = font.reads;
  const changed = (): boolean => checkEditsAndExtendInterval(changedBetween, shown, reads, otherReads, font.loadRevision);
  if (changed()) {
    return true;
  }
  if (embeddedCmap !== undefined && !shown.programRead) {
    const reading = readingOf(embeddedCmap);
    shown.embeddedCmap = () => reading;
    shown.programRead = true;
    return changed();
  }
  return false;
};

// The embedded cmap of a CIDFontType2 font, and whether it embeds a TrueType program without a usable one; a program that cannot be read has none.
const embeddedCmapOf = (font: ShownFont): Pick<TextFont, 'cmap' | 'cmapMissing'> => {
  if (font.embeddedCmap === undefined) {
    return { cmap: undefined, cmapMissing: false };
  }
  try {
    const reading = font.embeddedCmap();
    if (reading === undefined) {
      return { cmap: undefined, cmapMissing: false };
    }
    return reading.kind === 'cmap' ? { cmap: reading.cmap, cmapMissing: false } : { cmap: undefined, cmapMissing: true };
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    return { cmap: undefined, cmapMissing: true };
  }
};

/** The fonts a page shows, by key, each with what the first show that gives evidence reports of its program, withheld once a later load of the font may have drawn from another program. */
export class ShownFonts {
  private readonly shownFonts = new Map<string, ShownFont>();
  private readonly shownMarks: ShownMarks = new WeakMap();
  private comparedReads: WeakMap<ReadSet, ComparedReads> | undefined;
  private readonly changedBetween: ObjectEditHistory;

  constructor(changedBetween: ObjectEditHistory) {
    this.changedBetween = changedBetween;
  }

  /**
   * Records a show of `font`, which gives evidence when it `contributes`: the font is listed at its first show, and listed again from its first show that gives evidence.
   * Returns what was listed under the font's key before, which `compareShow` takes once the show is recorded.
   */
  show(font: FontModel, contributes: boolean): ShownFont | undefined {
    const shown = this.shownFonts.get(font.key);
    if (shown === undefined || (contributes && !shown.contributed)) {
      this.shownFonts.set(font.key, shownFont(this.shownMarks, font, contributes));
    }
    return shown;
  }

  /** Compares a show of `font` with what `show` returned for it, and withholds the font's evidence when the two loads may draw from different programs; it may read the program of the font shown first. */
  compareShow(shown: ShownFont | undefined, font: FontModel, contributes: boolean): void {
    if (shown?.contributed === true && contributes && !shown.mixed && shown.identitySerial !== font.identitySerial) {
      this.compareFont(shown, font);
    }
  }

  private compareFont(shown: ShownFont, font: FontModel): void {
    const first = shown.reads;
    const other = font.reads;
    const compared = other === undefined ? undefined : this.comparedReads?.get(other);
    if (compared !== undefined && compared.first === first?.membership && compared.other === other?.membership) {
      return;
    }
    if (compareAndRecordLoad(this.changedBetween, this.shownMarks, shown, font)) {
      shown.mixed = true;
      shown.simpleTrueType = false;
      shown.embeddedCmap = undefined;
    } else if (first !== undefined && other !== undefined) {
      this.comparedReads ??= new WeakMap();
      this.comparedReads.set(other, { first: first.membership, other: other.membership });
    }
  }

  /** What the page reports of each font, in the order of first use. */
  fonts(): Array<TextFont> {
    return [...this.shownFonts.values()].map(font => {
      const { cmap, cmapMissing } = embeddedCmapOf(font);
      return { key: font.key, cmap, cmapMissing, simpleTrueType: font.simpleTrueType };
    });
  }
}
