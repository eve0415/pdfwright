import { ParseError } from '@pdfwright/core';

/** A private-data stream has the wrong type, or the block keys disagree on numbering, spelling or which stream each key names. */
export type IllustratorContainerReason = 'block-numbering' | 'block-reference' | 'block-spelling' | 'stream-type';

/** A malformed private-data entry in an Illustrator page-piece dictionary. The `containerReason` field identifies the invalid entry. */
export class IllustratorContainerError extends ParseError {
  readonly containerReason: IllustratorContainerReason;

  constructor(message: string, containerReason: IllustratorContainerReason) {
    super(message, 0);
    this.name = 'IllustratorContainerError';
    this.containerReason = containerReason;
  }
}
