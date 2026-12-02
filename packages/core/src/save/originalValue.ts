import type { ObjectStore } from '../document/objectStore.ts';
import type { LexContext } from '../parse/lexer.ts';
import type { FileParseLimits, SourceNode } from '../parse/parseObject.ts';

import { currentMeter } from '../document/operation.ts';
import { Lexer } from '../parse/lexer.ts';
import { chargeLexer, fileValueLimit, parseAnnotated } from '../parse/parseObject.ts';
import { COMPRESSED, IN_FILE } from '../xref/objectIndex.ts';

/** An object's value as parsed from the source, with the spans of its parts in `bytes`; for a stream, its dictionary. */
export interface OriginalValue {
  readonly node: SourceNode;
  readonly bytes: Uint8Array;
}

// A context per parse, so that interned names do not outlive it.
const quiet = (maxTokenBytes: number): LexContext => ({
  maxTokenBytes,
  warn: (): void => {
    // The object was parsed, with warnings, when it was loaded.
  },
  names: new Map(),
});

/** Annotates source syntax for verbatim copying or comparison under the limits used to load it. */
export const annotateOriginal = (bytes: Uint8Array, limits: FileParseLimits): OriginalValue => {
  const lexer = new Lexer({ bytes, base: 0, final: true }, 0, quiet(limits.maxTokenBytes));
  try {
    return { node: parseAnnotated(lexer, limits.maxNesting, fileValueLimit(limits)), bytes };
  } finally {
    chargeLexer(currentMeter(), lexer);
  }
};

/** The annotated original of a source object, or undefined for an object the source does not hold. */
export const originalValue = (store: ObjectStore, objectNumber: number): OriginalValue | undefined => {
  const entry = store.index.get(objectNumber);
  if (entry.type === COMPRESSED) {
    const stream = store.objectStream(entry.location);
    const member = stream.members[entry.generation];
    return member === undefined ? undefined : annotateOriginal(stream.data.subarray(member.start, member.end), store.parseLimits);
  }
  if (entry.type !== IN_FILE) {
    return undefined;
  }
  const source = store.loadWithoutData(objectNumber)?.source;
  if (source?.kind !== 'file') {
    return undefined;
  }
  return annotateOriginal(store.source.copy(source.valueStart, source.stream?.dictionaryEnd ?? source.valueEnd).bytes, store.parseLimits);
};
