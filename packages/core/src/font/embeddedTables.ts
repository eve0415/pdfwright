import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { FontModel } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';
import type { EmbeddedTables, LoadContext } from './loadContext.ts';
import type { CmapReading } from './trueType/cmapTable.ts';
import type { GlyphBoundsReading } from './trueType/glyphBounds.ts';

import { TakenCount } from '../error/heldCount.ts';
import { decodedData } from '../filter/readStream.ts';
import { pdfName } from '../object/pdfObject.ts';

import { laterWith } from './loadContext.ts';
import { readTrueTypeCmap } from './trueType/cmapTable.ts';
import { readTrueTypeGlyphBounds } from './trueType/glyphBounds.ts';

const FONT_FILE_2 = pdfName('FontFile2').bytes;
const PROGRAM_KEYS = [pdfName('FontFile').bytes, FONT_FILE_2, pdfName('FontFile3').bytes];

// A value computed on the first call, from the source of that call, and kept.
const onceFrom = <T>(compute: (source: FontSource) => T): ((source: FontSource) => T) => {
  let kept: { readonly value: T } | undefined;
  return source => {
    kept ??= { value: compute(source) };
    return kept.value;
  };
};

// Table 122, FontFile2: "(Optional; PDF 1.1) A stream containing a TrueType font program". The program is decoded once, on the first call that reads it, through the source of the model that calls, and each table is read once. `fontFile` is the descriptor's FontFile2 entry when it is a reference: a stream is always an indirect object (7.3.8.1), so a direct entry names no program.
// The decode takes through `held`, before each is allocated, every buffer it writes as decodedData takes them, so that a program past the room left is refused before its bytes are, and the decoded program, kept for the call, stays taken at its length; unfiltered data already in one array is taken at its length unless it is a view of a file held in memory. A refusal, or a program that cannot be decoded, keeps nothing, so the next read decodes it again.
const readEmbeddedTables = (fontFile: PdfReference | undefined, held: HeldCount | undefined): EmbeddedTables => {
  const program = onceFrom((source): Uint8Array | string | undefined => {
    const stream = source.objects.deref(fontFile);
    if (stream?.kind !== 'stream') {
      return undefined;
    }
    if (held === undefined) {
      return decodedData(source, stream);
    }
    const taken = new TakenCount(held);
    let data: Uint8Array | string;
    try {
      data = decodedData(source, stream, taken);
    } catch (error) {
      taken.release(taken.bytes);
      throw error;
    }
    if (typeof data === 'string') {
      taken.release(taken.bytes);
      return data;
    }
    const bytes = source.objects.store.source;
    if (taken.bytes === 0 && !(bytes.pages === undefined && bytes.holds(data))) {
      taken.reserve(data.byteLength);
    }
    return data;
  });
  return {
    embeddedCmap: onceFrom((source): CmapReading | undefined => {
      const data = program(source);
      if (data === undefined) {
        return undefined;
      }
      return typeof data === 'string' ? { kind: 'unreadable', reason: data } : readTrueTypeCmap(data);
    }),
    embeddedGlyphBounds: onceFrom((source): GlyphBoundsReading | undefined => {
      const data = program(source);
      if (data === undefined) {
        return undefined;
      }
      return typeof data === 'string' ? { kind: 'unreadable', reason: data } : readTrueTypeGlyphBounds(data);
    }),
  };
};

const NO_TABLES: Pick<FontModel, 'embeddedCmap' | 'embeddedGlyphBounds'> = { embeddedCmap: () => undefined, embeddedGlyphBounds: () => undefined };

/**
 * The tables of the program `descriptor` embeds, taken from the cache's store, where they are put on the first read of either, so that a model of the same identity read again after its cache dropped it decodes nothing again. A program is charged its decode, once for each identity serial of a key, and the store counts its programs only through the load's `programsHeld`.
 * The functions keep the descriptor's FontFile2 reference and what finding the tables in the store and recording the reads need, not the descriptor or the load's context, so that what reads a model's tables after its cache dropped it, such as extractText's list of shown fonts, keeps no dictionary of the font.
 */
export const embeddedTablesOf = (context: LoadContext, descriptor?: PdfDictionaryEntries): Pick<FontModel, 'embeddedCmap' | 'embeddedGlyphBounds'> => {
  if (descriptor === undefined) {
    return NO_TABLES;
  }
  const entry = descriptor.get(FONT_FILE_2);
  const fontFile = entry?.kind === 'reference' ? entry : undefined;
  const { source, tables: store, tablesKey, identity, recording, programsHeld } = context;
  const tables = onceFrom((): EmbeddedTables => {
    const stored = store.get(tablesKey);
    if (stored === undefined) {
      const read = readEmbeddedTables(fontFile, programsHeld);
      store.set(tablesKey, { tables: read, identity });
      return read;
    }
    // A model of another identity with the same serial, which only serial 0 can have once the cache forgot a record, decoded the program from objects this model's reads did not record, so this model's set holds every number from now on. That other model holds every number from its load already; this reaches a model the cache dropped while the content still draws with it, whose set `extractText` may keep for the key it showed first. A model of the same identity shares the set that recorded the decode.
    if (stored.identity !== identity) {
      recording?.reads.everything();
    }
    return stored.tables;
  });
  return {
    embeddedCmap: () => laterWith(recording, () => tables(source).embeddedCmap(source)),
    embeddedGlyphBounds: () => laterWith(recording, () => tables(source).embeddedGlyphBounds(source)),
  };
};

/** ISO 32000-1:2008, 9.8.1, Table 122: FontFile, FontFile2 and FontFile3 name the stream of the font's program. The number of each that is a reference goes into the model's ReadSet at load, neither dereferenced nor decoded, so that an edit of the program is seen whether or not the model read it before the edit. */
export const noteProgram = (context: LoadContext, descriptor: PdfDictionaryEntries | undefined): void => {
  for (const key of PROGRAM_KEYS) {
    const entry = descriptor?.get(key);
    if (entry?.kind === 'reference') {
      context.recording?.reads.add(entry.objectNumber);
    }
  }
};
