import type { ResourceLimitReason } from './resourceLimitError.ts';

import { ResourceLimitError } from './resourceLimitError.ts';

const OBJECT_LIMITS: ReadonlySet<ResourceLimitReason> = new Set([
  'max-nesting',
  'max-object-values',
  'max-token-bytes',
  'max-object-bytes',
  'max-decoded-bytes',
  'max-object-stream-members',
  'stream-resolution-depth',
]);

/** Whether an error means that one object passes a limit on what one object holds, or that finding its Length or the object stream that holds it does, which the read of another object need not pass. A budget, a stop or a bound on what a call holds is no such limit. */
export const passesObjectLimit = (error: unknown): boolean => error instanceof ResourceLimitError && OBJECT_LIMITS.has(error.reason);
