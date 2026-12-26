import type { TrueTypeOutlineInternals } from '../fontFile/openTypeInternals.ts';
import type { SfntTable } from './writeSfnt.ts';

import { subsetLocations } from './glyphClosure.ts';
import { writeSfnt } from './writeSfnt.ts';

// The largest glyf length short loca entries can address: an Offset16 holds half the offset, at most 65,535, and the glyphs are padded to 4 bytes, so the last offset is a multiple of 4 no greater than 131,070.
const MAX_SHORT_GLYF_BYTES = 131_068;

// ISO 32000-1:2008, 9.9: "These TrueType tables shall always be present if present in the original TrueType font program: head, hhea, loca, maxp, cvt , prep, glyf, hmtx, and fpgm."
// OS/2 is copied too, because OpenType's OS/2 chapter says applications "must not modify the embedding permissions" a font's fsType states.
const COPIED = ['cvt ', 'fpgm', 'prep', 'maxp', 'OS/2'] as const;

const padded = (length: number): number => length + ((4 - (length % 4)) % 4);

const copied = (tag: string, data: Uint8Array): SfntTable => ({
  tag,
  length: data.length,
  write: target => {
    target.set(data);
  },
});

/** The font's tables without `cmap`, which ISO 32000-1:2008, 9.9 says "is not needed and shall not be present" in a program a CIDFont uses. */
export const wholeProgram = (internals: TrueTypeOutlineInternals): Uint8Array =>
  writeSfnt([...internals.tables].flatMap(([tag, data]) => (tag === 'cmap' ? [] : [copied(tag, data)])));

/**
 * A TrueType program holding only the kept glyphs, which must include every component of a kept composite, under their original glyph IDs: the other glyphs keep their `loca` entries, of zero length, so glyph data, component references and instructions are copied unchanged.
 * `glyf`, `loca` and `hmtx` are rebuilt; `head` gets indexToLocFormat and checkSumAdjustment, `hhea` gets numberOfHMetrics, at most the highest kept glyph ID plus one; `cvt `, `fpgm`, `prep`, `maxp` and `OS/2` are copied, and every other table is dropped.
 * The work is linear in the kept glyphs' data plus `loca` and `hmtx`, which have an entry for every glyph.
 */
export const subsetProgram = (internals: TrueTypeOutlineInternals, glyphCount: number, kept: ReadonlyArray<number>): Uint8Array => {
  const { tables } = internals;
  const glyf = tables.get('glyf') ?? new Uint8Array();
  const head = tables.get('head') ?? new Uint8Array();
  const hhea = tables.get('hhea') ?? new Uint8Array();
  const hmtx = tables.get('hmtx') ?? new Uint8Array();
  const locations = subsetLocations(internals);
  const lengthOf = (glyph: number): number => {
    const [start, end] = locations(glyph);
    return end - start;
  };
  let glyfLength = 0;
  for (const glyph of kept) {
    glyfLength += padded(lengthOf(glyph));
  }
  const short = glyfLength <= MAX_SHORT_GLYF_BYTES;
  // OpenType hmtx: numberOfHMetrics longHorMetric records of advanceWidth and lsb, then an lsb for each later glyph, which takes the advance of the last record.
  const sourceLong = internals.longMetrics;
  const longMetrics = Math.min(sourceLong, (kept.at(-1) ?? 0) + 1);
  const hmtxView = new DataView(hmtx.buffer, hmtx.byteOffset, hmtx.byteLength);
  const sourceAdvance = (glyph: number): number => hmtxView.getUint16(4 * Math.min(glyph, sourceLong - 1));
  const sourceBearing = (glyph: number): number => hmtxView.getUint16(glyph < sourceLong ? 4 * glyph + 2 : 4 * sourceLong + 2 * (glyph - sourceLong));
  const tableList: Array<SfntTable> = [
    {
      tag: 'glyf',
      length: glyfLength,
      write: target => {
        let at = 0;
        for (const glyph of kept) {
          const data = glyf.subarray(...locations(glyph));
          target.set(data, at);
          at += padded(data.length);
        }
      },
    },
    {
      tag: 'loca',
      length: (short ? 2 : 4) * (glyphCount + 1),
      write: target => {
        const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
        const put = (index: number, value: number): void => {
          if (short) {
            view.setUint16(2 * index, value / 2);
          } else {
            view.setUint32(4 * index, value);
          }
        };
        let offset = 0;
        let next = 0;
        for (const glyph of kept) {
          for (; next <= glyph; next++) {
            put(next, offset);
          }
          offset += padded(lengthOf(glyph));
        }
        for (; next <= glyphCount; next++) {
          put(next, offset);
        }
      },
    },
    {
      tag: 'hmtx',
      length: 4 * longMetrics + 2 * (glyphCount - longMetrics),
      write: target => {
        const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
        // The last long metric's advance stays whether or not its glyph is kept, because every kept glyph past it takes that advance.
        view.setUint16(4 * (longMetrics - 1), sourceAdvance(longMetrics - 1));
        for (const glyph of kept) {
          if (glyph < longMetrics) {
            view.setUint16(4 * glyph, sourceAdvance(glyph));
            view.setUint16(4 * glyph + 2, sourceBearing(glyph));
          } else {
            view.setUint16(4 * longMetrics + 2 * (glyph - longMetrics), sourceBearing(glyph));
          }
        }
      },
    },
    {
      tag: 'head',
      length: head.length,
      write: target => {
        target.set(head);
        // OpenType head: indexToLocFormat at byte 50, 0 for Offset16 and 1 for Offset32; writeSfnt sets checkSumAdjustment.
        new DataView(target.buffer, target.byteOffset, target.byteLength).setInt16(50, short ? 0 : 1);
      },
    },
    {
      tag: 'hhea',
      length: hhea.length,
      write: target => {
        target.set(hhea);
        // OpenType hhea: numberOfHMetrics at byte 34.
        new DataView(target.buffer, target.byteOffset, target.byteLength).setUint16(34, longMetrics);
      },
    },
  ];
  for (const tag of COPIED) {
    const data = tables.get(tag);
    if (data !== undefined) {
      tableList.push(copied(tag, data));
    }
  }
  return writeSfnt(tableList);
};
