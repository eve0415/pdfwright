import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { shownValue } from '../error/shownValue.ts';

import { isUint8Array } from './isUint8Array.ts';

// One from another realm reads as bytes by its internal slot, and a Proxy of one, which has none, by its prototype.
const readsAsBytes = (value: unknown): boolean =>
  isUint8Array(value) || (typeof value === 'object' && value !== null && Object.prototype.isPrototypeOf.call(Uint8Array.prototype, value));

/** Refuses a value that is not a Uint8Array, such as an ArrayBuffer or a string, as the parameter `argument` of the public function `call`, with InvalidArgumentError `invalid-stream-data`, before it is read as empty or damaged data. */
export const requireBytes = (call: string, value: unknown, argument: string): void => {
  if (!readsAsBytes(value)) {
    throw new InvalidArgumentError(`${call}: ${argument} ${shownValue(value)} is not a Uint8Array`, 'invalid-stream-data', argument);
  }
};
