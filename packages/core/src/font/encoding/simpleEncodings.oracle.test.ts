import type { EncodingTable } from './simpleEncodings.ts';

import { describe, expect, it } from 'vitest';

import { runText } from '../../../../../scripts/readerOracle.ts';

import { MAC_EXPERT_ENCODING, MAC_ROMAN_ENCODING, STANDARD_ENCODING, SYMBOL_ENCODING, WIN_ANSI_ENCODING, ZAPF_DINGBATS_ENCODING } from './simpleEncodings.ts';

// The glyph names of Ghostscript's encoding, code by code from 0, with `.notdef` at a code it leaves undefined.
const ghostscriptEncoding = async (name: string): Promise<ReadonlyArray<string>> => {
  const printed = await runText('gs', ['-q', '-dNODISPLAY', '-dBATCH', '-dNOPAUSE', '-dSAFER', '-c', `/${name} .findencoding { =only ( ) print } forall`]);
  return printed.trim().split(' ');
};

describe('the encodings of Annex D', () => {
  it.each<readonly [string, EncodingTable]>([
    ['StandardEncoding', STANDARD_ENCODING],
    ['MacRomanEncoding', MAC_ROMAN_ENCODING],
    ['WinAnsiEncoding', WIN_ANSI_ENCODING],
    ['MacExpertEncoding', MAC_EXPERT_ENCODING],
    ['SymbolEncoding', SYMBOL_ENCODING],
    ['DingbatsEncoding', ZAPF_DINGBATS_ENCODING],
  ])('gives every code the glyph name that %s of Ghostscript gives it', async (name, table) => {
    expect(await ghostscriptEncoding(name)).toStrictEqual(Array.from({ length: 256 }, (_, code) => table[code] ?? '.notdef'));
  });
});
