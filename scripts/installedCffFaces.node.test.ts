import { describe, expect, it } from 'vitest';

import { syntheticCff } from '../packages/core/src/testing/syntheticCff.ts';
import { syntheticFontTables, syntheticSfnt } from '../packages/core/src/testing/syntheticTrueType.ts';

import { hasCff2Outlines, isRequiredFamily } from './installedCffFaces.ts';

const OPTIONS = {
  name: 'Census',
  glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 500] }],
  characters: [[0x41, 1]],
} as const;

describe('hasCff2Outlines', () => {
  it('sets apart a face with a CFF2 table, and no face with a CFF table, read or refused for another reason', () => {
    const cff2 = syntheticSfnt([...syntheticFontTables(OPTIONS, 'cff', false), ['CFF2', [2, 0, 5, 0, 0]]], 'cff');
    const damaged = syntheticCff({ ...OPTIONS, malformed: 'index-offsize-zero' });
    expect([cff2, syntheticCff(OPTIONS), damaged].map(bytes => hasCff2Outlines(bytes, 0))).toStrictEqual([true, false, false]);
  });

  it('sets apart no face of a file it cannot read', () => {
    expect(hasCff2Outlines(new Uint8Array([0x4f, 0x54, 0x54, 0x4f]), 0)).toBe(false);
  });
});

describe('isRequiredFamily', () => {
  it('names the Noto CJK and URW base35 faces and no other', () => {
    expect(
      [
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc',
        '/usr/share/fonts/opentype/urw-base35/NimbusSans-Regular.otf',
        '/usr/share/fonts/opentype/tlwg/Loma.otf',
        '/usr/share/fonts/opentype/unifont/unifont.otf',
        '/usr/share/fonts/opentype/noto/NotoSansCJKVariable.otf',
        '/usr/local/share/fonts/SourceSerif4Variable-Roman.otf',
      ].map(file => isRequiredFamily([file, 0])),
    ).toStrictEqual([true, true, true, false, false, false, false]);
  });
});
