import type { RecencyLinks } from '../collection/recencyMap.ts';
import type { ReadSet } from './readSet.ts';

import { RecencyMap } from '../collection/recencyMap.ts';
import { currentMeter } from '../operation/operation.ts';

/** The counted bytes of the records a FontCache keeps of the fonts it dropped (see `FontCache`). */
export const MAX_DROPPED_RECORD_BYTES: number = 4 * 1024 * 1024;

/** A dropped font's counted bytes when it was dropped, charged if it is read again or when its record is forgotten, with the identity, identity serial and ReadSet of its model and the object revision of the model's last check, at which no edit had changed the objects it read. The ReadSet is the one every model of the identity shares, so that a model read again with the identity records into the set that holds what the identity's earlier models read. */
export interface DroppedRecord extends RecencyLinks<DroppedRecord> {
  readonly key: string;
  readonly bytes: number;
  readonly identity: object;
  readonly identitySerial: number;
  readonly reads: ReadSet | undefined;
  readonly checked: number;
}

// What a record holds, in counted bytes: RECORD_OBJECT_BYTES for the record with its links, its identity object, its key's header and its other fields, RECORD_SLOT_BYTES for its place in the cache's map, whose table keeps two to four places of 28 bytes for each record as records are added and forgotten, RECORD_READS_BYTES for its ReadSet at the 336 bytes a set of 16 ranges holds, which a dropped model that still draws can grow it to, and one byte for each character of the key: 592 bytes beside the key's characters, so that MAX_DROPPED_RECORD_BYTES holds about 6,850 records of keys of 20 characters.
const RECORD_OBJECT_BYTES = 128;
const RECORD_SLOT_BYTES = 128;
const RECORD_READS_BYTES = 336;
const droppedRecordBytes = (key: string): number => RECORD_OBJECT_BYTES + RECORD_SLOT_BYTES + RECORD_READS_BYTES + key.length;

/** The records a least-recently-used FontCache keeps of the fonts it dropped, within MAX_DROPPED_RECORD_BYTES counted bytes. Beside the kept models, only these records hold a ReadSet, counted with each record; the stores of W and W2 lookups and of program tables hold none. */
export class DroppedFontRecords {
  // The record of each dropped font, in the order the fonts were dropped, oldest first, and the bytes the records count together.
  private readonly records = new RecencyMap<string, DroppedRecord>(record => record.key);
  private recordBytes = 0;
  // Called as a record is forgotten or not kept, before its count is charged.
  private readonly forgetting: () => void;

  constructor(forgetting: () => void) {
    this.forgetting = forgetting;
  }

  /** The bytes the kept records count together. */
  get size(): number {
    return this.recordBytes;
  }

  /** Takes the record of `key` out, charging the running operation its count first unless `charged` is false; undefined when none is kept. */
  take(key: string, charged: boolean): DroppedRecord | undefined {
    const record = this.records.get(key);
    if (record !== undefined) {
      if (charged) {
        currentMeter().charge(record.bytes);
      }
      this.records.delete(key);
      this.recordBytes -= droppedRecordBytes(key);
    }
    return record;
  }

  /** Keeps `record`, first forgetting the oldest records, each count charged as it is forgotten, so that a later reload charges only the load and takes a new identity; a record that does not fit alone is charged its count without being kept. */
  add(record: DroppedRecord): void {
    const size = droppedRecordBytes(record.key);
    while (this.recordBytes + size > MAX_DROPPED_RECORD_BYTES) {
      const oldest = this.records.oldest();
      this.forgetting();
      if (oldest === undefined) {
        currentMeter().charge(record.bytes);
        return;
      }
      currentMeter().charge(oldest.bytes);
      this.records.delete(oldest.key);
      this.recordBytes -= droppedRecordBytes(oldest.key);
    }
    this.records.set(record);
    this.recordBytes += size;
  }
}
