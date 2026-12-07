import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';

import { FAILED_EVALUATION_BYTES } from '../../content/tintTransform.ts';
import { currentMeter } from '../../document/operation.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { chargedFunction } from '../colour/renderColour.ts';

/** The most transfer tables one renderPage call keeps. */
export const KEPT_TRANSFER_TABLES = 256;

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
 * The transfer tables of one renderPage call: a soft mask's TR read as a table of 256 bytes, built once for each transfer function and kept, so that a mask set again with the same TR builds and charges nothing.
 * At most KEPT_TRANSFER_TABLES tables are kept, each 256 bytes and its key, the least recently used dropped first, by the reference of a function that is an indirect object, and by the parsed object of a direct one, which the table keeps alive while it is kept; they are all dropped when the document's objects are edited, and when the call ends with the cache. A table that could not be built is not kept.
 */
export class TransferTables {
  private readonly document: DocumentInternals;
  private tables = new Map<PdfObject | string, Uint8Array>();
  private revision: number;

  constructor(document: DocumentInternals) {
    this.document = document;
    this.revision = document.objects.objectRevision;
  }

  /** The tables kept. */
  get size(): number {
    return this.tables.size;
  }

  /**
   * Reads TR: absent or any name is the identity (Identity and Default name it, and any other is read as it, with `named` set); a function object of one input (7.10) is evaluated at the 256 inputs k / 255, its first output taken, clamped to 0 to 1 and rounded to a byte. A value of another kind, a function that takes other than one input and an evaluation that fails are refused.
   * Building a function charges what the colour resolver charges for building a tint transform (`chargedFunction`), and each evaluation what the content interpreter charges for one, before it runs; an evaluation that fails charges FAILED_EVALUATION_BYTES more. What dereferencing TR or building the function throws propagates: a ParseError or UnsupportedFeatureError for an object that cannot be read or used, a ResourceLimitError for a function limit or the operation's budget.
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
    }
    const key = value === undefined || value.kind !== 'reference' ? object : `${String(value.objectNumber)} ${String(value.generation)}`;
    const known = this.tables.get(key);
    if (known !== undefined) {
      // Most recently used last.
      if (this.tables.size > 1) {
        this.tables.delete(key);
        this.tables.set(key, known);
      }
      return { kind: 'table', table: known, named: false };
    }
    const built = this.build(value ?? object);
    if (built.kind === 'table') {
      const oldest = this.tables.keys().next();
      if (this.tables.size >= KEPT_TRANSFER_TABLES && oldest.done !== true) {
        this.tables.delete(oldest.value);
      }
      this.tables.set(key, built.table);
    }
    return built;
  }

  private build(value: PdfObject): TransferReading {
    const { fn, cost } = chargedFunction(this.document, value);
    if (fn.domain.length !== 2) {
      return { kind: 'refused', why: `its TR takes ${String(fn.domain.length / 2)} inputs, not 1`, reason: undefined };
    }
    const meter = currentMeter();
    const table = new Uint8Array(256);
    const input = [0];
    for (let index = 0; index < 256; index++) {
      input[0] = index / 255;
      meter.charge(cost);
      try {
        table[index] = outputByte(fn(input)[0]);
      } catch (error: unknown) {
        if (!(error instanceof ParseError || error instanceof UnsupportedFeatureError || error instanceof InvalidArgumentError)) {
          throw error;
        }
        meter.charge(FAILED_EVALUATION_BYTES);
        return { kind: 'refused', why: `its TR cannot be evaluated: ${error.message}`, reason: 'reason' in error && typeof error.reason === 'string' ? error.reason : undefined };
      }
    }
    return { kind: 'table', table, named: false };
  }
}
