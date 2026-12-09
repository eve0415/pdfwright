import { ParseError } from '@pdfwright/core';

/** A private-data stream has the wrong type, the block keys disagree on numbering, spelling or which stream each key names, or (`warnings-truncated`) the loaded document's warnings were cut short, so a repeated block key cannot be ruled out. */
export type IllustratorContainerReason = 'block-numbering' | 'block-reference' | 'block-spelling' | 'stream-type' | 'warnings-truncated';

/** A malformed private-data entry in an Illustrator page-piece dictionary, or blocks that cannot be joined safely. The `containerReason` field identifies the cause. */
export class IllustratorContainerError extends ParseError {
  readonly containerReason: IllustratorContainerReason;

  constructor(message: string, containerReason: IllustratorContainerReason) {
    super(message, 0);
    this.name = 'IllustratorContainerError';
    this.containerReason = containerReason;
  }
}
