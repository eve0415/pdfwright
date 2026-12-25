import { ParseError } from '@pdfwright/core';

/**
 * What an `IllustratorParseError` reports in `illustratorReason`.
 *
 * - `native-spot-identity` — Native spot definitions for one colorant have conflicting alternates.
 * - `native-spot-operands` — An Illustrator RGB spot paint has malformed operands.
 * - `native-spot-range` — An Illustrator RGB spot component or tint is out of range.
 * - `native-zstandard` — An Illustrator native Zstandard frame could not be decoded to the expected bytes.
 */
export type IllustratorParseReason = 'native-spot-identity' | 'native-spot-operands' | 'native-spot-range' | 'native-zstandard';

/** Illustrator native data could not be parsed at the reported offset. `illustratorReason` names the cause, and `reason`, which holds only the reasons of `@pdfwright/core`, is undefined. */
export class IllustratorParseError extends ParseError {
  readonly illustratorReason: IllustratorParseReason;

  constructor(message: string, offset: number, illustratorReason: IllustratorParseReason, options?: ErrorOptions) {
    super(message, offset, undefined, options);
    this.name = 'IllustratorParseError';
    this.illustratorReason = illustratorReason;
  }
}
