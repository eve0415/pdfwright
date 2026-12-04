import type { WorkMeter } from '../error/workBudget.ts';
import type { BlankRun, ByteSource } from './byteSource.ts';

import { processedBytesBudget } from '../error/workBudget.ts';

const ENDSTREAM = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];
const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];

/** The index reads the source in blocks of this many bytes, each at most once for keywords and once for white space. */
export const BLOCK_BYTES = 1024;
const BLOCK = BLOCK_BYTES;

// White space read directly, without the blocks, before a read of white space turns to them; ordinary files rarely have more before endstream.
const PLAIN = 64;

// What a search has found after a keyword, kept in the keyword's entry.
const UNREAD = 0;
const NO_ENDOBJ = 1;
const ENDOBJ_FOLLOWS = 2;

// A keyword as the entry at `index` of the entries of its block.
interface Keyword {
  readonly entries: Array<number>;
  readonly index: number;
}

const offsetOf = ({ entries, index }: Keyword): number => Math.floor((entries[index] ?? 0) / 3);

/** Where a read of white space ends, and how many bytes of the source it read that no earlier read of the index had. */
export interface BlankReach {
  readonly end: number;
  readonly read: number;
}

/** Whether the index charges the meter of a search for what it reads, or reads without a charge, as a reconstruction does. */
export type IndexReads = 'charged' | 'uncharged';

// Follows the next-block links of `blocks` from `start` to the first block that is not a link (a positive entry), shortening the links it passed to point there.
export const follow = (blocks: Int32Array, start: number): number => {
  let block = start;
  while (block < blocks.length && (blocks[block] ?? 0) > 0) {
    block = blocks[block] ?? blocks.length;
  }
  for (let passed = start; passed < blocks.length && (blocks[passed] ?? 0) > 0 && passed !== block;) {
    const next = blocks[passed] ?? blocks.length;
    blocks[passed] = block;
    passed = next;
  }
  return block;
};

/**
 * The endstream keywords and the runs of white space of one source, for every stream of a document whose Length does not hold.
 * A search for the keyword that ends a stream reads the source forward in blocks, from the block that holds the stream's data to the block that holds the keyword that decides it, and the white space after the first keyword it finds, and after the second only when endobj does not follow the first and the first is not the last keyword of the source; what it finds after a keyword is kept in the keyword's entry. A read of white space reads the run to its end in blocks, and reads again directly only the part of a block at each end of the run. Each block is read at most once for keywords and once for white space whatever the order of the searches, so that the work over all streams is linear in the length of the source and a search costs about the bytes from its data to its keyword.
 * The first search also reads backward from the end of the source to the last keyword, once and without a charge, so that a stream that starts after it fails without a forward read and no forward read passes it.
 * A charged index charges each read to the meter of the search that makes it, the blocks and the white space it reads that no earlier read had; the part of a block re-read at the ends of a run is not charged. A block is charged before it is read for keywords, and white space, and the white space and comments after a keyword that ends a stream, are read no further than the budget can charge, so that a refused read has read at most the bytes the budget had left besides the 64 bytes read directly and the part of a block re-read at each end of a run; a block whose reading is refused is not kept and is read and charged again by the next search that needs it, while the blocks read before it stay read; so a search retried under the same budget reads on as long as that budget leaves at least a block, 1,024 bytes, for it. A refused read of the white space and comments after a keyword that ends a stream keeps how far it got, and the next read from the same offset goes on from there. A stream whose Length holds is charged what a parse charges without the index, or the blocks of white space the index read for it when they are more.
 * It keeps 1 byte for every 128 bytes of the source once a search or a long run of white space needs it, about 11 bytes for each keyword in a block read, about 200 for each such block that holds a keyword, and 30 to 55 bytes for each offset whose white space and comments it has read after a keyword that ends a stream, one for each such keyword or three when endobj does not follow it, for the life of the document, and about 80 bytes instead for such an offset while a read from it that was refused has not ended, of which each refused call leaves at most one; that is about 1.2 bytes for each byte of a source of nothing but keywords, and about 3.4 for a source of nothing but minimal streams with neither a Length nor endobj.
 */
export class EndstreamIndex {
  readonly source: ByteSource;
  private readonly reads: IndexReads;
  // The offset of the last keyword in the source, -1 when there is none, once read.
  private last: number | undefined;
  // For each block, once read for keywords: 0 when not read, -1 when it holds keywords, which `keywords` lists, and otherwise a later block to look at next.
  private keywordBlocks: Int32Array | undefined;
  // The keywords of each block that holds some, in order, each as three times its offset plus what a search found after it: 0 before a search looks, 1 when endobj does not follow it after white space, 2 when endobj does.
  private readonly keywords = new Map<number, Array<number>>();
  // For each block, once read for white space: 0 when not read, -1 when a byte of it is not white space, and otherwise a later block to look at next.
  private blankBlocks: Int32Array | undefined;
  // Where white space and comments end from each offset read so far.
  private readonly commentEnds = new Map<number, number>();
  // How far a refused read of white space and comments from an offset got, and whether it stopped inside a comment, until a read from that offset ends.
  private readonly commentsReached = new Map<number, BlankRun>();

  constructor(source: ByteSource, reads: IndexReads = 'charged') {
    this.source = source;
    this.reads = reads;
  }

  private get blocks(): number {
    return Math.ceil(this.source.length / BLOCK);
  }

  private meterOf(meter: WorkMeter): WorkMeter {
    return this.reads === 'charged' ? meter : processedBytesBudget(Number.POSITIVE_INFINITY);
  }

  private reach(end: number, read: number): BlankReach {
    return { end, read: this.reads === 'charged' ? read : 0 };
  }

  /**
   * Finds the endstream keyword that ends stream data starting at the absolute offset `dataStart`, for a stream whose Length does not hold; undefined when no endstream follows.
   * Data can contain the bytes "endstream", so of the first two occurrences from `dataStart` on, the one followed by endobj after white space is preferred, else the first, as readers recover such a stream.
   */
  search(dataStart: number, meter: WorkMeter): number | undefined {
    const charged = this.meterOf(meter);
    const last = this.lastKeyword();
    // A stream that starts after the last keyword fails without a forward read.
    if (dataStart > last) {
      return undefined;
    }
    const first = this.keywordFrom(dataStart, charged);
    if (first === undefined) {
      return undefined;
    }
    const offset = offsetOf(first);
    // What follows a keyword is read only when the search needs it: not after the last keyword, which no second follows, and after the second only when endobj does not follow the first.
    if (offset >= last || this.endobjAfter(first, charged)) {
      return offset;
    }
    const second = this.keywordFrom(offset + 1, charged);
    return second !== undefined && this.endobjAfter(second, charged) ? offsetOf(second) : offset;
  }

  /** The first byte from `offset` on that is not white space, or the length of the source (ISO 32000-1:2008, 7.2.3), with the bytes this read was the first to read, which it charges to `meter`; a run of white space is read once however many reads start in it. */
  blankEnd(offset: number, meter: WorkMeter): BlankReach {
    return this.blankFrom(offset, this.meterOf(meter));
  }

  private blankFrom(offset: number, meter: WorkMeter): BlankReach {
    const { source } = this;
    const plain = source.blankEnd(offset, false, offset + PLAIN);
    if (plain < offset + PLAIN || plain >= source.length) {
      return this.reach(plain, 0);
    }
    const blocks = (this.blankBlocks ??= new Int32Array(this.blocks));
    let read = 0;
    let block = Math.floor(plain / BLOCK);
    read += this.readBlank(blocks, block, meter);
    if (blocks[block] === -1) {
      const end = source.blankEnd(plain, false, (block + 1) * BLOCK);
      if (end < Math.min((block + 1) * BLOCK, source.length)) {
        return this.reach(end, read);
      }
    }
    block++;
    for (;;) {
      block = follow(blocks, block);
      if (block >= blocks.length) {
        return this.reach(source.length, read);
      }
      if (blocks[block] === 0) {
        read += this.readBlank(blocks, block, meter);
        continue;
      }
      return this.reach(source.blankEnd(block * BLOCK, false, (block + 1) * BLOCK), read);
    }
  }

  /** The first byte from `offset` on that is neither white space nor part of a comment (ISO 32000-1:2008, 7.2.3), with the bytes this read was the first to read, which it charges to `meter`; each byte is read once, no further than `meter` can charge, and a read it refuses keeps how far it got, so that the next read from `offset` goes on from there. */
  commentEnd(offset: number, meter: WorkMeter): BlankReach {
    const known = this.commentEnds.get(offset);
    if (known !== undefined) {
      return { end: known, read: 0 };
    }
    const charged = this.meterOf(meter);
    const { length } = this.source;
    const from = this.commentsReached.get(offset) ?? { end: offset, comment: false };
    // The byte that ends the read is looked at without a charge, so the room holds one byte more than the meter has left.
    const room = Math.min(length, from.end + charged.remaining + 1);
    const run = this.source.blankRun(from.end, true, room, from.comment);
    if (run.end === room) {
      // White space or a comment fills the room, so the charge below can be one byte more than the meter has left, which refuses the read after this keeps it; the room can end at the end of the source, and the next read then ends there. A read that the charge does not refuse drops what this keeps.
      this.commentsReached.set(offset, run);
    }
    charged.charge(run.end - from.end);
    this.commentsReached.delete(offset);
    this.commentEnds.set(offset, run.end);
    return this.reach(run.end, run.end - from.end);
  }

  private lastKeyword(): number {
    this.last ??= this.source.lastIndexOf(ENDSTREAM);
    return this.last;
  }

  // Whether endobj follows a keyword after white space, read once for the document.
  private endobjAfter({ entries, index }: Keyword, meter: WorkMeter): boolean {
    const entry = entries[index] ?? 0;
    if (entry % 3 !== UNREAD) {
      return entry % 3 === ENDOBJ_FOLLOWS;
    }
    const after = this.blankFrom(offsetOf({ entries, index }) + ENDSTREAM.length, meter);
    const endobj = ENDOBJ.every((byte, offset) => this.source.byteAt(after.end + offset) === byte);
    entries[index] = entry + (endobj ? ENDOBJ_FOLLOWS : NO_ENDOBJ);
    return endobj;
  }

  // The first keyword at or after `from`, reading the blocks from the one that holds `from` as far as it needs.
  private keywordFrom(from: number, meter: WorkMeter): Keyword | undefined {
    const blocks = (this.keywordBlocks ??= new Int32Array(this.blocks));
    for (let block = Math.floor(from / BLOCK); ;) {
      block = follow(blocks, block);
      if (block >= blocks.length) {
        return undefined;
      }
      if (blocks[block] === 0) {
        this.readKeywords(blocks, block, meter);
        continue;
      }
      const entries = this.keywords.get(block) ?? [];
      const index = entries.findIndex(entry => entry >= 3 * from);
      if (index !== -1) {
        return { entries, index };
      }
      block++;
    }
  }

  // Reads one block for the keywords that start in it, charged before it is read.
  private readKeywords(blocks: Int32Array, block: number, meter: WorkMeter): void {
    const start = block * BLOCK;
    const end = Math.min(start + BLOCK, this.source.length);
    meter.charge(end - start);
    const entries: Array<number> = [];
    for (let position = this.source.indexOf(ENDSTREAM, start, end); position !== -1; position = this.source.indexOf(ENDSTREAM, position + 1, end)) {
      entries.push(3 * position + UNREAD);
    }
    if (entries.length > 0) {
      this.keywords.set(block, entries);
      blocks[block] = -1;
    } else {
      blocks[block] = block + 1;
    }
  }

  // Reads one block for white space unless it was read, charging the bytes read: up to its first byte that is not white space, or all of it. It reads no further than `meter` can charge, so that a read it refuses scans at most the bytes the budget had left.
  private readBlank(blocks: Int32Array, block: number, meter: WorkMeter): number {
    if (blocks[block] !== 0) {
      return 0;
    }
    const start = block * BLOCK;
    const end = Math.min(start + BLOCK, this.source.length);
    const room = Math.min(end, start + meter.remaining);
    const blank = this.source.blankEnd(start, false, room);
    // When white space fills the room and the block goes on, the read counts the byte after the room too, one more than the meter has left, which refuses it.
    const read = blank < end ? blank + 1 - start : end - start;
    meter.charge(read);
    blocks[block] = blank < end ? -1 : block + 1;
    return read;
  }
}
