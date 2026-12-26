import { describe, expect, it } from 'vitest';

import { missingNotices } from './packagedNotices.ts';

const SOURCE = `/*!
 * Copyright (C) 1993 by First.
 * This file is a modification of its original.
 */
// Copyright 2002 Second.
// An ordinary comment.
export const table = {
  /*! third.txt: Copyright 1997 Third. */
  third: 'Copyright in data',
};
`;

describe('missing notices', () => {
  it('names each copyright and modification line the built module lacks, in source order', () => {
    expect(missingNotices(SOURCE, "export const table = { third: 'Copyright in data' };\n")).toStrictEqual([
      'Copyright (C) 1993 by First.',
      'This file is a modification of its original.',
      'Copyright 2002 Second.',
      'third.txt: Copyright 1997 Third.',
    ]);
  });

  it('accepts a notice kept in a comment of another form, and not one kept outside a comment', () => {
    const built = `/*! Copyright 2002 Second. */
/*!
* Copyright (C) 1993 by First.
*/
export const table = {
	//! third.txt: Copyright 1997 Third.
	third: 'This file is a modification of its original.',
};
`;
    expect(missingNotices(SOURCE, built)).toStrictEqual(['This file is a modification of its original.']);
  });
});
