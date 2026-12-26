import type { ObjectResolver } from '../../document/loadedPage.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { RevisedObjects } from '../../operation/itemWork.ts';

import { compareBytes } from '../../bytes/compareBytes.ts';
import { hexText } from '../../bytes/hexText.ts';
import { ParseError } from '../../error/parseError.ts';
import { unreadable } from '../../error/unreadable.ts';
import { createMd5 } from '../../hash/md5.ts';
import { streamMd5 } from '../../hash/streamMd5.ts';
import { numberOf } from '../../object/objectValues.ts';
import { chargeItems, operationMemo } from '../../operation/itemWork.ts';
import { currentMeter } from '../../operation/operation.ts';

/** What the references inside a colour space are resolved through. */
export type DefinitionObjects = ObjectResolver & RevisedObjects;

type Container = Extract<PdfObject, { readonly kind: 'array' | 'dictionary' | 'stream' }>;

// The digest of an array, dictionary or stream, and how many levels of them it holds, itself included.
interface Digest {
  readonly bytes: Uint8Array;
  readonly levels: number;
}

// How many arrays, dictionaries and streams are followed inside one another, through references or not. The function reader follows functions 16 deep (ISO 32000-1:2008, 7.10.4), each a dictionary in the Functions array of the one before, so no tint transform that can be evaluated reaches it, and a value that refers to itself does.
const MAX_LEVELS = 64;

// The first byte of each value hashed. Every value is hashed as its tag and one number, a length where bytes or items follow, so that no two values hash the same bytes.
const TAGS = {
  null: 0,
  boolean: 1,
  number: 2,
  name: 3,
  string: 4,
  invalid: 5,
  array: 6,
  dictionary: 7,
  stream: 8,
  reference: 9,
  absent: 10,
} as const;

const DIGEST_BYTES = 16;

const digests = operationMemo<Digest>(() => DIGEST_BYTES);

const isContainer = (value: PdfObject | undefined): value is Container => value?.kind === 'array' || value?.kind === 'dictionary' || value?.kind === 'stream';

/** Hashes values in order. Equal values hash alike however they are written: an integer as an equal real, dictionary keys in any order and, where references are followed, a value as a reference to it. */
class DefinitionHash {
  private readonly objects: DefinitionObjects;
  // Whether references are followed, or hashed as the objects they name.
  private readonly follow: boolean;
  // The arrays, dictionaries and streams the values are in.
  private readonly depth: number;
  private readonly hash = createMd5();
  private readonly head = new Uint8Array(9);
  private readonly number = new DataView(this.head.buffer, 1);
  /** The most levels of arrays, dictionaries and streams a value hashed so far holds. */
  levels = 0;

  constructor(objects: DefinitionObjects, follow: boolean, depth: number) {
    this.objects = objects;
    this.follow = follow;
    this.depth = depth;
  }

  private tagged(tag: keyof typeof TAGS, value: number): void {
    this.head[0] = TAGS[tag];
    // Adding 0 makes -0 the 0 it equals.
    this.number.setFloat64(0, value + 0);
    this.hash.update(this.head);
  }

  private bytes(tag: 'name' | 'string' | 'invalid', bytes: Uint8Array): void {
    currentMeter().charge(bytes.length);
    this.tagged(tag, bytes.length);
    this.hash.update(bytes);
  }

  private entries(entries: PdfDictionaryEntries): void {
    chargeItems(entries.size);
    this.tagged('dictionary', entries.size);
    for (const [key, value] of [...entries.entries()].toSorted(([left], [right]) => compareBytes(left, right))) {
      this.bytes('name', key);
      this.value(value);
    }
  }

  private contents(container: Container): void {
    if (container.kind === 'array') {
      chargeItems(container.items.length);
      this.tagged('array', container.items.length);
      for (const item of container.items) {
        this.value(item);
      }
    } else if (container.kind === 'dictionary') {
      this.entries(container.entries);
    } else {
      this.entries(container.dictionary);
      currentMeter().charge(container.data.byteLength);
      this.tagged('stream', container.data.byteLength);
      this.hash.update(streamMd5(container.data));
    }
  }

  // Values hashed as they are written end where the parser's own nesting limit ends them.
  private checkLevels(levels: number): void {
    if (this.follow && this.depth + levels > MAX_LEVELS) {
      throw new ParseError(`its values nest more than ${String(MAX_LEVELS)} levels deep or refer to themselves`, 0);
    }
  }

  // An array, dictionary or stream is hashed as the digest of what it holds. With `keep`, references followed, that digest is kept for the operation, so that an object any number of values refer to is read once.
  private container(container: Container, keep: boolean): void {
    const read = (): Digest => {
      this.checkLevels(1);
      const inner = new DefinitionHash(this.objects, this.follow, this.depth + 1);
      inner.contents(container);
      return { bytes: inner.digest(), levels: inner.levels + 1 };
    };
    const { bytes, levels } = keep && this.follow ? digests(container, this.objects, read) : read();
    // A digest kept from a shallower place is refused where reading it again would be, so that what was read before changes nothing.
    this.checkLevels(levels);
    this.levels = Math.max(this.levels, levels);
    this.tagged(container.kind, DIGEST_BYTES);
    this.hash.update(bytes);
  }

  value(value: PdfObject | undefined, keep = false): void {
    if (value === undefined) {
      this.tagged('absent', 0);
    } else if (isContainer(value)) {
      this.container(value, keep);
    } else if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
      this.bytes(value.kind, value.bytes);
    } else if (value.kind === 'integer' || value.kind === 'real') {
      this.tagged('number', numberOf(value) ?? 0);
    } else if (value.kind === 'boolean') {
      this.tagged('boolean', value.value ? 1 : 0);
    } else if (value.kind === 'null') {
      this.tagged('null', 0);
    } else if (this.follow) {
      const object = this.objects.deref(value);
      if (object?.kind === 'reference') {
        this.reference(object);
      } else {
        this.value(object, true);
      }
    } else {
      this.reference(value);
    }
  }

  private reference({ objectNumber, generation }: Extract<PdfObject, { readonly kind: 'reference' }>): void {
    this.tagged('reference', objectNumber);
    this.tagged('reference', generation);
  }

  digest(): Uint8Array {
    return this.hash.digest();
  }
}

/**
 * The definition of an alternate space and tint transform, equal for two pairs equal in value: references are followed, stream data is compared as it is encoded, and what a value refers to is read once in an operation.
 * Throws ParseError for values that refer to themselves or nest more than 64 levels deep, and what resolving a reference throws.
 */
export const alternateDefinition = (objects: DefinitionObjects, space: PdfObject | undefined, tint: PdfObject | undefined): string => {
  const hash = new DefinitionHash(objects, true, 0);
  hash.value(space, true);
  hash.value(tint, true);
  return hexText(hash.digest());
};

/** The definition of an alternate space and tint transform that `alternateDefinition` cannot read: equal only for two pairs written alike, with each reference inside them naming the same object, so that two definitions that may differ where they are not read never compare equal. */
export const writtenDefinition = (objects: DefinitionObjects, space: PdfObject | undefined, tint: PdfObject | undefined): string => {
  const hash = new DefinitionHash(objects, false, 0);
  for (const value of [space, tint]) {
    let object = value;
    try {
      object = value?.kind === 'reference' ? objects.deref(value) : value;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
    }
    hash.value(object);
  }
  return hexText(hash.digest());
};
