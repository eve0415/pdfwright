import { describe, expect, it } from 'vitest';

import { readContent } from '../content/contentOperations.ts';
import { ValidationError } from '../error/validationError.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { inlineEntries } from './inlineImageEntries.ts';

const entriesOf = (parameters: string): ReturnType<typeof inlineEntries> => {
  const image = [...readContent(latin1Bytes(`BI ${parameters} ID\n\u{0}\nEI`), 32)][0]?.inlineImage;
  if (image === undefined) {
    throw new Error('the inline image is missing');
  }
  return inlineEntries(image, 'inline image');
};

describe('the entries of a converted inline image', () => {
  // ISO 32000-1:2008, 8.9.7, Table 93. 7.3.7 leaves the value of a repeated key undefined, and conversion reads the one renderPage draws with.
  it.each([
    { written: 'abbreviated', parameters: '/W 3', width: 3 },
    { written: 'in full', parameters: '/Width 3', width: 3 },
    { written: 'twice, abbreviated first', parameters: '/W 3 /Width 4', width: 4 },
    { written: 'twice, in full first', parameters: '/Width 3 /W 4', width: 4 },
    { written: 'twice in one spelling', parameters: '/W 3 /W 4', width: 4 },
  ])('reads a width written $written', ({ parameters, width }) => {
    expect(entriesOf(parameters).size('Width')).toBe(width);
  });

  it.each([
    { fault: 'a key that is not a name', parameters: '/W 3 4 5' },
    { fault: 'a key without a value', parameters: '/W 3 /H' },
    { fault: 'a delimiter for a value', parameters: '/W ] /H 1' },
  ])('refuses $fault', ({ parameters }) => {
    expect(() => entriesOf(parameters)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
  });
});
