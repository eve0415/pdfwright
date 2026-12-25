import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { PlacedGroupRecord } from './formRecord.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfTextString } from '../metadata/documentInfo.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';

/** An optional content group of one document, drawn with `ContentBuilder.optionalContent` and named in `PdfDocument.optionalContentOrder` in that document only: one `PdfDocument.optionalContentGroup` created, or one a placement into the document carries, as `placement.optionalContent.groups[].target` gives it. */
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
 * The order `PdfDocument.optionalContentOrder` gives the groups in a viewer's layers panel (ISO 32000-1:2008, 8.11.4.3, Table 101 `Order`): a group, a group with the groups and labels nested under it as `children`, or a label, which no group carries, with the groups and labels under it. A group is one the document created or one a placement carries into it.
 * `listOptionalContent` reads a group back as a node of kind `'group'` and a label as a node of kind `'collection'`.
 */
export type OptionalContentOrder = ReadonlyArray<
  | PdfOptionalContentGroup
  | { readonly group: PdfOptionalContentGroup; readonly children: OptionalContentOrder }
  | { readonly label: string; readonly children: OptionalContentOrder }
>;

/** One step of an order tree as converted: a group, followed by its children up to the matching close when `open` is true, a label, followed by the groups and labels under it up to the matching close, or the close of the innermost open group or label. */
type OrderStep =
  | { readonly kind: 'group'; readonly group: PdfReference | PlacedGroupRecord; readonly open: boolean }
  | { readonly kind: 'label'; readonly label: PdfDirectObject }
  | { readonly kind: 'close' };

/** An order as converted: its steps in tree order, the object numbers of the created groups it names, and the placed groups it names. */
export interface OptionalContentOrderRecord {
  readonly steps: ReadonlyArray<OrderStep>;
  readonly named: ReadonlySet<number>;
  readonly placed: ReadonlySet<PlacedGroupRecord>;
}

interface OrderFrame {
  readonly nodes: ReadonlyArray<unknown>;
  index: number;
  readonly parent: OrderFrame | undefined;
}

const orderError = (message: string): ValidationError => new ValidationError(message, 'optional-content-order');

/** Converts an order tree to its steps with a stack of its own, so a tree of any depth is converted, and refuses a group named twice or a node reached twice. */
export const optionalContentOrderRecord = (
  order: OptionalContentOrder,
  records: { readonly optionalContentGroups: WeakMap<object, PdfReference>; readonly placedOptionalContentGroups: WeakMap<object, PlacedGroupRecord> },
): OptionalContentOrderRecord => {
  if (!Array.isArray(order)) {
    throw orderError('an optional content order must be an array');
  }
  const steps: Array<OrderStep> = [];
  const named = new Set<number>();
  const placed = new Set<PlacedGroupRecord>();
  // Every node met so far. With each group named once, an array reached a second time fails at its first entry, so a cycle through the caller's objects is refused and the work stays linear in the objects given.
  const visited = new Set<object>();
  const group = (handle: unknown, open: boolean): void => {
    const key = typeof handle === 'object' && handle !== null ? handle : undefined;
    const created = key === undefined ? undefined : records.optionalContentGroups.get(key);
    if (created !== undefined) {
      if (named.has(created.objectNumber)) {
        throw orderError('an optional content order names a group twice');
      }
      named.add(created.objectNumber);
      steps.push({ kind: 'group', group: created, open });
      return;
    }
    const carried = key === undefined ? undefined : records.placedOptionalContentGroups.get(key);
    if (carried === undefined) {
      throw new ValidationError('an optional content order names a group not created by or placed into this document', 'foreign-optional-content-group');
    }
    if (placed.has(carried)) {
      throw orderError('an optional content order names a group twice');
    }
    placed.add(carried);
    steps.push({ kind: 'group', group: carried, open });
  };
  let frame: OrderFrame | undefined = { nodes: order, index: 0, parent: undefined };
  while (frame !== undefined) {
    if (frame.index === frame.nodes.length) {
      if (frame.parent !== undefined) {
        steps.push({ kind: 'close' });
      }
      frame = frame.parent;
      continue;
    }
    const node: unknown = frame.nodes[frame.index];
    frame.index += 1;
    if (typeof node !== 'object' || node === null || !('children' in node || 'group' in node || 'label' in node)) {
      group(node, false);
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
    if ('group' in node === 'label' in node) {
      throw orderError('an optional content order node with children must have either a group or a label');
    }
    if ('group' in node) {
      group(node.group, children.length > 0);
      if (children.length === 0) {
        continue;
      }
    } else if ('label' in node) {
      steps.push({ kind: 'label', label: optionalContentText(node.label, 'an optional content order label') });
    }
    frame = { nodes: children, index: 0, parent: frame };
  }
  return { steps, named, placed };
};

interface WriteFrame {
  readonly items: Array<PdfDirectObject>;
  // How the frame's items are written when it closes: as the array after its group, as a label's array, or in the place of a placed group that is not written.
  readonly kind: 'children' | 'label' | 'hoisted';
}

/**
 * The items of the Order array an order tree writes, with each placed group resolved by `placedReference`, and the object numbers of the placed groups written.
 * ISO 32000-1:2008, 8.11.4.3, Table 101: the array of a group's children follows the group, and a label is the first element of its array. A placed group that is not written is left out and the items of its children take its place, so that they do not read as the children of the group before it; a group left with no children is written alone.
 */
const orderItems = (
  order: OptionalContentOrderRecord,
  placedReference: (group: PlacedGroupRecord) => PdfReference | undefined,
): { readonly items: Array<PdfDirectObject>; readonly placed: ReadonlySet<number> } => {
  const top: WriteFrame = { items: [], kind: 'hoisted' };
  const stack: Array<WriteFrame> = [top];
  const placed = new Set<number>();
  let current = top;
  for (const step of order.steps) {
    if (step.kind === 'close') {
      const closed = stack.pop();
      current = stack.at(-1) ?? top;
      if (closed?.kind === 'label' || (closed?.kind === 'children' && closed.items.length > 0)) {
        current.items.push(pdfArray(closed.items));
      }
      continue;
    }
    if (step.kind === 'label') {
      current = { items: [step.label], kind: 'label' };
      stack.push(current);
      continue;
    }
    const reference = step.group.kind === 'placed' ? placedReference(step.group) : step.group;
    if (reference !== undefined) {
      current.items.push(reference);
      if (step.group.kind === 'placed') {
        placed.add(reference.objectNumber);
      }
    }
    if (step.open) {
      current = reference === undefined ? { items: current.items, kind: 'hoisted' } : { items: [], kind: 'children' };
      stack.push(current);
    }
  }
  return { items: top.items, placed };
};

/** The default configuration's Order items: the order tree, then the created groups it does not name in creation order, since Table 101 does not present a group that Order leaves out. */
export const defaultOrder = (
  groups: ReadonlyArray<OptionalContentGroupRecord>,
  order: OptionalContentOrderRecord,
  placedReference: (group: PlacedGroupRecord) => PdfReference | undefined,
): { readonly items: Array<PdfDirectObject>; readonly placed: ReadonlySet<number> } => {
  const written = orderItems(order, placedReference);
  for (const group of groups) {
    if (!order.named.has(group.reference.objectNumber)) {
      written.items.push(group.reference);
    }
  }
  return written;
};

const unwritten = (): undefined => undefined;

// Pushed one by one, since a spread call is bounded by the engine's argument limit.
export const pushAll = (target: Array<PdfDirectObject>, items: ReadonlyArray<PdfDirectObject>): void => {
  for (const item of items) {
    target.push(item);
  }
};

const isLabelled = (value: PdfDirectObject | undefined): boolean => value?.kind === 'array' && value.items[0]?.kind === 'string';

/**
 * The Order items a placement merge wrote, without the groups in `removed`, under the rules of its projection (ISO 32000-1:2008, 8.11.4.3, Table 101): the children of a group left out take its place, a collection left with no group is dropped, and an array that is neither labelled nor after a group is replaced by its items. Everything else is kept as written.
 * The merge writes a tree that the Order reader bounds at MAX_ORDER_DEPTH arrays, so this recursion is bounded too.
 */
export const withoutGroups = (items: ReadonlyArray<PdfDirectObject>, removed: ReadonlySet<number>): Array<PdfDirectObject> => {
  const result: Array<PdfDirectObject> = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    if (item.kind === 'reference') {
      const next = items[index + 1];
      let children: Array<PdfDirectObject> = [];
      if (next?.kind === 'array' && !isLabelled(next)) {
        children = withoutGroups(next.items, removed);
        index += 1;
      }
      if (removed.has(item.objectNumber)) {
        pushAll(result, children);
        continue;
      }
      result.push(item);
      if (children.length > 0) {
        result.push(pdfArray(children));
      }
    } else if (item.kind === 'array' && isLabelled(item)) {
      const [label, ...rest] = item.items;
      const children = withoutGroups(rest, removed);
      if (label !== undefined && children.length > 0) {
        result.push(pdfArray([label, ...children]));
      }
    } else if (item.kind === 'array') {
      pushAll(result, withoutGroups(item.items, removed));
    } else {
      result.push(item);
    }
  }
  return result;
};

const PROPERTIES = pdfName('OCProperties').bytes;
const DEFAULTS = pdfName('D').bytes;
const ORDER = pdfName('Order').bytes;

/**
 * Rewrites the default configuration's Order once a save's placement merge has run, for an order tree that names placed groups: the tree with each placed group the save writes resolved, then the created groups it does not name, then the items the merge wrote after the Order `optionalContentProperties` wrote, without the placed groups the tree names.
 * A placed group is copied, and so numbered, only when the save registers its placement (`formRecord.ts`), so a group the save does not write is left out. Groups a carried source Order omits stay omitted.
 */
export const orderPlacedGroups = (
  catalog: PdfDictionaryEntries,
  groups: ReadonlyArray<OptionalContentGroupRecord>,
  order: OptionalContentOrderRecord | undefined,
  copies: ReadonlyMap<object, number>,
): void => {
  if (order === undefined || order.placed.size === 0) {
    return;
  }
  const properties = catalog.get(PROPERTIES);
  const defaults = properties?.kind === 'dictionary' ? properties.entries.get(DEFAULTS) : undefined;
  if (properties?.kind !== 'dictionary' || defaults?.kind !== 'dictionary') {
    return;
  }
  const before = groups.length === 0 ? 0 : defaultOrder(groups, order, unwritten).items.length;
  const current = defaults.entries.get(ORDER);
  const merged = current?.kind === 'array' ? current.items.slice(before) : [];
  const tree = defaultOrder(groups, order, group => group.reference(copies));
  const nextDefaults = new PdfDictionaryEntries([...defaults.entries.entries()]);
  nextDefaults.set(ORDER, pdfArray([...tree.items, ...withoutGroups(merged, tree.placed)]));
  const nextProperties = new PdfDictionaryEntries([...properties.entries.entries()]);
  nextProperties.set(DEFAULTS, pdfDictionary(nextDefaults));
  catalog.set(PROPERTIES, pdfDictionary(nextProperties));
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
  // Placed groups are numbered only once the save's placement merge has run, so `orderPlacedGroups` writes them into Order then.
  defaults.set(pdfName('Order').bytes, order === undefined ? references : pdfArray(defaultOrder(groups, order, unwritten).items));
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
