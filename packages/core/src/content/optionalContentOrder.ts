import type { TextString } from '../metadata/documentInfo.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfReference } from '../object/pdfObject.ts';

/** Nested arrays of one Order tree, the Order array itself counting 1. */
export const MAX_ORDER_DEPTH = 32;

/** A label of a collection: its text, and the string's bytes as parsed, so that a writer can copy the label byte for byte. */
export interface OrderLabel {
  readonly text: TextString;
  readonly bytes: Uint8Array;
}

/** A node of an Order tree as the reader returns it: a group with the array that follows it as its children, or a collection, an array that does not follow a group. */
export type OrderNode =
  | { readonly kind: 'group'; readonly reference: PdfReference; readonly children: ReadonlyArray<OrderNode> }
  | { readonly kind: 'collection'; readonly label: OrderLabel | undefined; readonly children: ReadonlyArray<OrderNode> };

/** What the reader reads an Order tree through, so that each caller resolves and counts with its own reader and meter. */
export interface OrderReading {
  /** Resolves a value; undefined for null, for a free or stale reference and for an object that cannot be read, which the function reports itself. */
  readonly read: (value: PdfDirectObject) => PdfObject | undefined;
  /** Counts the entries of an array the reader reads, once for each array read, and throws past the caller's limit. */
  readonly count: (entries: number) => void;
  /** Whether a reference names a group the configuration lists; a reference that does not is left out. */
  readonly listed: (reference: PdfReference) => boolean;
  /** Decodes the bytes of a label. */
  readonly decode: (bytes: Uint8Array) => TextString;
  /** Told of each array left out: one reached again while it is being read, or an Order that is not an array. */
  readonly leftOut: (why: 'cycle' | 'not-array') => void;
}

// What reading one array gave: its label, its nodes, its height in arrays and the depth of the shallowest array still being read that it leads back to, or Infinity.
interface ArrayRead {
  readonly label: OrderLabel | undefined;
  readonly nodes: ReadonlyArray<OrderNode>;
  readonly height: number;
  readonly reached: number;
}

interface Frame {
  readonly items: ReadonlyArray<PdfDirectObject>;
  index: number;
  readonly key: string | undefined;
  readonly depth: number;
  readonly label: OrderLabel | undefined;
  readonly nodes: Array<OrderNode>;
  // A listed group read as the previous item, whose children are known once the next item is.
  pending: PdfReference | undefined;
  height: number;
  reached: number;
}

const NO_CHILDREN: ReadonlyArray<OrderNode> = Object.freeze([]);

const keyOf = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)}`;

const depthLimit = (): ResourceLimitError =>
  new ResourceLimitError('optional-content-order-depth', `an optional content Order nests more than ${String(MAX_ORDER_DEPTH)} arrays`);

const groupNode = (reference: PdfReference, children: ReadonlyArray<OrderNode>): OrderNode =>
  Object.freeze({ kind: 'group', reference: pdfReference(reference.objectNumber, reference.generation), children });

const settle = (frame: Frame): void => {
  if (frame.pending !== undefined) {
    frame.nodes.push(groupNode(frame.pending, NO_CHILDREN));
    frame.pending = undefined;
  }
};

// ISO 32000-1:2008, Table 101: an array that follows a group holds the group's children, and a first element that is a text string labels the array, which then does not communicate nesting.
const attach = (frame: Frame, read: ArrayRead): void => {
  frame.height = Math.max(frame.height, read.height + 1);
  frame.reached = Math.min(frame.reached, read.reached);
  if (frame.pending !== undefined && read.label === undefined) {
    frame.nodes.push(groupNode(frame.pending, read.nodes));
    frame.pending = undefined;
    return;
  }
  settle(frame);
  frame.nodes.push(Object.freeze({ kind: 'collection', label: read.label, children: read.nodes }));
};

/**
 * Reads the Order array of an optional content configuration (ISO 32000-1:2008, 8.11.4.3, Table 101) as a tree, or undefined when the value is absent, null or a free or stale reference.
 * A reference to a group `listed` accepts is a group node, and an array without a label right after it, as the next item, is its children; any other array is a collection, labelled when its first element is a text string. A group `listed` refuses, and any other item, is left out, so an array after such a group is a collection.
 * Each indirect array is read once, its entries counted once, and its node list frozen and shared wherever it is reached, so that the tree stays linear in the file; a list that leads back to an array being read above it depends on where it was entered and is read again wherever it is reached. An array reached again while it is being read is left out, as is an Order that is not an array, each told to `leftOut`.
 * The arrays are walked with an explicit stack, and nesting past MAX_ORDER_DEPTH arrays throws ResourceLimitError `optional-content-order-depth` (CWE-674, CWE-400), wherever a shared list is reached.
 */
export const readOptionalContentOrder = (value: PdfDirectObject | undefined, reading: OrderReading): ReadonlyArray<OrderNode> | undefined => {
  const kept = new Map<string, ArrayRead>();
  // The indirect arrays being read, by reference, with the depth each was entered at.
  const active = new Map<string, number>();
  const frameOf = (array: Extract<PdfObject, { readonly kind: 'array' }>, key: string | undefined, depth: number): Frame => {
    if (depth > MAX_ORDER_DEPTH) {
      throw depthLimit();
    }
    reading.count(array.items.length);
    const [first] = array.items;
    const labelValue = first === undefined ? undefined : reading.read(first);
    const label = labelValue?.kind === 'string' ? { text: reading.decode(labelValue.bytes), bytes: labelValue.bytes } : undefined;
    if (key !== undefined) {
      active.set(key, depth);
    }
    return { items: array.items, index: label === undefined ? 0 : 1, key, depth, label, nodes: [], pending: undefined, height: 1, reached: Infinity };
  };
  // A frame for an array, a kept read for an indirect array read before, the depth of the array being read that it is, or undefined for a value that is not an array.
  const open = (item: PdfDirectObject, depth: number): Frame | ArrayRead | number | undefined => {
    const key = item.kind === 'reference' ? keyOf(item) : undefined;
    if (key !== undefined) {
      const entered = active.get(key);
      if (entered !== undefined) {
        return entered;
      }
      const known = kept.get(key);
      if (known !== undefined) {
        if (depth + known.height - 1 > MAX_ORDER_DEPTH) {
          throw depthLimit();
        }
        return known;
      }
    }
    const array = reading.read(item);
    return array?.kind === 'array' ? frameOf(array, key, depth) : undefined;
  };
  const rootArray = value === undefined ? undefined : reading.read(value);
  if (value === undefined || rootArray === undefined) {
    return undefined;
  }
  if (rootArray.kind !== 'array') {
    reading.leftOut('not-array');
    return undefined;
  }
  const stack: Array<Frame> = [frameOf(rootArray, value.kind === 'reference' ? keyOf(value) : undefined, 1)];
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const item = frame.items[frame.index];
    if (item === undefined) {
      settle(frame);
      stack.pop();
      // A list that leads back to no array above its own is the same wherever it is reached, so it is kept and shared.
      const independent = frame.reached >= frame.depth;
      const read: ArrayRead = { label: frame.label, nodes: Object.freeze(frame.nodes), height: frame.height, reached: independent ? Infinity : frame.reached };
      if (frame.key !== undefined) {
        active.delete(frame.key);
        if (independent) {
          kept.set(frame.key, read);
        }
      }
      const parent = stack.at(-1);
      if (parent === undefined) {
        return read.nodes;
      }
      attach(parent, read);
      continue;
    }
    frame.index += 1;
    if (item.kind === 'reference' && reading.listed(item)) {
      settle(frame);
      frame.pending = item;
      continue;
    }
    const child = open(item, frame.depth + 1);
    if (typeof child === 'number') {
      reading.leftOut('cycle');
      frame.reached = Math.min(frame.reached, child);
      settle(frame);
    } else if (child === undefined) {
      settle(frame);
    } else if ('items' in child) {
      stack.push(child);
    } else {
      attach(frame, child);
    }
  }
  return undefined;
};
