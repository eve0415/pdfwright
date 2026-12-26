import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { WrittenForm } from './writtenForm.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { WorkBudget } from '../error/workBudget.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { pdfDictionary } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

import { writtenForm } from './writtenForm.ts';

/**
 * The steps one comparison of a font written directly in a resource dictionary with the value it was read from takes free of charge, counted as `deepEqual` charges a meter: 1 for each value, and 1 for each byte of each dictionary key looked up and of each name or string compared. A font dictionary with direct Widths of 256 numbers and a direct Encoding of 256 Differences names such as `uni4E00` takes about 2,300, and fits within the bound while its names average up to 13 characters. compareFontValues, compareWithForm with its default limit and sameFontDictionary treat values that take more as unequal; a FontCache compares them in full, charging each step past the bound.
 */
export const MAX_COMPARED_FONT_STEPS: number = 4096;

/** Whether two font values compared equal, and the steps the comparison took, the bound when it stopped there. */
export interface FontValueComparison {
  readonly equal: boolean;
  readonly steps: number;
}

/** Compares two font values, references by object number and generation without following them, counting the steps on `steps`, by default within MAX_COMPARED_FONT_STEPS steps, past whose limit they are treated as unequal. */
export const compareFontValues = (
  left: PdfObject,
  right: PdfObject,
  steps: WorkBudget = new WorkBudget(MAX_COMPARED_FONT_STEPS, 'max-processed-bytes', 'the compared font values take more steps than the comparison allows'),
): FontValueComparison => {
  try {
    return { equal: deepEqual(left, right, 'strict', steps), steps: steps.used };
  } catch (error: unknown) {
    // The meter throws before the step that passes the limit, so the steps taken are the limit.
    if (steps.exhausted() === steps) {
      return { equal: false, steps: steps.limit };
    }
    throw error;
  }
};

/** The form of a value no other value compares equal to. */
export const NO_FORM: WrittenForm = { bytes: undefined, left: MAX_COMPARED_FONT_STEPS + 1, right: MAX_COMPARED_FONT_STEPS };

/** Compares the value `form` (`writtenForm`) stands for with `value` as compareFontValues compares them, the value `form` stands for on the left: by canonical forms, within `limit` steps, MAX_COMPARED_FONT_STEPS unless given; a value on the left past the limit is unequal to every value, without a step. */
export const compareWithForm = (form: WrittenForm, value: PdfObject, limit: number = MAX_COMPARED_FONT_STEPS): FontValueComparison => {
  if (form.bytes === undefined || form.left > limit) {
    return { equal: false, steps: 0 };
  }
  const candidate = writtenForm(value, limit);
  const equal = candidate.bytes !== undefined && sameBytes(form.bytes, candidate.bytes);
  return { equal, steps: equal ? form.left : candidate.right };
};

// Whether the values two canonical forms (`writtenForm`) stand for compare equal as compareFontValues compares them, the value `left` stands for on the left, within MAX_COMPARED_FONT_STEPS steps.
const sameWrittenForms = (left: WrittenForm, right: WrittenForm): boolean =>
  left.bytes !== undefined &&
  left.left <= MAX_COMPARED_FONT_STEPS &&
  right.bytes !== undefined &&
  right.right <= MAX_COMPARED_FONT_STEPS &&
  sameBytes(left.bytes, right.bytes);

// The canonical form of the font dictionary as written for each copy a model of a `least-recently-used` cache keeps of a font dictionary written directly in a resource dictionary, taken when the copy is made, so that comparisons of the font with the value it was read from, and extractText's comparisons of shown fonts (`sameFontDictionary`), read it in place of the dictionary, which the model does not keep. A form is held for as long as its copy is, by its model.
const writtenForms = new WeakMap<PdfDictionaryEntries, WrittenForm>();

/** The canonical form (`writtenForm`) of the font dictionary a model holds as `dictionary`, whatever its steps: for a copy, the form of the dictionary as written that the copy's model counts. */
export const keptDictionaryForm = (dictionary: PdfDictionaryEntries): WrittenForm =>
  writtenForms.get(dictionary) ?? writtenForm(pdfDictionary(dictionary), MAX_COMPARED_FONT_STEPS);

/** The canonical form (`writtenForm`) of the font dictionary a model holds as `dictionary`, within MAX_COMPARED_FONT_STEPS steps: for a copy the model keeps in place of a font dictionary written directly whose descendant holds a direct W or W2 array, the form of the dictionary as written. */
export const fontDictionaryForm = (dictionary: PdfDictionaryEntries): WrittenForm => {
  const form = keptDictionaryForm(dictionary);
  return form.right > MAX_COMPARED_FONT_STEPS ? NO_FORM : form;
};

/**
 * Takes the canonical form of the font dictionary `written` as the form of `copy`, which a model keeps in place of it (see `keptDictionaryForm`), charging the running operation each step past MAX_COMPARED_FONT_STEPS of the walk that writes it, the walk stopping past the operation's room.
 * Of the values a form holds, the W and W2 values, which the model's count leaves out, take at most 9 bytes each for the about 132 processed bytes the parse of each is charged, and an edit that sets them is charged nothing.
 */
export const keepWrittenForm = (copy: PdfDictionaryEntries, written: PdfDictionaryEntries): WrittenForm => {
  const meter = currentMeter();
  const form = writtenForm(pdfDictionary(written), MAX_COMPARED_FONT_STEPS + meter.remaining);
  meter.charge(Math.max(0, form.right - MAX_COMPARED_FONT_STEPS));
  writtenForms.set(copy, form);
  return form;
};

/** Whether the font dictionary a model holds as `dictionary` compares equal, as compareFontValues compares font values, with the one `kept` stands for (`fontDictionaryForm`), the kept one on the left, within MAX_COMPARED_FONT_STEPS steps. */
export const sameFontDictionary = (kept: WrittenForm, dictionary: PdfDictionaryEntries): boolean => sameWrittenForms(kept, fontDictionaryForm(dictionary));
