import type { HeldCount } from '../../error/heldCount.ts';

import { HeldMirror } from '../../error/heldCount.ts';

/**
 * The bytes a FontPrograms store counts by default: 25,165,824 (24 MiB).
 * Embedded programs are nearly always subsets, which count far less. Among whole programs it holds one program at the default `maxDecodedBytes` of 16 MiB with the charset of 65,535 glyphs, or the single face of Noto Sans CJK Regular or Bold as a CIDFontType0C program (counted 18.4 and 18.9 MiB), or IPAGothic as a TrueType program (counted 7.3 MiB) three times over as separate streams; two of the Noto faces, or one with IPAGothic, do not fit together. Each TrueType program can count up to 3,670,016 bytes more for the component glyphs it keeps for reuse, as its composite glyphs are read.
 */
export const DEFAULT_FONT_PROGRAM_BYTES = 25_165_824;

// One value the store keeps, with the bytes it is counted for and whether it may be dropped to make room.
interface Held<Value> {
  readonly value: Value;
  bytes: number;
  readonly pinned: boolean;
}

/**
 * The font programs one caller keeps, each counted at the bytes its caller states, at most `maxBytes` (DEFAULT_FONT_PROGRAM_BYTES by default) in all.
 * A value is kept under a key, a string or the Uint8Array it was read from, compared by identity. A pinned value stays until the store is dropped or a value is added in its place under its key; any other is dropped, least recently used first, when a value added or grown needs its room. A value that does not fit beside the pinned ones, even with every other value dropped, is not kept, and nothing is dropped for it.
 * A key that is a Uint8Array keeps the whole buffer it lies in alive, which `bufferBytes` gives a caller to count.
 * With `held`, it takes through it what a value counts, and the bytes `reserve` makes room for until the next change, once it has dropped the values that make room for them and given back what they counted, and before the value is kept or grown, and gives back everything at `releaseHeld`.
 */
export class FontPrograms<Value> {
  readonly maxBytes: number;
  private readonly entries = new Map<string | Uint8Array, Held<Value>>();
  private held = 0;
  private pinnedBytes = 0;
  // The buffers that values pinned under a Uint8Array key lie in.
  private pinnedBuffers = new WeakSet<ArrayBufferLike>();
  private heldBytes: HeldMirror;
  // The bytes the count the store takes through can still take, which the store keeps its values within by dropping unpinned ones (`holdIn`).
  private room: (() => number) | undefined = undefined;

  constructor(maxBytes: number = DEFAULT_FONT_PROGRAM_BYTES, held?: HeldCount) {
    this.maxBytes = maxBytes;
    this.heldBytes = new HeldMirror(held);
  }

  /** Gives back what the store took through `held`, when its caller drops it. */
  releaseHeld(): void {
    this.heldBytes.to(0);
  }

  /**
   * Takes what the kept values count through `held` in place of the count the store took through before, which must have been given back (`releaseHeld`), and from then on as `held` would at construction; undefined takes through nothing.
   * With `room`, the bytes `held` can still take, a value added or grown, or bytes reserved, also drop unpinned values least recently used first until they fit within that room, so that values kept from earlier calls give way to those a call reads; past them the count refuses as it would.
   */
  holdIn(held: HeldCount | undefined, room?: () => number): void {
    this.heldBytes = new HeldMirror(held);
    this.heldBytes.to(this.held);
    this.room = room;
  }

  /** The bytes the kept values count for. */
  get size(): number {
    return this.held;
  }

  /** The bytes the pinned values count for. */
  get pinnedSize(): number {
    return this.pinnedBytes;
  }

  /** The bytes the value under `key` counts for, undefined when none is kept there. */
  bytesOf(key: string | Uint8Array): number | undefined {
    return this.entries.get(key)?.bytes;
  }

  /** The bytes of the buffer `view` lies in that a value pinned under `view` keeps alive and no pinned value counts yet: the buffer's whole length, or 0 once a value pinned under a view of the same buffer is kept. */
  bufferBytes(view: Uint8Array): number {
    return this.pinnedBuffers.has(view.buffer) ? 0 : view.buffer.byteLength;
  }

  /** The value kept under `key`, which becomes the most recently used. */
  get(key: string | Uint8Array): Value | undefined {
    const held = this.entries.get(key);
    if (held === undefined) {
      return undefined;
    }
    // A hit moves the entry to the end of the map's order, which is the order of use.
    this.entries.delete(key);
    this.entries.set(key, held);
    return held.value;
  }

  /** Keeps `value` under `key`, in place of any value kept there, counted at `bytes`, dropping unpinned values least recently used first until it fits; false, with nothing dropped, the value kept under `key` included, when it does not fit beside the pinned values other than that one. */
  add(key: string | Uint8Array, value: Value, bytes: number, pinned: boolean): boolean {
    const previous = this.entries.get(key);
    if (this.pinnedBytes - (previous?.pinned === true ? previous.bytes : 0) + bytes > this.maxBytes) {
      return false;
    }
    if (previous !== undefined) {
      this.remove(key, previous);
    }
    // The check above is the one makeRoom makes once `previous` is removed, so the room is always made.
    this.makeRoom(bytes, undefined);
    this.heldBytes.to(this.held);
    this.heldBytes.to(this.held + bytes);
    this.entries.set(key, { value, bytes, pinned });
    this.held += bytes;
    if (pinned) {
      this.pinnedBytes += bytes;
      if (typeof key !== 'string') {
        this.pinnedBuffers.add(key.buffer);
      }
    }
    return true;
  }

  /** Counts `bytes` more for the value under `key`, dropping other unpinned values least recently used first until it fits; false, with nothing dropped or counted, when the value is not kept or does not fit beside the pinned values. */
  grow(key: string | Uint8Array, bytes: number): boolean {
    const held = this.entries.get(key);
    if (held === undefined) {
      return false;
    }
    if (!this.makeRoom(bytes, key)) {
      return false;
    }
    this.heldBytes.to(this.held);
    this.heldBytes.to(this.held + bytes);
    held.bytes += bytes;
    this.held += bytes;
    if (held.pinned) {
      this.pinnedBytes += bytes;
    }
    return true;
  }

  /** Drops unpinned values least recently used first until `bytes` more fit; false, with nothing dropped, when they cannot fit beside the pinned values. */
  reserve(bytes: number): boolean {
    if (!this.makeRoom(bytes, undefined)) {
      return false;
    }
    this.heldBytes.to(this.held);
    this.heldBytes.to(this.held + bytes);
    return true;
  }

  /** Drops every unpinned value. */
  dropUnpinned(): void {
    for (const [key, held] of this.entries) {
      if (!held.pinned) {
        this.remove(key, held);
      }
    }
    this.heldBytes.to(this.held);
  }

  /** Drops unpinned values least recently used first until the store counts `bytes` fewer, or none is left. */
  shed(bytes: number): void {
    const target = this.held - bytes;
    for (const [key, held] of this.entries) {
      if (this.held <= target) {
        break;
      }
      if (!held.pinned) {
        this.remove(key, held);
      }
    }
    this.heldBytes.to(this.held);
  }

  /** Drops every pinned value, and with them the buffers they kept alive. */
  dropPinned(): void {
    for (const [key, held] of this.entries) {
      if (held.pinned) {
        this.remove(key, held);
      }
    }
    this.pinnedBuffers = new WeakSet();
    this.heldBytes.to(this.held);
  }

  /** Drops the value kept under `key`, if any. */
  delete(key: string | Uint8Array): void {
    const held = this.entries.get(key);
    if (held !== undefined) {
      this.remove(key, held);
      this.heldBytes.to(this.held);
    }
  }

  private remove(key: string | Uint8Array, held: Held<Value>): void {
    this.entries.delete(key);
    this.held -= held.bytes;
    if (held.pinned) {
      this.pinnedBytes -= held.bytes;
    }
  }

  // Drops unpinned values other than `keep`, least recently used first, until `bytes` more fit; false, with nothing dropped, when they cannot fit beside the pinned values and `keep`.
  private makeRoom(bytes: number, keep: string | Uint8Array | undefined): boolean {
    const kept = keep === undefined ? undefined : this.entries.get(keep);
    const fixed = this.pinnedBytes + (kept === undefined || kept.pinned ? 0 : kept.bytes);
    if (fixed + bytes > this.maxBytes) {
      return false;
    }
    // What the values may count once `bytes` are added, as far as the count they are taken through has room.
    const bound = Math.min(this.maxBytes, this.room === undefined ? Number.POSITIVE_INFINITY : this.held + this.room());
    for (const [key, held] of this.entries) {
      if (this.held + bytes <= bound) {
        break;
      }
      if (!held.pinned && key !== keep) {
        this.remove(key, held);
      }
    }
    return true;
  }
}
