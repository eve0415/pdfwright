import { describe, expect, it } from 'vitest';

import { parseOpenTypeFont } from '../packages/core/src/font/fontFile/parseOpenTypeFont.ts';
import { syntheticCff, syntheticCffTable } from '../packages/core/src/testing/syntheticCff.ts';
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
    const both = syntheticSfnt(
      [...syntheticFontTables(OPTIONS, 'cff', false), ['CFF ', [...syntheticCffTable(OPTIONS).bytes]], ['CFF2', [2, 0, 5, 0, 0]]],
      'cff',
    );
    const damaged = syntheticCff({ ...OPTIONS, malformed: 'index-offsize-zero' });
    // A Top DICT SyntheticBase (12 20) is refused with UnsupportedFeatureError reason font-cff-synthetic.
    const synthetic = syntheticCff({ ...OPTIONS, extraDict: { top: [139, 12, 20] } });
    expect([cff2, both, syntheticCff(OPTIONS), damaged, synthetic].map(bytes => hasCff2Outlines(bytes, 0))).toStrictEqual([true, false, false, false, false]);
    expect(() => parseOpenTypeFont(synthetic)).toThrow(expect.objectContaining({ reason: 'font-cff-synthetic' }));
  });

  it('sets apart no face of a file it cannot read', () => {
    expect(hasCff2Outlines(new Uint8Array([0x4f, 0x54, 0x54, 0x4f]), 0)).toBe(false);
  });
});

describe('isRequiredFamily', () => {
  it('names the static Noto CJK faces and the URW base35 faces, and no variable Noto CJK face or other font', () => {
    expect(
      [
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
        '/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc',
        '/usr/share/fonts/opentype/noto/NotoSansCJKjp-Regular.otf',
        '/usr/share/fonts/opentype/noto/NotoSansMonoCJKjp-Bold.otf',
        '/usr/share/fonts/opentype/urw-base35/NimbusSans-Regular.otf',
        '/usr/share/fonts/opentype/tlwg/Loma.otf',
        '/usr/share/fonts/opentype/unifont/unifont.otf',
        '/usr/share/fonts/opentype/noto/NotoSansCJK-VF.otf.ttc',
        '/usr/share/fonts/opentype/noto/NotoSerifCJK-VF.otf.ttc',
        '/usr/share/fonts/opentype/noto/NotoSansCJK-VF.ttc',
        '/usr/share/fonts/opentype/noto/NotoSansCJKjp-VF.otf',
        '/usr/share/fonts/opentype/noto/NotoSansCJKVariable.otf',
        '/usr/local/share/fonts/SourceSerif4Variable-Roman.otf',
      ].map(file => isRequiredFamily([file, 0])),
    ).toStrictEqual([true, true, true, true, true, false, false, false, false, false, false, false, false]);
  });
});
