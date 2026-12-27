import { describe, expect, it } from 'vitest';

import { dictNumber, syntheticCffTable } from '../../testing/syntheticCff.ts';

import { cffFontMatrixReader } from './cffFontMatrix.ts';
import { checkCffTable } from './cffTable.ts';

describe('cffFontMatrixReader', () => {
  it("applies a CID-keyed font's Font DICT FontMatrix, then the Top DICT's, each shearing by amounts of its own", () => {
    const { bytes } = syntheticCffTable({
      name: 'Sheared',
      unitsPerEm: 1000,
      glyphs: [{ advance: 500 }],
      characters: [],
      keying: { kind: 'cid', fontDicts: [{ fontMatrix: [2, 3, 5, 7, 0, 0] }] },
      // FontMatrix (12 7) [11 13 17 19 0 0] in the Top DICT.
      extraDict: { top: [...[11, 13, 17, 19, 0, 0].flatMap(dictNumber), 12, 7] },
    });
    // Adobe Technical Note #5176, 18 and ISO 32000-1:2008, 8.3.4: [2 3 5 7] × [11 13 17 19] is [2·11 + 3·17, 2·13 + 3·19, 5·11 + 7·17, 5·13 + 7·19].
    expect(cffFontMatrixReader(checkCffTable(bytes, 1))(0)).toStrictEqual({ matrix: [73, 83, 174, 198, 0, 0], untranslated: true });
  });
});
