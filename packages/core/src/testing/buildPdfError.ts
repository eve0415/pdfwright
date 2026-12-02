import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

/**
 * `BuildPdfError.buildReason` reports why the fixture builder refused input.
 *
 * - `not-latin1` — Text contains a character above U+00FF.
 * - `classic-object-streams` — A section with a classic cross-reference table asks for object streams.
 * - `cross-reference-entry` — An object number, generation or object-stream member index cannot fit in its cross-reference entry.
 * - `free-entry` — The requested free entry cannot be listed.
 * - `xref-stream-number` — A classic section names a cross-reference stream number, or the requested number cannot fit in an entry or is already used in the section.
 * - `classic-xref-stream-encoding` — A classic section requests a cross-reference stream encoding.
 * - `table-rows` — An original classic table would hold more than 65,536 rows.
 * - `original-hybrid` — The original section is hybrid and `BuildPdfOptions.nonConforming` does not allow it.
 */
export type BuildPdfReason =
  | 'not-latin1'
  | 'classic-object-streams'
  | 'cross-reference-entry'
  | 'free-entry'
  | 'xref-stream-number'
  | 'classic-xref-stream-encoding'
  | 'table-rows'
  | 'original-hybrid';

/** A fixture builder refused its input. It is an `InvalidArgumentError` from the main entry, so `instanceof InvalidArgumentError` holds; its `reason` is undefined and `buildReason` says why. */
export class BuildPdfError extends InvalidArgumentError {
  readonly buildReason: BuildPdfReason;

  constructor(message: string, buildReason: BuildPdfReason) {
    super(message);
    this.name = 'BuildPdfError';
    this.buildReason = buildReason;
  }
}
