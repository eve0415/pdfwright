import { PdfwrightError } from './pdfwrightError.ts';

/**
 * `InvalidProfileError.reason` reports an ICC profile refusal. The error also carries a byte offset and, where applicable, the tag (ICC.1:2022, 7.2–7.3).
 *
 * - `truncated` — The supplied bytes end before the profile header or tag count.
 * - `bad-signature` — The ICC header has no acsp signature.
 * - `size-mismatch` — The declared profile size is below 132 or exceeds the supplied bytes.
 * - `unsupported-version` — The ICC profile version is unsupported.
 * - `unknown-class` — The profile class is unknown.
 * - `unknown-color-space` — The data colour space or profile connection space is unknown or invalid.
 * - `tag-table-out-of-bounds` — The tag table extends past the declared profile size.
 * - `tag-out-of-bounds` — A tag's data lies outside the permitted profile data area.
 * - `tag-overlap` — The data of two tags overlaps without sharing the same extent.
 * - `duplicate-tag` — More than one tag record has the same signature.
 * - `tag-type-mismatch` — A tag's data type differs from the type required there.
 * - `bad-tag-data` — A tag's contents or a profile field are malformed.
 * - `channel-mismatch` — The lookup table channel counts disagree with the header.
 * - `missing-required-tag` — The profile lacks a tag required for the requested operation.
 * - `singular-matrix` — The profile's colour matrix cannot be inverted.
 */
export type InvalidProfileReason =
  | 'truncated'
  | 'bad-signature'
  | 'size-mismatch'
  | 'unsupported-version'
  | 'unknown-class'
  | 'unknown-color-space'
  | 'tag-table-out-of-bounds'
  | 'tag-out-of-bounds'
  | 'tag-overlap'
  | 'duplicate-tag'
  | 'tag-type-mismatch'
  | 'bad-tag-data'
  | 'channel-mismatch'
  | 'missing-required-tag'
  | 'singular-matrix';

/** An ICC profile is malformed or has unsupported profile structure. */
export class InvalidProfileError extends PdfwrightError {
  override readonly code = 'invalid-profile' as const;
  readonly reason: InvalidProfileReason;
  readonly offset: number;
  readonly tag: string | undefined;

  constructor(message: string, reason: InvalidProfileReason, location: { offset: number; tag?: string }) {
    super(message, 'invalid-profile');
    this.name = 'InvalidProfileError';
    this.reason = reason;
    this.offset = location.offset;
    this.tag = location.tag;
  }
}
