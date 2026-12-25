import { describe, expect, it } from 'vitest';

import { withoutSubsetTag } from './fontValues.ts';

describe('font values', () => {
  it.each([
    ['ABCDEF+Name', 'Name'],
    ['ABCDEf+Name', 'ABCDEf+Name'],
    ['ABCDE+Name', 'ABCDE+Name'],
    ['ABCDEFG+Name', 'ABCDEFG+Name'],
    ['ABCDEF-Name', 'ABCDEF-Name'],
    ['xABCDEF+Name', 'xABCDEF+Name'],
  ])('reads the font name %s without its subset tag as %s', (name, expected) => {
    // ISO 32000-1:2008, 9.6.4: "The tag shall consist of exactly six uppercase letters", followed by a plus sign.
    expect(withoutSubsetTag(name)).toBe(expected);
  });
});
