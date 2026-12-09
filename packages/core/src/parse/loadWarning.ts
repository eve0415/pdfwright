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
