import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfTextString } from '../metadata/documentInfo.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';

/** An optional content group of one document, drawn with `ContentBuilder.optionalContent` in that document only: one `PdfDocument.optionalContentGroup` created, or one a placement into the document carries, as `placement.optionalContent.groups[].target` gives it. */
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

// A group name or an order label as a text string (ISO 32000-1:2008, 7.9.2.2).
const optionalContentText = (text: unknown, what: string): PdfDirectObject => {
  if (typeof text !== 'string' || text.length === 0 || !text.isWellFormed() || text.includes('\u001B')) {
    throw new ValidationError(`${what} must be nonempty text with no unpaired surrogates or U+001B`, 'optional-content-name');
  }
  return pdfTextString(text, 'pdfdoc');
};

export const optionalContentGroupObject = (name: string): PdfDirectObject => {
  // ISO 32000-1:2008, 8.11.2.1, Table 98 requires an indirect dictionary with a text-string Name.
  return pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('Type').bytes, pdfName('OCG')],
      [pdfName('Name').bytes, optionalContentText(name, 'an optional content group name')],
    ]),
  );
};

/**
 * The order `PdfDocument.optionalContentOrder` gives the groups in a viewer's layers panel (ISO 32000-1:2008, 8.11.4.3, Table 101 `Order`): a group, a group with the groups and labels nested under it as `children`, or a label, which no group carries, with the groups and labels under it.
 * `listOptionalContent` reads a group back as a node of kind `'group'` and a label as a node of kind `'collection'`.
 */
export type OptionalContentOrder = ReadonlyArray<
  | PdfOptionalContentGroup
  | { readonly group: PdfOptionalContentGroup; readonly children: OptionalContentOrder }
  | { readonly label: string; readonly children: OptionalContentOrder }
>;

/** An order as written: the entries of the Order array and the object numbers of the groups they name. */
export interface OptionalContentOrderRecord {
  readonly items: ReadonlyArray<PdfDirectObject>;
  readonly named: ReadonlySet<number>;
}

interface OrderFrame {
  readonly nodes: ReadonlyArray<unknown>;
  index: number;
  readonly items: Array<PdfDirectObject>;
  readonly parent: OrderFrame | undefined;
}

const orderError = (message: string): ValidationError => new ValidationError(message, 'optional-content-order');

/** Converts an order tree to the entries of an Order array with a stack of its own, so a tree of any depth is converted, and refuses a group named twice or a node reached twice. */
export const optionalContentOrderRecord = (order: OptionalContentOrder, groups: WeakMap<object, PdfReference>): OptionalContentOrderRecord => {
  if (!Array.isArray(order)) {
    throw orderError('an optional content order must be an array');
  }
  const top: Array<PdfDirectObject> = [];
  const named = new Set<number>();
  // Every node met so far. With each group named once, an array reached a second time fails at its first entry, so a cycle through the caller's objects is refused and the work stays linear in the objects given.
  const visited = new Set<object>();
  const reference = (group: unknown): PdfReference => {
    const found = typeof group === 'object' && group !== null ? groups.get(group) : undefined;
    if (found === undefined) {
      throw new ValidationError('an optional content order names a group not created by this document', 'foreign-optional-content-group');
    }
    if (named.has(found.objectNumber)) {
      throw orderError('an optional content order names a group twice');
    }
    named.add(found.objectNumber);
    return found;
  };
  let frame: OrderFrame | undefined = { nodes: order, index: 0, items: top, parent: undefined };
  while (frame !== undefined) {
    if (frame.index === frame.nodes.length) {
      // ISO 32000-1:2008, 8.11.4.3, Table 101: the array of a group's children follows the group, and a label is the first element of its array.
      frame.parent?.items.push(pdfArray(frame.items));
      frame = frame.parent;
      continue;
    }
    const node: unknown = frame.nodes[frame.index];
    frame.index += 1;
    if (typeof node !== 'object' || node === null || !('children' in node || 'group' in node || 'label' in node)) {
      frame.items.push(reference(node));
      continue;
    }
    if (visited.has(node)) {
      throw orderError('an optional content order reaches one node twice');
    }
    visited.add(node);
    const children = 'children' in node ? node.children : undefined;
    if (!Array.isArray(children)) {
      throw orderError('the children of an optional content order node must be an array');
    }
    const items: Array<PdfDirectObject> = [];
    if ('group' in node === 'label' in node) {
      throw orderError('an optional content order node with children must have either a group or a label');
    }
    if ('group' in node) {
      frame.items.push(reference(node.group));
      if (children.length === 0) {
        continue;
      }
    } else if ('label' in node) {
      items.push(optionalContentText(node.label, 'an optional content order label'));
    }
    frame = { nodes: children, index: 0, items, parent: frame };
  }
  return { items: top, named };
};

export const optionalContentProperties = (
  groups: ReadonlyArray<OptionalContentGroupRecord>,
  order: OptionalContentOrderRecord | undefined,
): PdfDirectObject => {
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
  // Table 101 does not present a group that Order leaves out, so the groups the order does not name follow it in creation order.
  defaults.set(
    pdfName('Order').bytes,
    order === undefined
      ? references
      : pdfArray([...order.items, ...groups.flatMap(group => (order.named.has(group.reference.objectNumber) ? [] : [group.reference]))]),
  );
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
