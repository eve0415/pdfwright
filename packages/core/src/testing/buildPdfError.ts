import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

/**
 * Why a fixture builder refused its input: `not-latin1` for text with a character above U+00FF, `classic-object-streams` for object streams in a section with a classic cross-reference table, `cross-reference-entry` for an object number, generation or object-stream member index no cross-reference entry can hold, `free-entry` for a free entry that cannot be listed, `xref-stream-number` for a cross-reference stream number on a classic section or one that no cross-reference entry can hold or that its section already uses, `classic-xref-stream-encoding` for a cross-reference stream encoding on a classic section, `table-rows` for an original classic table of more than 65,536 rows, and `original-hybrid` for a hybrid original section that `BuildPdfOptions.nonConforming` does not ask for.
 * Each is a refusal of what the caller asked the builder to write, so it is an argument error rather than a `ResourceLimitError`, which pdfwright keeps for work on input it reads.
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
