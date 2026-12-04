import { describe, expect, it } from 'vitest';

import { resolvedScriptTags, scriptTagOf } from './verticalText.ts';

// The tag of each character, by its UTF-16 offset, leaving out the offsets of low surrogates.
const tags = (text: string): Array<string | undefined> => {
  const resolved = resolvedScriptTags(text);
  const result: Array<string | undefined> = [];
  for (let index = 0; index < text.length; index++) {
    result.push(resolved[index]);
    if ((text.codePointAt(index) ?? 0) > 0xff_ff) {
      index++;
    }
  }
  return result;
};

describe('scriptTagOf', () => {
  it('gives the OpenType tag of each mapped script, neutral for Common and Inherited, and DFLT for any other script or an unassigned code point', () => {
    // あ Hiragana, ア Katakana, ｱ halfwidth Katakana, 漢 and 々 Han, 𠀋 Han beyond the BMP, A Latin, Ａ fullwidth Latin, Ω Greek, Ж Cyrillic, 한 Hangul, ㄅ Bopomofo.
    expect(['あ', 'ア', 'ｱ', '漢', '々', '𠀋', 'A', 'Ａ', 'Ω', 'Ж', '한', 'ㄅ'].map(character => scriptTagOf(character.codePointAt(0) ?? 0))).toStrictEqual([
      'kana',
      'kana',
      'kana',
      'hani',
      'hani',
      'hani',
      'latn',
      'latn',
      'grek',
      'cyrl',
      'hang',
      'bopo',
    ]);
    // 、 。 「 ー ･ 1 and U+3099 (combining voiced sound mark, Inherited) take their script from the text around them; ก is Thai and U+0378 is unassigned.
    expect(['、', '。', '「', 'ー', '･', '1', '゙', 'ก', '͸'].map(character => scriptTagOf(character.codePointAt(0) ?? 0))).toStrictEqual([
      'neutral',
      'neutral',
      'neutral',
      'neutral',
      'neutral',
      'neutral',
      'neutral',
      'DFLT',
      'DFLT',
    ]);
  });

  it('reads the first and last code point of a range', () => {
    // Hiragana 3041 to 3096, then Inherited 3099 to 309A and Common 309B to 309C.
    expect([0x30_40, 0x30_41, 0x30_96, 0x30_97, 0x30_99, 0x30_9a, 0x30_9b].map(scriptTagOf)).toStrictEqual([
      'DFLT',
      'kana',
      'kana',
      'DFLT',
      'neutral',
      'neutral',
      'neutral',
    ]);
  });
});

describe('resolvedScriptTags', () => {
  it('gives a Common character the script of the nearest character before it that has one', () => {
    // 「 after 漢 takes hani, the 、 after か takes kana, and the ー after カ takes kana, not hani from the first character.
    expect(tags('漢「か、カー')).toStrictEqual(['hani', 'hani', 'kana', 'kana', 'kana', 'kana']);
  });

  it('gives Common characters at the start the script of the nearest character after them', () => {
    expect(tags('「（A、漢')).toStrictEqual(['latn', 'latn', 'latn', 'latn', 'hani']);
  });

  it('gives text of Common characters alone DFLT', () => {
    expect(tags('「」、。')).toStrictEqual(['DFLT', 'DFLT', 'DFLT', 'DFLT']);
  });

  it('lets a character of an unmapped script decide its neighbours as DFLT', () => {
    expect(tags('漢กー')).toStrictEqual(['hani', 'DFLT', 'DFLT']);
  });

  it('indexes a character beyond the BMP by its first code unit', () => {
    expect(tags('「𠀋」')).toStrictEqual(['hani', 'hani', 'hani']);
    expect(resolvedScriptTags('「𠀋」')).toHaveLength(4);
  });
});
