import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

/** Whether one object could not be read because its syntax failed or its stream resolution nested too deeply. */
export const isUnreadableObject = (error: unknown): error is ParseError | ResourceLimitError =>
  error instanceof ParseError || (error instanceof ResourceLimitError && error.reason === 'stream-resolution-depth');
