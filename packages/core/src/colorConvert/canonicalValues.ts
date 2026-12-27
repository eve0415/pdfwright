import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ScanScopes } from './scanScopes.ts';

import { hexText } from '../bytes/hexText.ts';
import { streamMd5 } from '../hash/streamMd5.ts';
import { dictionaryOf, dottedReferenceKey, latin1, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { sameStreamBytes } from '../object/streamBytes.ts';
import { mustPropagate } from '../operation/operation.ts';

const SUBTYPE = pdfName('Subtype').bytes;

const nameBytes = (value: PdfObject | undefined): Uint8Array => (value?.kind === 'name' ? value.bytes : new Uint8Array());

const identityText = (value: PdfReference): string => `R${dottedReferenceKey(value)}`;

// The subtypes of external objects that the passes convert by identity: forms and PostScript XObjects.
const IDENTITY_XOBJECTS = new Set(['Form', 'PS']);

/** An array, dictionary or stream that `canonical` is walking: the values it holds with the label each takes in its text, the tokens of those walked so far, and what its small integer is kept under. */
interface ValueFrame {
  readonly parts: ReadonlyArray<readonly [string, PdfDirectObject]>;
  readonly steps: number;
  readonly head: string;
  readonly tail: string;
  /** Whether the references it holds stand for the content of what they name. */
  readonly content: boolean;
  /** Its own label in the text of the value that holds it. */
  readonly label: string;
  readonly memo: { readonly kind: 'object'; readonly key: string } | { readonly kind: 'direct'; readonly value: object };
  readonly tokens: Array<string>;
  next: number;
}

interface Parts {
  readonly parts: ReadonlyArray<readonly [string, PdfDirectObject]>;
  /** One for each value it holds and one for each byte of its keys. */
  readonly steps: number;
}

/** The entries of a dictionary in the order of their keys, each labelled with its key in hexadecimal. */
const entryParts = (entries: PdfDictionaryEntries): Parts => {
  let steps = 0;
  const parts = [...entries.entries()].map(([key, item]) => {
    steps += 1 + key.length;
    return [`${hexText(key)}=`, item] as const;
  });
  return { parts: parts.toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)), steps };
};

const compositeParts = (
  value: { readonly kind: 'array'; readonly items: ReadonlyArray<PdfDirectObject> } | { readonly kind: 'dictionary'; readonly entries: PdfDictionaryEntries },
): Parts & { readonly head: string; readonly tail: string } =>
  value.kind === 'array'
    ? { parts: value.items.map(item => ['', item] as const), steps: value.items.length, head: '[', tail: ']' }
    : { ...entryParts(value.entries), head: '<', tail: '>' };

/** The texts by which a scan compares values that content names in different resource dictionaries. */
export class CanonicalValues {
  private readonly scopes: ScanScopes;
  private readonly budget: WorkBudget;
  /** The token of each indirect object that `canonical` walked by content, by `referenceKey`. */
  private readonly objectValues = new Map<string, string>();
  /** The small integer of the canonical text of each direct array or dictionary that `canonical` walked, by content and without it, by the array or by the dictionary's entries. */
  private readonly directValues = { content: new WeakMap<object, number>(), identity: new WeakMap<object, number>() };
  /** Stream data by digest and length, each with the small integer that equal data shares. */
  private readonly data = new Map<string, Array<{ readonly bytes: StreamBytes; readonly id: number }>>();
  /** The small integer of each stream's data that `dataId` found, by the data. */
  private readonly dataIds = new WeakMap<StreamBytes, number>();
  /** The next of the numbers that stream data is told apart by. */
  private nextNumber = 0;

  constructor(scopes: ScanScopes, budget: WorkBudget) {
    this.scopes = scopes;
    this.budget = budget;
  }

  /** Whether `object`, which a reference names, is compared by its identity even by content: a Type 3 font or a form or PostScript XObject, which the passes convert by identity. */
  private comparedByIdentity(object: PdfObject | undefined): boolean {
    const subtype = latin1(nameBytes(this.scopes.lookUp(dictionaryOf(object)?.get(SUBTYPE))));
    return (object?.kind === 'dictionary' && subtype === 'Type3') || (object?.kind === 'stream' && IDENTITY_XOBJECTS.has(subtype));
  }

  /**
   * A short token that two values share only when they are equal: an array, dictionary or stream stands for the small integer of its canonical text, and a name or string for the small integer of its text, held directly or in an object of its own alike, so that a reference to one costs a token of the same size however long it is; in a canonical text every token starts with a character that tells its kind and holds no space, and a dictionary lists its entries in the order of their keys (ISO 32000-1:2008, 7.3.7: a dictionary is an associative table).
   * With `content`, a reference stands for the token of the object it names, so that a value held directly and an equal one in an object of its own are equal (7.3.10); a reference to an object compared by identity, met again inside the object it names, to an object that cannot be read, or to an object that is itself a reference, which the passes read as that reference and not as what it names, stands for its own identity, which only the same reference shares, as every reference does without `content`, and inside a Type 3 font stored directly, whose glyphs the passes convert by their identity.
   * The walk keeps its own stack, so nesting does not deepen the call stack, and finds each indirect object and each direct array or dictionary once for the scan; finding one costs a step for each value it holds and for each byte of its keys and of the names and strings it holds, while the data of a stream, an indirect object read once for the scan, is compared by its digest without a charge.
   */
  canonical(root: PdfDirectObject, content: boolean): string {
    const active = new Set<string>();
    const stack: Array<ValueFrame> = [];
    let result = this.open(root, { content, active, stack, label: '' });
    while (stack.length > 0) {
      const top = stack.at(-1);
      if (top === undefined) {
        break;
      }
      const part = top.parts[top.next];
      if (part !== undefined) {
        top.next++;
        const [label, value] = part;
        const token = this.open(value, { content: top.content, active, stack, label });
        if (token !== undefined) {
          top.tokens.push(`${label}${token}`);
        }
        continue;
      }
      stack.pop();
      const id = this.scopes.intern(`canonical ${top.head}${top.tokens.join(' ')}${top.tail}`);
      const token = `@${String(id)}`;
      if (top.memo.kind === 'object') {
        this.objectValues.set(top.memo.key, token);
        active.delete(top.memo.key);
      } else {
        (top.content ? this.directValues.content : this.directValues.identity).set(top.memo.value, id);
      }
      const parent = stack.at(-1);
      if (parent === undefined) {
        result = token;
      } else {
        parent.tokens.push(`${top.label}${token}`);
      }
    }
    return result ?? '-';
  }

  /** The token of `value` when it needs no walk, or undefined after putting the walk of what it holds on `place.stack`. */
  private open(
    value: PdfDirectObject,
    place: { readonly content: boolean; readonly active: Set<string>; readonly stack: Array<ValueFrame>; readonly label: string },
  ): string | undefined {
    const { content, active, stack, label } = place;
    if (value.kind === 'reference') {
      const key = referenceKey(value);
      const known = content ? this.objectValues.get(key) : undefined;
      if (known !== undefined) {
        return known;
      }
      const identity = identityText(value);
      if (!content || active.has(key)) {
        return identity;
      }
      let object: PdfObject | undefined;
      try {
        object = this.scopes.lookUp(value);
      } catch (error) {
        if (error instanceof Error && !mustPropagate(error)) {
          return identity;
        }
        throw error;
      }
      if (this.comparedByIdentity(object)) {
        return identity;
      }
      if (object?.kind === 'stream') {
        // Equal dictionaries and equal encoded data decode alike; the data of a stream, an indirect object, is read once for the scan, so comparing it is not charged.
        active.add(key);
        this.push(stack, {
          ...entryParts(object.dictionary),
          head: 'S<',
          tail: `>${String(this.dataId(object.data))}`,
          label,
          content,
          memo: { kind: 'object', key },
        });
        return undefined;
      }
      if (object?.kind === 'array' || object?.kind === 'dictionary') {
        active.add(key);
        this.push(stack, { ...compositeParts(object), label, content, memo: { kind: 'object', key } });
        return undefined;
      }
      if (object?.kind === 'reference') {
        return identity;
      }
      const token = object === undefined ? 'N' : this.scalarText(object);
      this.objectValues.set(key, token);
      return token;
    }
    if (value.kind === 'array' || value.kind === 'dictionary') {
      // A Type 3 font stored directly has no identity of its own, so what it holds is compared by identity: its glyphs are converted as the objects they are.
      const walked = content && !(value.kind === 'dictionary' && this.comparedByIdentity(value));
      const target = value.kind === 'array' ? value : value.entries;
      const known = (walked ? this.directValues.content : this.directValues.identity).get(target);
      if (known !== undefined) {
        return `@${String(known)}`;
      }
      this.push(stack, { ...compositeParts(value), label, content: walked, memo: { kind: 'direct', value: target } });
      return undefined;
    }
    return this.scalarText(value);
  }

  private push(stack: Array<ValueFrame>, frame: Omit<ValueFrame, 'tokens' | 'next'>): void {
    this.budget.charge(frame.steps);
    stack.push({ ...frame, tokens: [], next: 0 });
  }

  /** The token of a value that holds no other value; a name, string or unreadable token stands for the small integer of its text, so that a token as long as its bytes is built once for each time it is charged, and an indirect one, whose token is kept for the scan, costs every further value that names it a token of the same size. */
  private scalarText(value: Exclude<PdfObject, { kind: 'array' | 'dictionary' | 'stream' | 'reference' }>): string {
    if (value.kind === 'null') {
      return 'N';
    }
    if (value.kind === 'boolean') {
      return value.value ? 'T' : 'F';
    }
    if (value.kind === 'integer') {
      return `I${String(value.value)}`;
    }
    if (value.kind === 'real') {
      return typeof value.value === 'number' ? `D${String(value.value)}` : `D${String(value.value.numerator)}/${String(value.value.denominator)}`;
    }
    this.budget.charge(value.bytes.length);
    const kind = value.kind === 'name' ? '/' : value.kind === 'string' ? '(' : '?';
    return `${kind}${String(this.scopes.intern(`scalar ${kind}${hexText(value.bytes)}`))}`;
  }

  /** The small integer that equal stream data shares, found once for the data of each stream, which the scan reads once as an object of its own however many values name it (ISO 32000-1:2008, 7.3.8.1). */
  dataId(bytes: StreamBytes): number {
    const known = this.dataIds.get(bytes);
    if (known !== undefined) {
      return known;
    }
    const key = `${hexText(streamMd5(bytes))}|${String(bytes.byteLength)}`;
    const group = this.data.get(key) ?? [];
    // Equal digests group data, and the bytes decide, so that a collision cannot make different data equal.
    let id = group.find(item => sameStreamBytes(item.bytes, bytes))?.id;
    if (id === undefined) {
      id = this.nextNumber++;
      group.push({ bytes, id });
      this.data.set(key, group);
    }
    this.dataIds.set(bytes, id);
    return id;
  }
}
