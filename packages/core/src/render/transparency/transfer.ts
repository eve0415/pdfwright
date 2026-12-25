import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { RenderWarningReason } from '../page/renderWarnings.ts';

import { countedObject, FAILED_EVALUATION_BYTES } from '../../content/tintTransform.ts';
import { HeldMirror } from '../../error/heldCount.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { currentMeter } from '../../operation/operation.ts';
import { chargedFunction } from '../colour/renderColour.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES, scaledBound, scaledCount } from '../keptStateScale.ts';
import { FUNCTION_LIMITS, KEPT_SHADING_BYTES as FUNCTION_BUILD_BYTES } from '../page/paintColour.ts';

/** The most transfer tables one renderPage call keeps at the default keptStateScaleBytes, which scales it. */
export const KEPT_TRANSFER_TABLES = 256;

/** The most bytes the transfer tables one renderPage call keeps may count together at the default keptStateScaleBytes, which scales it: 4 MiB. */
export const KEPT_TRANSFER_BYTES = 4_194_304;

/** What a kept table is counted as holding besides its key: the table of 256 bytes, the entry and a key that is a reference. */
export const TRANSFER_TABLE_BYTES = 512;

/** What a kept refusal is counted as holding, the entry and a key that is a reference included: the same for each, since a refusal holds only names the library defines and no text read from the document or from an error's message. */
export const TRANSFER_FAILURE_BYTES = 256;

// What reading a transfer function gave and the bytes the entry is counted as holding.
interface Kept {
  readonly reading: TransferReading;
  readonly bytes: number;
}

// The errors a function's build or evaluation fails with that mean the function cannot be used, whatever the call goes on to do.
type FunctionFailure = ParseError | UnsupportedFeatureError | ResourceLimitError | InvalidArgumentError;

const isFunctionFailure = (error: unknown): error is FunctionFailure =>
  error instanceof ParseError || error instanceof UnsupportedFeatureError || (error instanceof ResourceLimitError && FUNCTION_LIMITS.has(error.reason));

// The refusal of a function that failed with `error`: the error's class name and its reason, and nothing of its message or stack.
const failed = (error: FunctionFailure): TransferReading => ({
  kind: 'refused',
  why: 'function-failed',
  errorClass:
    error instanceof ParseError
      ? 'ParseError'
      : error instanceof UnsupportedFeatureError
        ? 'UnsupportedFeatureError'
        : error instanceof ResourceLimitError
          ? 'ResourceLimitError'
          : 'InvalidArgumentError',
  reason: error.reason,
});

/** The table of the identity transfer function: each byte maps to itself. */
const IDENTITY: Uint8Array = Uint8Array.from({ length: 256 }, (_, index) => index);

/**
 * What a soft mask's TR (ISO 32000-1:2008, 11.6.5.2, Table 144) gives: a table of 256 bytes, the transfer function applied to each byte k read as k / 255, with `named` set when TR is a name other than Identity and Default, read as the identity; or why it cannot be used: `not-a-function` for a value that is neither a name nor a function, `inputs` for a function that takes other than one input, and `function-failed` for a function whose build or evaluation failed, with the class name of the error and its reason, where it carries one.
 */
export type TransferReading =
  | { readonly kind: 'table'; readonly table: Uint8Array; readonly named: boolean }
  | {
      readonly kind: 'refused';
      readonly why: 'not-a-function' | 'inputs' | 'function-failed';
      readonly errorClass: 'ParseError' | 'UnsupportedFeatureError' | 'ResourceLimitError' | 'InvalidArgumentError' | undefined;
      readonly reason: RenderWarningReason | undefined;
    };

// A function's output as a byte: clamped to 0 to 1, a value that is not a number read as 0, and rounded.
const outputByte = (value: number | undefined): number => {
  const unit = value !== undefined && value > 0 ? Math.min(value, 1) : 0;
  return Math.round(unit * 255);
};

/**
 * The transfer tables of one renderPage call: a soft mask's TR read as a table of 256 bytes, built once for each transfer function and kept, so that a mask set again with the same TR builds and charges nothing. A function that cannot be used is kept as well, as its refusal, so that a mask set again with it is refused again, with the same reading, without building or charging anything. A refusal holds the kind of refusal, the class name of the error behind it and that error's reason, never the error itself, its message or its stack.
 * A table, and the refusal of a function that is an indirect object, is kept by the function's reference, and a table of a direct function by its parsed object, which the entry keeps alive while it is kept. A table is counted at TRANSFER_TABLE_BYTES (512), and one kept by a direct function also at what that function's object is counted as holding (`countedObject`); a refusal at TRANSFER_FAILURE_BYTES (256), whatever its function or error. At most KEPT_TRANSFER_TABLES (256) of these entries are kept, counted at KEPT_TRANSFER_BYTES (4 MiB) at most together, the least recently used dropped first past either bound. No entry alone counts more than 4 MiB: building a function counts what its object counts and 3,072 bytes for each function object at least, and is refused past 4 MiB, so that a table kept by a direct function counts at most 4 MiB less 2,560 bytes. These figures are those at the default keptStateScaleBytes, which scales the two bounds and the 4 MiB a build may count (`scaledBound`); below the default an entry that alone counts more than the bound on bytes is not kept.
 * The refusal of a direct function is kept apart, under its parsed object in a WeakMap, which does not keep the object alive: it is held only while something else holds that object, such as the document's objects or a graphics state, and it counts against neither bound, each refusal being of the same fixed size. Everything kept is dropped when the document's objects are edited, and when the call ends with the cache.
 * With `held`, the entries take through it what they count once the entries that make room for one are dropped and before it is kept, giving back what is dropped, and everything at `releaseHeld`; the refusals of direct functions are not taken, since their release follows the collection of their objects.
 */
export class TransferTables {
  private readonly document: DocumentInternals;
  private tables = new Map<PdfObject | string, Kept>();
  // The refusal of each direct function read, by its parsed object.
  private failures = new WeakMap<PdfObject, TransferReading>();
  private heldBytes = 0;
  private readonly held: HeldMirror;
  private revision: number;
  // KEPT_TRANSFER_TABLES, KEPT_TRANSFER_BYTES and the bytes one build may count, FUNCTION_BUILD_BYTES, scaled by `keptStateScaleBytes`.
  private readonly maxTables: number;
  private readonly maxBytes: number;
  private readonly buildBytes: number;

  /** `keptStateScaleBytes` is renderPage's option of that name, DEFAULT_KEPT_STATE_SCALE_BYTES by default, which scales the bounds below (`scaledBound`, the count of tables kept at least 1). */
  constructor(document: DocumentInternals, keptStateScaleBytes: number = DEFAULT_KEPT_STATE_SCALE_BYTES, held?: HeldCount) {
    this.document = document;
    this.held = new HeldMirror(held);
    this.revision = document.objects.objectRevision;
    this.maxTables = scaledCount(KEPT_TRANSFER_TABLES, keptStateScaleBytes);
    this.maxBytes = scaledBound(KEPT_TRANSFER_BYTES, keptStateScaleBytes);
    this.buildBytes = scaledBound(FUNCTION_BUILD_BYTES, keptStateScaleBytes);
  }

  /** Gives back what the entries took through `held`, when the call ends. */
  releaseHeld(): void {
    this.held.to(0);
  }

  /** The entries kept by reference or counted, which leave out the refusals of direct functions. */
  get size(): number {
    return this.tables.size;
  }

  /** The bytes the kept entries are counted as holding: at most KEPT_TRANSFER_BYTES, scaled. */
  get keptBytes(): number {
    return this.heldBytes;
  }

  /**
   * Reads TR: absent or any name is the identity (Identity and Default name it, and any other is read as it, with `named` set); a function object of one input (7.10) is evaluated at the 256 inputs k / 255, its first output taken, clamped to 0 to 1 and rounded to a byte. A value of another kind, a function that takes other than one input and a function whose build or evaluation fails are refused.
   * Building a function charges what each object it reads counts toward its bound, as it reads it, and is refused, with `function-failed` and the reason `shading-function-bytes`, once what it counts passes 4 MiB at the default keptStateScaleBytes, scaled by it (`chargedFunction`). Its 256 evaluations charge what the content interpreter charges for as many, all before the first runs, so that a function that fails at any of them has paid for all; an evaluation that fails charges FAILED_EVALUATION_BYTES more. A function that takes other than one input is evaluated and charged for none. A function read again while its entry is kept charges nothing, and one read through a reference is found by that reference before TR is dereferenced, so that it is not parsed again. A function whose build or evaluation throws a ParseError or UnsupportedFeatureError, a ResourceLimitError for a function limit, or, from an evaluation, an InvalidArgumentError, is refused with `function-failed`, and that refusal kept for it, so that its first read and every later one give the same reading. Any other error, such as the operation's budget ending or what dereferencing TR throws, propagates and keeps nothing.
   */
  read(value: PdfDirectObject | undefined): TransferReading {
    const { document } = this;
    if (document.objects.objectRevision !== this.revision) {
      this.revision = document.objects.objectRevision;
      this.tables = new Map();
      this.failures = new WeakMap();
      this.heldBytes = 0;
      this.held.to(0);
    }
    // A function read through a reference is looked up by its reference before it is dereferenced, so that a kept table or refusal is found without parsing the function again once the document's cache has dropped it.
    const reference = value?.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)}` : undefined;
    const kept = reference === undefined ? undefined : this.recent(reference);
    if (kept !== undefined) {
      return kept;
    }
    const object = value === undefined ? undefined : document.objects.deref(value);
    if (object === undefined || object.kind === 'null') {
      return { kind: 'table', table: IDENTITY, named: false };
    }
    if (object.kind === 'name') {
      return { kind: 'table', table: IDENTITY, named: !nameIs(object.bytes, 'Identity') && !nameIs(object.bytes, 'Default') };
    }
    if (object.kind !== 'dictionary' && object.kind !== 'stream') {
      return { kind: 'refused', why: 'not-a-function', errorClass: undefined, reason: undefined };
    }
    const direct = reference === undefined;
    const key = reference ?? object;
    if (direct) {
      const known = this.failures.get(object) ?? this.recent(object);
      if (known !== undefined) {
        return known;
      }
    }
    let built: TransferReading;
    try {
      built = this.build(value ?? object);
    } catch (error: unknown) {
      if (!isFunctionFailure(error)) {
        throw error;
      }
      built = failed(error);
    }
    if (built.kind === 'table') {
      this.keep(key, { reading: built, bytes: TRANSFER_TABLE_BYTES + (direct ? countedObject(object).bytes : 0) });
    } else if (direct) {
      this.failures.set(object, built);
    } else {
      this.keep(key, { reading: built, bytes: TRANSFER_FAILURE_BYTES });
    }
    return built;
  }

  // The reading kept under `key`, made the most recently used, or undefined for none.
  private recent(key: PdfObject | string): TransferReading | undefined {
    const known = this.tables.get(key);
    if (known !== undefined && this.tables.size > 1) {
      this.tables.delete(key);
      this.tables.set(key, known);
    }
    return known?.reading;
  }

  // Keeps the entry under `key`, after dropping the least recently used entries while there would be more than KEPT_TRANSFER_TABLES or they would count more than KEPT_TRANSFER_BYTES, both scaled. At the default no entry alone counts more: a refusal counts TRANSFER_FAILURE_BYTES, and the table of a direct function less than its build, which `chargedFunction` refuses past 4 MiB; below it, an entry that alone counts more is not kept, and is read again at its next use.
  private keep(key: PdfObject | string, entry: Kept): void {
    if (entry.bytes > this.maxBytes) {
      return;
    }
    for (const [oldest, { bytes }] of this.tables) {
      if (this.tables.size < this.maxTables && this.heldBytes + entry.bytes <= this.maxBytes) {
        break;
      }
      this.tables.delete(oldest);
      this.heldBytes -= bytes;
    }
    this.held.to(this.heldBytes);
    this.held.to(this.heldBytes + entry.bytes);
    this.tables.set(key, entry);
    this.heldBytes += entry.bytes;
  }

  private build(value: PdfObject): TransferReading {
    const { fn, cost } = chargedFunction(this.document, value, this.buildBytes);
    if (fn.domain.length !== 2) {
      return { kind: 'refused', why: 'inputs', errorClass: undefined, reason: undefined };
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
        if (!(isFunctionFailure(error) || error instanceof InvalidArgumentError)) {
          throw error;
        }
        meter.charge(FAILED_EVALUATION_BYTES);
        return failed(error);
      }
    }
    return { kind: 'table', table, named: false };
  }
}
