import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { FunctionResolver } from './pdfFunction.ts';

import { referenceKey } from '../object/objectValues.ts';

/** How a caller reads the objects of a function graph, and what it charges or counts for them. */
export interface FunctionObjects {
  /** The object `value` names, undefined for none. */
  readonly read: (value: PdfDirectObject) => PdfObject | undefined;
  /** Takes each object as it is first read, before a stream's data is decoded, `referenced` telling whether it was read through a reference; what it returns is given to `again` at each later read of the object. */
  readonly first?: (object: PdfObject, referenced: boolean) => number;
  /** The decoded data of a stream. */
  readonly decode: (stream: PdfStream) => Uint8Array;
  /** Takes each later read through `resolve` of an object read through a reference, with what `first` returned for it. */
  readonly again?: (counted: number) => void;
}

/** The resolvers over one caller's reads, and what they have read. */
export interface FunctionReads {
  /** Calls `again` for an object read before: the resolver of a function reader, which copies what it reads each time. */
  readonly resolve: FunctionResolver;
  /** Gives an object read before without calling `again`. */
  readonly quiet: FunctionResolver;
  /** The data of each stream read, by the object given for it. */
  readonly streams: WeakMap<PdfObject, Uint8Array>;
  /** The objects read through references, each once, in the order first read. */
  readonly referenced: () => Array<PdfObject>;
}

const keyOf = (value: PdfDirectObject): string | undefined => (value.kind === 'reference' ? referenceKey(value) : undefined);

/**
 * Reads the objects of a function graph, for a function reader and for what its evaluation costs: an object named through a reference is read and decoded once, and a stream is given with its decoded data.
 * A caller that reads nothing for a value gives the null object, which a function reader takes for an absent entry (ISO 32000-1:2008, 7.3.10 and 7.3.7).
 */
export const functionReads = ({ read, first, decode, again }: FunctionObjects): FunctionReads => {
  const known = new Map<string, { readonly object: PdfObject; readonly counted: number }>();
  const streams = new WeakMap<PdfObject, Uint8Array>();
  const readFirst = (value: PdfDirectObject, key: string | undefined): PdfObject => {
    let object: PdfObject = read(value) ?? { kind: 'null' };
    const counted = first?.(object, key !== undefined) ?? 0;
    if (object.kind === 'stream') {
      const data = decode(object);
      object = { kind: 'stream', dictionary: object.dictionary, data };
      streams.set(object, data);
    }
    if (key !== undefined) {
      known.set(key, { object, counted });
    }
    return object;
  };
  return {
    resolve: value => {
      const key = keyOf(value);
      const before = key === undefined ? undefined : known.get(key);
      if (before === undefined) {
        return readFirst(value, key);
      }
      again?.(before.counted);
      return before.object;
    },
    quiet: value => {
      const key = keyOf(value);
      return (key === undefined ? undefined : known.get(key)?.object) ?? readFirst(value, key);
    },
    streams,
    referenced: () => Array.from(known.values(), ({ object }) => object),
  };
};
