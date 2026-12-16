import type { ElasticCount } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { BlankRun, ByteSource } from './byteSource.ts';

const ENDSTREAM = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];
const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];

/** The index reads the source in blocks of this many bytes, for keywords and for white space. */
export const BLOCK_BYTES = 1024;
const BLOCK = BLOCK_BYTES;

// The document keeps at most 16 MiB of index entries, counting typed-array data and estimated heap overhead.
const MAX_KEPT_BYTES = 16 * 1024 * 1024;
const COMMENT_ENTRY_BYTES = 128;
// Includes the typed array, its buffer object and the map entry; the array's data is counted separately.
const ARRAY_ENTRY_BYTES = 320;
const LINK_PAGE_BLOCKS = 1024;
const LINK_PAGE_BYTES = ARRAY_ENTRY_BYTES + LINK_PAGE_BLOCKS * Int32Array.BYTES_PER_ELEMENT;

// White space read directly, without the blocks, before a read of white space turns to them; ordinary files rarely have more before endstream.
const PLAIN = 64;

// What a search has found after a keyword, kept in the keyword's entry.
const UNREAD = 0;
const NO_ENDOBJ = 1;
const ENDOBJ_FOLLOWS = 2;
const EMPTY_KEYWORDS = new Uint16Array();

interface KeywordBlock {
  readonly start: number;
  readonly entries: Uint16Array;
}

// A keyword as the entry at `index` of the entries of its block.
interface Keyword extends KeywordBlock {
  readonly index: number;
}

const offsetOf = ({ start, entries, index }: Keyword): number => start + Math.floor((entries[index] ?? 0) / 3);

interface BlockScan {
  block?: number | undefined;
}

interface Search extends BlockScan {
  readonly from: number;
  first?: Keyword | undefined;
  second?: Keyword | undefined;
}

interface BlankScan extends BlockScan {
  readonly from: number;
}

/** Where a read of white space ends, and how many bytes it charges. */
export interface BlankReach {
  readonly end: number;
  readonly read: number;
}

interface BlockLinks {
  get(block: number): number;
  set(block: number, next: number): void;
}

// A missing entry is unread, and a positive entry is the distance to the next block to look at.
class BlockPages implements BlockLinks {
  private readonly pages = new Map<number, Int32Array>();
  private readonly reserve: (bytes: number) => boolean;

  constructor(reserve: (bytes: number) => boolean) {
    this.reserve = reserve;
  }

  /** Drops every page of links. */
  clear(): void {
    this.pages.clear();
  }

  get(block: number): number {
    const link = this.pages.get(Math.floor(block / LINK_PAGE_BLOCKS))?.[block % LINK_PAGE_BLOCKS] ?? 0;
    return link > 0 ? block + link : link;
  }

  set(block: number, next: number): void {
    const pageNumber = Math.floor(block / LINK_PAGE_BLOCKS);
    let page = this.pages.get(pageNumber);
    if (page === undefined) {
      if (!this.reserve(LINK_PAGE_BYTES)) {
        return;
      }
      page = new Int32Array(LINK_PAGE_BLOCKS);
      this.pages.set(pageNumber, page);
    }
    // A shortcut longer than a signed 32-bit distance can still skip that many known blocks.
    page[block % LINK_PAGE_BLOCKS] = next > 0 ? Math.min(next - block, 2_147_483_647) : next;
  }
}

// Follows the next-block links to the first block that is not a link, shortening the links it passed to point there.
export const follow = (blocks: BlockLinks, start: number): number => {
  let block = start;
  for (let next = blocks.get(block); next > 0; next = blocks.get(block)) {
    block = next;
  }
  for (let passed = start; passed !== block;) {
    const next = blocks.get(passed);
    blocks.set(passed, block);
    passed = next;
  }
  return block;
};

/**
 * The endstream keywords and the runs of white space of one source, for every stream of a document whose Length does not hold.
 * A search reads the source forward in blocks from the stream's data to the keyword that decides it, including white space after the first keyword unless it is the last one, and after the second only when endobj does not follow the first.
 * The first search also reads backward from the end of the source, a block at a time, to the block that holds the last keyword, once, so that a stream that starts after it fails without a forward read; each block it reads is charged and kept as a forward read charges and keeps it, so a forward read does not charge it again, and a read refused by its charge goes on from the block it was refused at.
 * A keyword block is charged before it is read, and each read of white space or comments is limited by the meter, apart from up to 64 bytes read directly and direct reads at the ends of a block-based white space run.
 * Within the 16 MiB bound on accounted entries, later reads reuse blocks and comment runs, including progress from a refused comment read.
 * Outside that bound, one unkept keyword block can be reused between searches and one refused search and one direct white-space scan can be resumed.
 * Other reads that cannot be kept are charged again when another search needs them.
 * Reconstruction uses a temporary index, charged as this one is, that keeps its entries until it finishes.
 */
export class EndstreamIndex {
  readonly source: ByteSource;
  private readonly maxKeptBytes: number;
  private kept = 0;
  // The count of the call running that the entries kept take through, and what it has taken.
  private holding: { readonly count: ElasticCount; taken: number } | undefined = undefined;
  // The searches and scans running, during which nothing the index keeps is dropped.
  private running = 0;
  private readonly reserve = (bytes: number): boolean => {
    if (this.kept + bytes > this.maxKeptBytes) {
      return false;
    }
    const { holding } = this;
    if (holding !== undefined) {
      if (bytes > holding.count.room) {
        return false;
      }
      holding.count.reserve(bytes);
      holding.taken += bytes;
    }
    this.kept += bytes;
    return true;
  };

  // The offset of the last keyword in the source, -1 when there is none, once read.
  private last: number | undefined;
  // The block the backward read for the last keyword reads next.
  private backward: number | undefined;
  private readonly emptyKeywordBlocks = new BlockPages(this.reserve);
  // Three times the offset within the block plus the state of the search for endobj, in increasing offset order.
  private readonly keywords = new Map<number, Uint16Array>();
  private lastUnkept: KeywordBlock | undefined;
  private pendingSearch: Search | undefined;
  private pendingBlank: BlankScan | undefined;
  // A block that contains a non-white byte has a link of -1.
  private readonly blankBlocks = new BlockPages(this.reserve);
  // Each offset holds a completed end or the progress of a refused read.
  private readonly comments = new Map<number, number | BlankRun>();

  constructor(source: ByteSource, maxKeptBytes: number = MAX_KEPT_BYTES) {
    this.source = source;
    this.maxKeptBytes = maxKeptBytes;
  }
  /**
   * Takes the bytes the index keeps through `count`, the call's count of what it holds, until the function returned is called, which gives them back and returns to the count attached before.
   * While it is attached, the index keeps no entry that does not fit in the count's room, as it keeps none past its own bound; when it is attached, or the count attached before is restored, and what it keeps does not fit, and when `dropHeld` asks, it drops everything it keeps, so that a search that needs an entry again reads and charges it again.
   */
  holdIn(count: ElasticCount): () => void {
    const previous = this.holding;
    this.holding = { count, taken: 0 };
    this.settleHeld();
    return () => {
      const own = this.holding;
      this.holding = previous;
      if (own !== undefined && own.taken > 0) {
        own.count.release(own.taken);
      }
      this.settleHeld();
    };
  }

  /** Drops everything the index keeps and gives it back to the count attached, unless a search or scan is running. */
  dropHeld(): void {
    if (this.holding === undefined || this.running > 0) {
      return;
    }
    this.dropAll();
    this.settleHeld();
  }

  // Brings what the count has taken to the bytes kept, dropping everything kept first when it does not fit in the count's room.
  private settleHeld(): void {
    const holding = this.holding;
    if (holding === undefined) {
      return;
    }
    if (this.kept - holding.taken > holding.count.room && this.running === 0) {
      this.dropAll();
    }
    if (this.kept > holding.taken) {
      holding.count.reserve(this.kept - holding.taken);
    } else if (this.kept < holding.taken) {
      holding.count.release(holding.taken - this.kept);
    }
    holding.taken = this.kept;
  }

  // Returns the index to the state of one that has read nothing.
  private dropAll(): void {
    this.kept = 0;
    this.last = undefined;
    this.backward = undefined;
    this.emptyKeywordBlocks.clear();
    this.keywords.clear();
    this.lastUnkept = undefined;
    this.pendingSearch = undefined;
    this.pendingBlank = undefined;
    this.blankBlocks.clear();
    this.comments.clear();
  }

  // Runs one search or scan, during which nothing kept is dropped.
  private run<T>(work: () => T): T {
    this.running++;
    try {
      return work();
    } finally {
      this.running--;
    }
  }

  /** The bytes counted against the retention bound. */
  get keptBytes(): number {
    return this.kept;
  }

  private get blocks(): number {
    return Math.ceil(this.source.length / BLOCK);
  }

  /**
   * Finds the endstream keyword that ends stream data starting at the absolute offset `dataStart`, for a stream whose Length does not hold; undefined when no endstream follows.
   * Data can contain the bytes "endstream", so of the first two occurrences from `dataStart` on, the one followed by endobj after white space is preferred, else the first, as readers recover such a stream.
   */
  search(dataStart: number, meter: WorkMeter): number | undefined {
    return this.run(() => this.searchAt(dataStart, meter));
  }

  private searchAt(dataStart: number, meter: WorkMeter): number | undefined {
    const search = this.pendingSearch?.from === dataStart ? this.pendingSearch : { from: dataStart };
    this.pendingSearch = search;
    const found = this.searchFrom(search, meter);
    this.pendingSearch = undefined;
    return found;
  }

  private searchFrom(search: Search, meter: WorkMeter): number | undefined {
    const last = this.lastKeyword(meter);
    // A stream that starts after the last keyword fails without a forward read.
    if (search.from > last) {
      return undefined;
    }
    const first = (search.first ??= this.keywordFrom(search.from, meter, search));
    if (first === undefined) {
      return undefined;
    }
    const offset = offsetOf(first);
    // What follows a keyword is read only when the search needs it: not after the last keyword, which no second follows, and after the second only when endobj does not follow the first.
    if (offset >= last || this.endobjAfter(first, meter, search)) {
      return offset;
    }
    const second = (search.second ??= this.keywordFrom(offset + 1, meter, search));
    return second !== undefined && this.endobjAfter(second, meter, search) ? offsetOf(second) : offset;
  }

  /** The first byte from `offset` on that is not white space, or the length of the source (ISO 32000-1:2008, 7.2.3), with the bytes this scan charges to `meter`. */
  blankEnd(offset: number, meter: WorkMeter): BlankReach {
    return this.run(() => this.blankEndAt(offset, meter));
  }

  private blankEndAt(offset: number, meter: WorkMeter): BlankReach {
    const scan = this.pendingBlank?.from === offset ? this.pendingBlank : { from: offset };
    this.pendingBlank = scan;
    const reach = this.blankFrom(offset, meter, scan);
    this.pendingBlank = undefined;
    return reach;
  }

  private blankFrom(offset: number, meter: WorkMeter, scan: BlockScan): BlankReach {
    const { source } = this;
    const plain = offset + PLAIN;
    if (scan.block === undefined) {
      const end = source.blankEnd(offset, false, plain);
      if (end < plain || end >= source.length) {
        return { end, read: 0 };
      }
    }
    const blocks = this.blankBlocks;
    const first = Math.floor(plain / BLOCK);
    let read = 0;
    let end = source.length;
    for (let block = scan.block ?? first; block < this.blocks; block = follow(blocks, block + 1)) {
      scan.block = block;
      const next = this.readBlank(block, meter);
      read += next.read;
      if (!next.allBlank) {
        const limit = (block + 1) * BLOCK;
        const found = source.blankEnd(block === first ? plain : block * BLOCK, false, limit);
        if (block !== first || found < Math.min(limit, source.length)) {
          end = found;
          break;
        }
      }
    }
    scan.block = undefined;
    return { end, read };
  }

  /** The first byte from `offset` on that is neither white space nor part of a comment (ISO 32000-1:2008, 7.2.3), with the bytes this scan charges to `meter`. */
  commentEnd(offset: number, meter: WorkMeter): BlankReach {
    return this.run(() => this.commentEndAt(offset, meter));
  }

  private commentEndAt(offset: number, meter: WorkMeter): BlankReach {
    const known = this.comments.get(offset);
    if (typeof known === 'number') {
      return { end: known, read: 0 };
    }
    const { length } = this.source;
    const from = known ?? { end: offset, comment: false };
    // The byte that ends the read is looked at without a charge, so the room holds one byte more than the meter has left.
    const room = Math.min(length, from.end + meter.remaining + 1);
    const run = this.source.blankRun(from.end, true, room, from.comment);
    const keep = known !== undefined || this.reserve(COMMENT_ENTRY_BYTES);
    if (keep && run.end === room) {
      // A run that fills the available room can be refused by the charge, in which case a later read can resume from here.
      this.comments.set(offset, run);
    }
    meter.charge(run.end - from.end);
    if (keep) {
      this.comments.set(offset, run.end);
    }
    return { end: run.end, read: run.end - from.end };
  }

  // CWE-400: the backward read is charged block by block, so that a long end of the source after the last keyword is refused at the budget rather than read whole.
  private lastKeyword(meter: WorkMeter): number {
    if (this.last !== undefined) {
      return this.last;
    }
    for (let block = this.backward ?? this.blocks - 1; block >= 0; block--) {
      this.backward = block;
      const entries = this.keywordsOf(block, meter);
      const entry = entries.at(-1);
      if (entry !== undefined) {
        this.last = block * BLOCK + Math.floor(entry / 3);
        return this.last;
      }
    }
    this.last = -1;
    return this.last;
  }

  // The keywords that start in a block, read and charged unless they were kept.
  private keywordsOf(block: number, meter: WorkMeter): Uint16Array {
    const start = block * BLOCK;
    if (this.lastUnkept?.start === start) {
      return this.lastUnkept.entries;
    }
    if (this.emptyKeywordBlocks.get(block) > 0) {
      return EMPTY_KEYWORDS;
    }
    return this.keywords.get(block) ?? this.readKeywords(block, start, meter);
  }

  // Whether endobj follows a keyword after white space, memoized in the keyword's entry.
  private endobjAfter(keyword: Keyword, meter: WorkMeter, scan: BlockScan): boolean {
    const { entries, index } = keyword;
    const entry = entries[index] ?? 0;
    if (entry % 3 !== UNREAD) {
      return entry % 3 === ENDOBJ_FOLLOWS;
    }
    const after = this.blankFrom(offsetOf(keyword) + ENDSTREAM.length, meter, scan);
    const endobj = ENDOBJ.every((byte, offset) => this.source.byteAt(after.end + offset) === byte);
    entries[index] = entry + (endobj ? ENDOBJ_FOLLOWS : NO_ENDOBJ);
    return endobj;
  }

  // The first keyword at or after `from`, reading the blocks from the one that holds `from` as far as it needs.
  private keywordFrom(from: number, meter: WorkMeter, scan: BlockScan): Keyword | undefined {
    const blocks = this.emptyKeywordBlocks;
    for (let block = follow(blocks, scan.block ?? Math.floor(from / BLOCK)); block < this.blocks; block = follow(blocks, block + 1)) {
      scan.block = block;
      const start = block * BLOCK;
      const entries = this.keywordsOf(block, meter);
      const index = entries.findIndex(entry => entry >= 3 * (from - start));
      if (index !== -1) {
        scan.block = undefined;
        return { start, entries, index };
      }
    }
    scan.block = undefined;
    return undefined;
  }

  // Reads one block for the keywords that start in it, charged before it is read.
  private readKeywords(block: number, start: number, meter: WorkMeter): Uint16Array {
    const end = Math.min(start + BLOCK, this.source.length);
    meter.charge(end - start);
    const entries: Array<number> = [];
    for (let position = this.source.indexOf(ENDSTREAM, start, end); position !== -1; position = this.source.indexOf(ENDSTREAM, position + 1, end)) {
      entries.push(3 * (position - start));
    }
    if (entries.length === 0) {
      this.emptyKeywordBlocks.set(block, block + 1);
      return EMPTY_KEYWORDS;
    }
    const offsets = Uint16Array.from(entries);
    if (this.reserve(ARRAY_ENTRY_BYTES + offsets.byteLength)) {
      this.keywords.set(block, offsets);
    } else {
      this.lastUnkept = { start, entries: offsets };
    }
    return offsets;
  }

  // Reads one block for white space unless it was read, charging the bytes read: up to its first byte that is not white space, or all of it. It reads no further than `meter` can charge, so that a read it refuses scans at most the bytes the budget had left.
  private readBlank(block: number, meter: WorkMeter) {
    const known = this.blankBlocks.get(block);
    if (known !== 0) {
      return { read: 0, allBlank: known > 0 };
    }
    const start = block * BLOCK;
    const end = Math.min(start + BLOCK, this.source.length);
    const room = Math.min(end, start + meter.remaining);
    const blank = this.source.blankEnd(start, false, room);
    // When white space fills the room and the block goes on, the read counts the byte after the room too, one more than the meter has left, which refuses it.
    const allBlank = blank === end;
    const read = allBlank ? end - start : blank + 1 - start;
    meter.charge(read);
    this.blankBlocks.set(block, allBlank ? block + 1 : -1);
    return { read, allBlank };
  }
}
