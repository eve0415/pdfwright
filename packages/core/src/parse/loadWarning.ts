import { cutDetail } from '../warning/warningText.ts';

/** Typed codes for tolerated or reconstructed PDF damage, from header and cross-reference repairs to stream and page problems under ISO 32000-1:2008, 7.5, and `warnings-truncated`, the last warning of a document that kept only its first 1,024, whose detail counts the rest. */
export type LoadWarningCode =
  | 'junk-before-header'
  | 'startxref-corrected'
  | 'trailing-data-after-eof'
  | 'missing-eof'
  | 'xref-entry-length'
  | 'trailer-size-too-small'
  | 'prev-cycle'
  | 'xref-reconstructed'
  | 'xref-stream-trailing-data'
  | 'xref-stream-index-order'
  | 'stream-length-recovered'
  | 'stream-keyword-cr'
  | 'stream-keyword-eol'
  | 'missing-endobj'
  | 'duplicate-key'
  | 'malformed-name-escape'
  | 'name-contains-null'
  | 'name-too-long'
  | 'invalid-token'
  | 'objstm-offsets-unsorted'
  | 'objstm-extends-cycle'
  | 'flate-trailing-data'
  | 'flate-truncated-trailer'
  | 'flate-checksum-mismatch'
  | 'dangling-reference'
  | 'generation-mismatch'
  | 'page-count-mismatch'
  | 'resources-missing'
  | 'unknown-xref-entry-type'
  | 'xref-entry-offset-zero'
  | 'mixed-xref-chain'
  | 'recovery-ambiguous-object'
  | 'recovery-unreadable-object'
  | 'warnings-truncated';

/** A nonfatal load finding with optional byte offset and object number; parsing continues when the damaged construct can be handled under ISO 32000-1:2008, 7.5. */
export interface LoadWarning {
  readonly code: LoadWarningCode;
  readonly detail: string;
  readonly offset?: number;
  readonly objectNumber?: number;
  /** For `duplicate-key`, the bytes of the key the dictionary repeats, as decoded from the name; the dictionary as read keeps its last value. A loaded document's warnings carry it only for a key of at most 256 bytes, and leave it out for a longer one, whose detail still quotes its first 256 bytes. */
  readonly key?: Uint8Array;
}

/** The most bytes of the file a load warning's detail quotes. */
export const MAX_QUOTED_BYTES = 256;

/** Bytes of the file as a load warning's detail quotes them: each of the first MAX_QUOTED_BYTES as the Latin-1 character of its value, so that a cut never splits a character, then `…` when there were more, decoded in one step so that the detail holds one flat string. */
export const quotedBytes = (bytes: Uint8Array): string => {
  const quoted = String.fromCharCode(...bytes.subarray(0, MAX_QUOTED_BYTES));
  return bytes.length > MAX_QUOTED_BYTES ? `${quoted}…` : quoted;
};

/** The most warnings a loaded document keeps, in the order they were reported; the rest are counted in one final `warnings-truncated` warning. */
export const MAX_LOAD_WARNINGS = 1024;

// A warning without its key.
const withoutKey = ({ code, detail, offset, objectNumber }: LoadWarning): LoadWarning => {
  if (offset === undefined) {
    return objectNumber === undefined ? { code, detail } : { code, detail, objectNumber };
  }
  return objectNumber === undefined ? { code, detail, offset } : { code, detail, offset, objectNumber };
};

/** A warning as a loaded document keeps it: its detail cut by cutDetail, and its key only when it is at most MAX_QUOTED_BYTES bytes; the warning itself when neither is cut. */
export const keptWarning = (warning: LoadWarning): LoadWarning => {
  const kept = warning.key !== undefined && warning.key.length > MAX_QUOTED_BYTES ? withoutKey(warning) : warning;
  const detail = cutDetail(kept.detail);
  return detail === kept.detail ? kept : { ...kept, detail };
};

/**
 * The warnings of a parse held until it is known whether to report them, bounded as a loaded document's warnings are: the first MAX_LOAD_WARNINGS as keptWarning keeps them, and past those, for each code, the first warning of that code as keptWarning keeps it and how many came.
 * Whatever reads the replay sees every code reported and as many warnings as were added, so that a log counts the same total and a reader that looks only at codes misses none.
 */
export class HeldWarnings {
  readonly #held: Array<LoadWarning> = [];
  readonly #further = new Map<LoadWarningCode, { readonly warning: LoadWarning; count: number }>();

  add(warning: LoadWarning): void {
    if (this.#held.length < MAX_LOAD_WARNINGS) {
      this.#held.push(keptWarning(warning));
      return;
    }
    const further = this.#further.get(warning.code);
    if (further === undefined) {
      this.#further.set(warning.code, { warning: keptWarning(warning), count: 1 });
    } else {
      further.count++;
    }
  }

  /** Gives `warn` the warnings held in order, then for each further code, in the order the codes first came, its first warning once for each warning of that code. */
  replay(warn: (warning: LoadWarning) => void): void {
    for (const warning of this.#held) {
      warn(warning);
    }
    for (const { warning, count } of this.#further.values()) {
      for (let repeat = 0; repeat < count; repeat++) {
        warn(warning);
      }
    }
  }
}
