import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';

/** Options shared by text drawing, measurement and font selection. */
export interface TextOptions {
  /** Places remaining attached marks over their base with zero advance by default. Use 'leave' to draw them after the base at their nominal advances. Both modes use covered canonical compositions. */
  readonly marks?: 'place' | 'leave';
}

export const shouldPlaceMarks = (marks: unknown): boolean => {
  if (marks === undefined || marks === 'place') {
    return true;
  }
  if (marks === 'leave') {
    return false;
  }
  throw new InvalidArgumentError("marks must be 'place' or 'leave'", 'text-marks');
};
