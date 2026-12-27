import { nameIs } from './nameBytes.ts';

// ISO 32000-1:2008, 7.4.1, Table 6: the standard filters, each written as its name; and 8.9.7, Table 94: the abbreviations for inline images, which readers accept in stream dictionaries too. Each spelling with the filter it names.
const FILTER_SPELLINGS: ReadonlyArray<readonly [string, string]> = [
  ...['ASCIIHexDecode', 'ASCII85Decode', 'LZWDecode', 'FlateDecode', 'RunLengthDecode', 'CCITTFaxDecode', 'JBIG2Decode', 'DCTDecode', 'JPXDecode', 'Crypt'].map(
    name => [name, name] as const,
  ),
  ['AHx', 'ASCIIHexDecode'],
  ['A85', 'ASCII85Decode'],
  ['LZW', 'LZWDecode'],
  ['Fl', 'FlateDecode'],
  ['RL', 'RunLengthDecode'],
  ['CCF', 'CCITTFaxDecode'],
  ['DCT', 'DCTDecode'],
];

/** The bytes of the longest spelling of a filter Table 6 or Table 94 gives, RunLengthDecode: a filter name longer than this names no filter this library knows. */
export const LONGEST_FILTER_NAME = 15;

/** The filter Table 6 names for a filter name written as `bytes`, abbreviations of Table 94 expanded, or undefined for any other name: compared by length and then byte by byte, without decoding the name, so that a name of any length is judged in at most LONGEST_FILTER_NAME steps a spelling. */
export const knownFilterName = (bytes: Uint8Array): string | undefined => {
  if (bytes.length > LONGEST_FILTER_NAME) {
    return undefined;
  }
  return FILTER_SPELLINGS.find(([spelling]) => nameIs(bytes, spelling))?.[1];
};
