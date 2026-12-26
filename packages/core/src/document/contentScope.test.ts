import { describe, expect, it } from 'vitest';

import { ContentScope } from './contentScope.ts';

// The operators that stood where they may not, and what the others left open.
const followed = (operators: string) => {
  const scope = new ContentScope();
  const misplaced = operators.split(' ').filter(operator => !scope.follow({ operator }));
  const { openSaves, unmatchedRestores, openMarks, marksInText, textOpen, pathOpen, imageWaits, leftOpen } = scope;
  return { misplaced, openSaves, unmatchedRestores, openMarks, marksInText, textOpen, pathOpen, imageWaits, leftOpen };
};

// What waits, the saves counted and what is open once an inline image and then other operators are followed.
const afterImage = (image: Parameters<ContentScope['follow']>[0], operators: ReadonlyArray<string>): ReadonlyArray<unknown> => {
  const scope = new ContentScope();
  scope.follow(image);
  for (const operator of operators) {
    scope.follow({ operator });
  }
  return [scope.imageWaits, scope.openSaves, scope.leftOpen];
};

const CLOSED = {
  misplaced: [],
  openSaves: 0,
  unmatchedRestores: 0,
  openMarks: 0,
  marksInText: 0,
  textOpen: false,
  pathOpen: false,
  imageWaits: undefined,
  leftOpen: undefined,
};
const SAVE = 'a graphics state save';
const MARK = 'a marked-content sequence';
const TEXT = 'a text object';

describe('what content leaves open', () => {
  it.each([
    ['q cm Q', {}],
    ['cm q q Q', { openSaves: 1, leftOpen: SAVE }],
    ['Q q Q Q', { misplaced: ['Q', 'Q'], unmatchedRestores: 2 }],
    // An unmatched Q before a q is not paired with it.
    ['Q q', { misplaced: ['Q'], unmatchedRestores: 1, openSaves: 1, leftOpen: SAVE }],
    ['BMC BT BDC BMC EMC', { openMarks: 2, marksInText: 1, textOpen: true, leftOpen: TEXT }],
    ['BT BMC ET', { openMarks: 1, leftOpen: MARK }],
    ['BMC BT EMC EMC', { misplaced: ['EMC'], textOpen: true, leftOpen: TEXT }],
    ['ET BT BT ET', { misplaced: ['ET', 'BT'] }],
    ['q BMC BT re', { openSaves: 1, openMarks: 1, textOpen: true, pathOpen: true, leftOpen: 'a path neither painted nor clipped' }],
  ])('follows %s', (operators, expected) => {
    expect(followed(operators)).toStrictEqual({ ...CLOSED, ...expected });
  });

  // ISO 32000-1:2008, 8.9.7: an image's data ends at EI, and what is read as operators before it is data.
  it('follows nothing after an inline image that is not ended, until the EI that ends its data', () => {
    const inlineImage = { parameters: [], data: new Uint8Array(1) };
    expect([
      afterImage({ operator: 'BI', inlineImage }, ['q']),
      afterImage({ operator: 'BI', inlineImage, unendedImage: true }, ['q']),
      afterImage({ operator: 'BI', inlineImage, unendedImage: true }, ['q', 'EI', 'q', 'q']),
      afterImage({ operator: 'BI' }, ['q', 'EI', 'q', 'q']),
    ]).toStrictEqual([
      [undefined, 1, SAVE],
      ['EI', 0, 'an inline image with no EI'],
      [undefined, 2, SAVE],
      ['ID', 0, 'an inline image with no ID'],
    ]);
  });

  // ISO 32000-1:2008, 8.5.2, Table 59 and 8.5.3.1, Table 60; W and W* apply at the operator that ends the path (8.5.4).
  it('opens a path with every construction operator and ends it with every painting one alone', () => {
    const constructs = ['m', 'l', 'c', 'v', 'y', 'h', 're'];
    const ends = ['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n'];
    const keeps = ['W', 'W*', 'Do', 'q', 'cm'];
    expect([
      constructs.filter(operator => followed(operator).pathOpen),
      ends.filter(operator => !followed(`re ${operator}`).pathOpen),
      keeps.filter(operator => followed(`re ${operator}`).pathOpen),
    ]).toStrictEqual([constructs, ends, keeps]);
  });
});
