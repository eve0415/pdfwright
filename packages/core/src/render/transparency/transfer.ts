import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';

import { countedObject, FAILED_EVALUATION_BYTES } from '../../content/tintTransform.ts';
import { currentMeter } from '../../document/operation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { chargedFunction } from '../colour/renderColour.ts';
import { FUNCTION_LIMITS } from '../page/paintColour.ts';

/** The most transfer tables one renderPage call keeps. */
export const KEPT_TRANSFER_TABLES = 256;

/** The most bytes the transfer tables one renderPage call keeps may count together: 4 MiB. */
export const KEPT_TRANSFER_BYTES = 4_194_304;

/** What a kept table is counted as holding besides its key: the table of 256 bytes, the entry and a key that is a reference. */
export const TRANSFER_TABLE_BYTES = 512;

/** What a kept refusal or error is counted as holding besides its key and its text, which counts two bytes a character. */
export const TRANSFER_FAILURE_BYTES = 256;

// What reading a transfer function gave: its table or its refusal, or the error that building it threw, which a read of it again throws again; and the bytes the entry is counted as holding.
type Kept =
  | { readonly kind: 'read'; readonly reading: TransferReading; readonly bytes: number }
  | { readonly kind: 'thrown'; readonly error: Error; readonly bytes: number };

// Errors that mean the function cannot be used, whatever the call goes on to do.
const isFunctionFailure = (error: unknown): error is Error =>
  error instanceof ParseError || error instanceof UnsupportedFeatureError || (error instanceof ResourceLimitError && FUNCTION_LIMITS.has(error.reason));

// The bytes `texts` count, two a character.
const textBytes = (...texts: ReadonlyArray<string | undefined>): number => texts.reduce((sum, text) => sum + 2 * (text?.length ?? 0), 0);

/** The table of the identity transfer function: each byte maps to itself. */
const IDENTITY: Uint8Array = Uint8Array.from({ length: 256 }, (_, index) => index);

/**
 * What a soft mask's TR (ISO 32000-1:2008, 11.6.5.2, Table 144) gives: a table of 256 bytes, the transfer function applied to each byte k read as k / 255, with `named` set when TR is a name other than Identity and Default, read as the identity; or why it cannot be used, with the reason of the error behind it where there is one.
 */
export type TransferReading =
  | { readonly kind: 'table'; readonly table: Uint8Array; readonly named: boolean }
  | { readonly kind: 'refused'; readonly why: string; readonly reason: string | undefined };

// A function's output as a byte: clamped to 0 to 1, a value that is not a number read as 0, and rounded.
const outputByte = (value: number | undefined): number => {
  const unit = value !== undefined && value > 0 ? Math.min(value, 1) : 0;
  return Math.round(unit * 255);
};

/**
 * The transfer tables of one renderPage call: a soft mask's TR read as a table of 256 bytes, built once for each transfer function and kept, so that a mask set again with the same TR builds and charges nothing. A function that cannot be used is kept as well, as its refusal or the error that building it threw, so that a mask set again with it is refused again, or throws the same error, without building or charging anything.
 * A table, and the refusal or error of a function that is an indirect object, is kept by the function's reference, and a table of a direct function by its parsed object, which the entry keeps alive while it is kept. A table is counted at TRANSFER_TABLE_BYTES (512), and one kept by a direct function also at what that function's object is counted as holding (`countedObject`); a refusal at TRANSFER_FAILURE_BYTES (256) and two bytes for each character of its text and reason, and an error at 256 and two bytes for each character of its message and stack, read once so that it holds a string rather than the frames it was thrown through. At most KEPT_TRANSFER_TABLES (256) of these entries are kept, counted at KEPT_TRANSFER_BYTES (4 MiB) at most together, the least recently used dropped first past either bound, and an entry that alone counts more than 4 MiB is not kept, so that a direct function that large is built and charged again at each read.
 * The refusal or error of a direct function is kept apart, under its parsed object in a WeakMap, which does not keep the object alive: it is held only while something else holds that object, such as the document's objects or a graphics state, and it counts against neither bound. Everything kept is dropped when the document's objects are edited, and when the call ends with the cache.
 */
export class TransferTables {
  private readonly document: DocumentInternals;
  private tables = new Map<PdfObject | string, Kept>();
  // The refusal or error of each direct function read, by its parsed object.
  private failures = new WeakMap<PdfObject, Kept>();
  private heldBytes = 0;
  private revision: number;

  constructor(document: DocumentInternals) {
    this.document = document;
    this.revision = document.objects.objectRevision;
  }

  /** The entries kept by reference or counted, which leave out the refusals and errors of direct functions. */
  get size(): number {
    return this.tables.size;
  }

  /** The bytes the kept entries are counted as holding: at most KEPT_TRANSFER_BYTES. */
  get keptBytes(): number {
    return this.heldBytes;
  }

  /**
   * Reads TR: absent or any name is the identity (Identity and Default name it, and any other is read as it, with `named` set); a function object of one input (7.10) is evaluated at the 256 inputs k / 255, its first output taken, clamped to 0 to 1 and rounded to a byte. A value of another kind, a function that takes other than one input and an evaluation that fails are refused.
   * Building a function charges what the colour resolver charges for building a tint transform (`chargedFunction`), and its 256 evaluations what the content interpreter charges for as many, all before the first runs, so that a function that fails at any of them has paid for all; an evaluation that fails charges FAILED_EVALUATION_BYTES more. A function that takes other than one input is evaluated and charged for none. A function read again while its entry is kept charges nothing. What dereferencing TR or building the function throws propagates: a ParseError or UnsupportedFeatureError for an object that cannot be read or used, a ResourceLimitError for a function limit or the operation's budget; each but the last is kept for the function, whose next read throws it again.
   */
  read(value: PdfDirectObject | undefined): TransferReading {
    const { document } = this;
    const object = value === undefined ? undefined : document.objects.deref(value);
    if (object === undefined || object.kind === 'null') {
      return { kind: 'table', table: IDENTITY, named: false };
    }
    if (object.kind === 'name') {
      return { kind: 'table', table: IDENTITY, named: !nameIs(object.bytes, 'Identity') && !nameIs(object.bytes, 'Default') };
    }
    if (object.kind !== 'dictionary' && object.kind !== 'stream') {
      return { kind: 'refused', why: 'its TR is neither a name nor a function', reason: undefined };
    }
    if (document.objects.objectRevision !== this.revision) {
      this.revision = document.objects.objectRevision;
      this.tables = new Map();
      this.failures = new WeakMap();
      this.heldBytes = 0;
    }
    const direct = value === undefined || value.kind !== 'reference';
    const key = direct ? object : `${String(value.objectNumber)} ${String(value.generation)}`;
    const failed = direct ? this.failures.get(object) : undefined;
    const known = failed ?? this.tables.get(key);
    if (known !== undefined) {
      // Most recently used last.
      if (failed === undefined && this.tables.size > 1) {
        this.tables.delete(key);
        this.tables.set(key, known);
      }
      if (known.kind === 'thrown') {
        throw known.error;
      }
      return known.reading;
    }
    let built: TransferReading;
    try {
      built = this.build(value ?? object);
    } catch (error: unknown) {
      if (!isFunctionFailure(error)) {
        throw error;
      }
      // The stack read once, so that the error holds it as a string.
      const { stack } = error;
      const kept = stack === undefined ? error : Object.assign(error, { stack });
      const entry: Kept = { kind: 'thrown', error: kept, bytes: TRANSFER_FAILURE_BYTES + textBytes(error.message, stack) };
      if (direct) {
        this.failures.set(object, entry);
      } else {
        this.keep(key, entry);
      }
      throw error;
    }
    if (built.kind === 'table') {
      this.keep(key, { kind: 'read', reading: built, bytes: TRANSFER_TABLE_BYTES + (direct ? countedObject(object).bytes : 0) });
    } else if (direct) {
      this.failures.set(object, { kind: 'read', reading: built, bytes: 0 });
    } else {
      this.keep(key, { kind: 'read', reading: built, bytes: TRANSFER_FAILURE_BYTES + textBytes(built.why, built.reason) });
    }
    return built;
  }

  // Keeps the entry under `key`, after dropping the least recently used entries while there would be more than KEPT_TRANSFER_TABLES or they would count more than KEPT_TRANSFER_BYTES; an entry that alone counts more is not kept.
  private keep(key: PdfObject | string, entry: Kept): void {
    if (entry.bytes > KEPT_TRANSFER_BYTES) {
      return;
    }
    for (const [oldest, { bytes }] of this.tables) {
      if (this.tables.size < KEPT_TRANSFER_TABLES && this.heldBytes + entry.bytes <= KEPT_TRANSFER_BYTES) {
        break;
      }
      this.tables.delete(oldest);
      this.heldBytes -= bytes;
    }
    this.tables.set(key, entry);
    this.heldBytes += entry.bytes;
  }

  private build(value: PdfObject): TransferReading {
    const { fn, cost } = chargedFunction(this.document, value);
    if (fn.domain.length !== 2) {
      return { kind: 'refused', why: `its TR takes ${String(fn.domain.length / 2)} inputs, not 1`, reason: undefined };
    }
    const meter = currentMeter();
    // The 256 evaluations are charged before the first runs, so that a function that fails at its first has paid for the table it was to give.
    meter.charge(256 * cost);
    const table = new Uint8Array(256);
    const input = [0];
    for (let index = 0; index < 256; index++) {
      input[0] = index / 255;
      try {
        table[index] = outputByte(fn(input)[0]);
      } catch (error: unknown) {
        if (!(error instanceof ParseError || error instanceof UnsupportedFeatureError || error instanceof InvalidArgumentError)) {
          throw error;
        }
        meter.charge(FAILED_EVALUATION_BYTES);
        return {
          kind: 'refused',
          why: `its TR cannot be evaluated: ${error.message}`,
          reason: 'reason' in error && typeof error.reason === 'string' ? error.reason : undefined,
        };
      }
    }
    return { kind: 'table', table, named: false };
  }
}
