import { ResourceLimitError } from '../../error/resourceLimitError.ts';

const hex4 = (value: number): string => value.toString(16).toUpperCase().padStart(4, '0');

const utf16 = (text: string): string => {
  let written = '';
  for (let index = 0; index < text.length; index++) {
    written += hex4(text.charCodeAt(index));
  }
  return written;
};

// ISO 32000-1:2008, 9.7.5.4: "No more than 100" mappings may appear between a begin and its end operator.
const BLOCK_ENTRIES = 100;

type Entry =
  | { readonly kind: 'range'; readonly first: number; readonly last: number; readonly destination: number }
  | { readonly kind: 'char'; readonly cid: number; readonly text: string };

// The single code unit of a unit that is one BMP character, or -1; lone surrogates never reach here, since a unit is a character the font maps.
const bmp = (text: string): number => (text.length === 1 ? text.charCodeAt(0) : -1);

/**
 * A ToUnicode CMap (ISO 32000-1:2008, 9.10.3) for CIDs 1 to units.length, mapping CID c to nonempty units[c − 1] over the two-byte codespace that Identity-H uses; empty entries belong to glyphs represented by ActualText and have no mapping.
 * Entries are in CID order. Consecutive CIDs that share their high byte and map to single consecutive BMP code points are written as one bfrange, cut so that the destination's last byte stays within 255 − (srcCode2 − srcCode1) as 9.10.3 requires; every other CID is a bfchar, whose destination is the unit's UTF-16BE code units, so an astral code point is written as its surrogate pair and a variation sequence as the units of both its characters.
 */
export const toUnicodeCMap = (units: ReadonlyArray<string>): Uint8Array => {
  const entries: Array<Entry> = [];
  for (let index = 0; index < units.length;) {
    const text = units[index] ?? '';
    if (text.length === 0) {
      index++;
      continue;
    }
    // ISO 32000-1:2008, 9.10.3: dstString is at most 512 bytes.
    if (text.length > 256) {
      throw new ResourceLimitError('glyph-cluster-text', 'a ToUnicode destination exceeds 512 bytes');
    }
    const cid = index + 1;
    const destination = bmp(units[index] ?? '');
    let last = cid;
    if (destination >= 0) {
      while (
        last < units.length &&
        bmp(units[last] ?? '') === destination + (last + 1 - cid) &&
        (last + 1) >> 8 === cid >> 8 &&
        (destination & 0xff) + (last + 1 - cid) <= 0xff
      ) {
        last++;
      }
    }
    entries.push(last > cid ? { kind: 'range', first: cid, last, destination } : { kind: 'char', cid, text: units[index] ?? '' });
    index = last;
  }
  const lines = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
  ];
  for (let start = 0; start < entries.length;) {
    const kind = entries[start]?.kind;
    let end = start;
    while (end < entries.length && end - start < BLOCK_ENTRIES && entries[end]?.kind === kind) {
      end++;
    }
    const operator = kind === 'range' ? 'bfrange' : 'bfchar';
    lines.push(`${String(end - start)} begin${operator}`);
    for (const entry of entries.slice(start, end)) {
      lines.push(
        entry.kind === 'range' ? `<${hex4(entry.first)}> <${hex4(entry.last)}> <${hex4(entry.destination)}>` : `<${hex4(entry.cid)}> <${utf16(entry.text)}>`,
      );
    }
    lines.push(`end${operator}`);
    start = end;
  }
  lines.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end', '');
  return new TextEncoder().encode(lines.join('\n'));
};
