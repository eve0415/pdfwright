import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfTextString } from '../metadata/documentInfo.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';

/** A document-owned optional content group, drawn with `ContentBuilder.optionalContent`. */
export interface PdfOptionalContentGroup {
  readonly kind: 'PdfOptionalContentGroup';
}

/**
 * The initial state of a group `PdfDocument.optionalContentGroup` creates, named as the Illustrator `Layer` model names it.
 * `listOptionalContent` reads `visible` back as `defaultState` (`'on'` or `'off'`) and `locked` as `locked`.
 */
export interface OptionalContentGroupOptions {
  /** Whether the group is on in the default configuration, listed in its ON array when true and its OFF array when false; true by default. */
  readonly visible?: boolean;
  /** Whether the default configuration's Locked array lists the group, so that a viewer does not let the user change its state; false by default. */
  readonly locked?: boolean;
}

/** A created group and the state the default configuration gives it. */
export interface OptionalContentGroupRecord {
  readonly reference: PdfReference;
  readonly visible: boolean;
  readonly locked: boolean;
}

const optionBoolean = (value: unknown, name: 'visible' | 'locked', fallback: boolean): boolean => {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw new InvalidArgumentError(`optionalContentGroup: ${name} must be a boolean`, 'optional-content-group-options', `options.${name}`);
  }
  return value;
};

export const optionalContentGroupState = (options: unknown): { readonly visible: boolean; readonly locked: boolean } => {
  if (options === undefined) {
    return { visible: true, locked: false };
  }
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new InvalidArgumentError('optionalContentGroup: options must be an object', 'optional-content-group-options', 'options');
  }
  const visible = 'visible' in options ? options.visible : undefined;
  const locked = 'locked' in options ? options.locked : undefined;
  return { visible: optionBoolean(visible, 'visible', true), locked: optionBoolean(locked, 'locked', false) };
};

export const optionalContentGroupObject = (name: string): PdfDirectObject => {
  if (typeof name !== 'string' || name.length === 0 || !name.isWellFormed() || name.includes('\u001B')) {
    throw new ValidationError('an optional content group name must be nonempty text with no unpaired surrogates or U+001B', 'optional-content-name');
  }
  // ISO 32000-1:2008, 8.11.2.1, Table 98 requires an indirect dictionary with a text-string Name.
  return pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('Type').bytes, pdfName('OCG')],
      [pdfName('Name').bytes, pdfTextString(name, 'pdfdoc')],
    ]),
  );
};

export const optionalContentProperties = (groups: ReadonlyArray<OptionalContentGroupRecord>): PdfDirectObject => {
  // ISO 32000-1:2008, 8.11.4.2–8.11.4.3, Tables 100 and 101: ON and OFF give each group its initial state and Locked the groups a viewer does not let the user change; OFF and Locked are written only when they list a group.
  // Table 101 makes Name optional; ISO 19005-2:2011, 6.9 requires it in every configuration dictionary.
  const on: Array<PdfReference> = [];
  const off: Array<PdfReference> = [];
  const locked: Array<PdfReference> = [];
  for (const group of groups) {
    (group.visible ? on : off).push(group.reference);
    if (group.locked) {
      locked.push(group.reference);
    }
  }
  const references = pdfArray(groups.map(group => group.reference));
  const defaults = new PdfDictionaryEntries([
    [pdfName('Name').bytes, pdfTextString('Default', 'pdfdoc')],
    [pdfName('ON').bytes, pdfArray(on)],
  ]);
  if (off.length > 0) {
    defaults.set(pdfName('OFF').bytes, pdfArray(off));
  }
  defaults.set(pdfName('Order').bytes, references);
  defaults.set(pdfName('RBGroups').bytes, pdfArray([]));
  if (locked.length > 0) {
    defaults.set(pdfName('Locked').bytes, pdfArray(locked));
  }
  return pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('OCGs').bytes, references],
      [pdfName('D').bytes, pdfDictionary(defaults)],
    ]),
  );
};
