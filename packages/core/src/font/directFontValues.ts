import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { FontModel } from './fontModel.ts';
import type { FontValueComparison } from './fontValueComparison.ts';
import type { WrittenForm } from './writtenForm.ts';

import { WorkBudget } from '../error/workBudget.ts';
import { currentMeter } from '../operation/operation.ts';

import { compareFontValues, compareWithForm, keptDictionaryForm, MAX_COMPARED_FONT_STEPS, NO_FORM } from './fontValueComparison.ts';

/** The comparisons a FontCache made of a font written directly in a resource dictionary with the value it was read from, and the steps they took together, each step past MAX_COMPARED_FONT_STEPS in a comparison charged. */
export interface DirectFontComparisons {
  comparisons: number;
  steps: number;
}

/** What a kept font keeps of the value it was read from: the reference or dictionary when the model holds it. When the model keeps a copy of a direct font dictionary without the width arrays, a mark and the canonical form of the dictionary as written. Other direct values have only a mark. */
export type KeptValue = { readonly written: PdfDirectObject } | { readonly mark: object; readonly form: WrittenForm };

/** What a kept font keeps of the value it was read from, and the other direct values that compared equal to it, made at the first, which a weak set holds without keeping them alive. */
export interface KeptDirectValue {
  readonly value: KeptValue;
  equal: WeakSet<PdfDirectObject> | undefined;
}

// The steps of a comparison a FontCache makes, as `deepEqual` charges them: free for MAX_COMPARED_FONT_STEPS, and each step past them charged to `meter`, whose own limit refuses the comparison.
class StepsPastBound extends WorkBudget {
  private readonly meter: WorkBudget;

  constructor(meter: WorkBudget) {
    super(Number.POSITIVE_INFINITY, 'max-processed-bytes', 'the compared font values take more steps than the operation allows');
    this.meter = meter;
  }

  override charge(steps: number): void {
    const past = Math.min(steps, this.used + steps - MAX_COMPARED_FONT_STEPS);
    this.used += steps;
    if (past > 0) {
      this.meter.charge(past);
    }
  }
}

/**
 * The values a least-recently-used FontCache's kept fonts were read from, and the comparisons of later direct values with them.
 * A comparison goes on past MAX_COMPARED_FONT_STEPS, charging the running operation a processed byte for each further step, so that the operation's limit refuses a comparison past its room.
 * Each kept font remembers every value that compared equal in a weak set, made at the first, which keeps nothing of the values, so that further selections with any of those objects reuse the comparison, however the selections alternate between them.
 */
export class DirectFontValues {
  // A mark for each direct value a kept font was read from without keeping it, so that the font tells the value when it is given again: a weak map, whose entries keep neither the value nor anything else alive once the value is unreachable. A weak reference would not serve: its target is kept alive to the end of the job that made or read it, which an inspection's synchronous call is.
  private readonly marks = new WeakMap<PdfDirectObject, object>();
  /** The comparisons of direct font values the cache has made, counted so that the work, free up to MAX_COMPARED_FONT_STEPS steps each, can be observed. */
  readonly compared: DirectFontComparisons = { comparisons: 0, steps: 0 };

  /** What a font loaded as `model` from `value` keeps of `value`. A direct value that is not a dictionary is identified only by its mark. */
  keep(value: PdfDirectObject, model: FontModel): KeptValue {
    const kept: KeptValue =
      value.kind === 'reference' || (value.kind === 'dictionary' && model.dictionary === value.entries)
        ? { written: value }
        : { mark: {}, form: value.kind === 'dictionary' ? keptDictionaryForm(model.dictionary) : NO_FORM };
    if ('mark' in kept) {
      this.marks.set(value, kept.mark);
    }
    return kept;
  }

  /** Whether the direct `value` is the one `entry` was read from or equal to it, remembering each equal value for `entry`. */
  same(entry: KeptDirectValue, value: PdfDirectObject): boolean {
    const kept = entry.value;
    if (('written' in kept && value === kept.written) || this.marked(value, entry)) {
      return true;
    }
    // Each step past MAX_COMPARED_FONT_STEPS is charged: as it is taken for a value the entry keeps, and after the walk that writes the given value's form for one it keeps a form of, which stops past the meter's room.
    const meter = currentMeter();
    let comparison: FontValueComparison;
    if ('written' in kept) {
      comparison = compareFontValues(kept.written, value, new StepsPastBound(meter));
    } else {
      comparison = compareWithForm(kept.form, value, MAX_COMPARED_FONT_STEPS + meter.remaining);
      meter.charge(Math.max(0, comparison.steps - MAX_COMPARED_FONT_STEPS));
    }
    const { equal, steps } = comparison;
    this.compared.comparisons++;
    this.compared.steps += steps;
    if (equal) {
      entry.equal ??= new WeakSet();
      entry.equal.add(value);
    }
    return equal;
  }

  // Whether `value` compared equal for the entry before, or is the value it was read from and keeps no reference to, by the last mark for it. A mark a later entry gave the same value replaces it, which costs a comparison and nothing else.
  private marked(value: PdfDirectObject, entry: KeptDirectValue): boolean {
    return entry.equal?.has(value) === true || ('mark' in entry.value && this.marks.get(value) === entry.value.mark);
  }
}
