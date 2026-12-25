import type { HeldAccount, HeldBytes } from '../operation/heldBytes.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { EndstreamIndex } from '../parse/endstreamIndex.ts';

import { countParseStrings } from '../error/heldCount.ts';
import { operationKey } from '../operation/operation.ts';

/** The bytes the cross-reference index holds for each object number it has an entry for (docs/rendering.md, A document read from a random-access source). */
export const XREF_ENTRY_BYTES = 16;

/** The bytes each warning the document kept when loading returned is counted at: 1,280, the 1.25 MiB measured for the 1,024 warnings a document keeps at most, divided among them (docs/rendering.md, Memory). */
export const LOAD_WARNING_BYTES = 1280;

/** The holders a bounded load counts beside the source page cache and the endstream index, each named in a refusal. */
export interface LoadHolders {
  /** The cross-reference entries of the sections read, as they are packed (ISO 32000-1:2008, 7.5.4 and 7.5.8). */
  readonly entries: HeldAccount;
  /** The cross-reference index built from them or from a reconstruction, at XREF_ENTRY_BYTES for each object number. */
  readonly index: HeldAccount;
  /** The rows of the copies a reconstruction of a damaged file found. */
  readonly copies: HeldAccount;
  /** The warnings the load keeps, at LOAD_WARNING_BYTES each. */
  readonly warnings: HeldAccount;
  /** The strings each parse in progress has decoded. */
  readonly strings: HeldAccount;
  /** Takes what `index`, the index of `endstream` keywords a reconstruction keeps for its scan, keeps through an elastic holder, until the function returned is called. */
  readonly holdScanIndex: (index: EndstreamIndex) => () => void;
}

// The holders of the bounded load running now and the key of its operation, so that a call on another document made from one of the load's callbacks counts nothing in them.
let running: { readonly key: WeakKey | undefined; readonly holders: LoadHolders } | undefined;

/** The holders of the bounded load whose operation is running, or undefined outside one, so that a load without a bound, and every call after it, counts nothing. */
export const loadHolders = (): LoadHolders | undefined => (running !== undefined && running.key === operationKey() ? running.holders : undefined);

/**
 * Runs `run`, the load of `source` inside its operation, with `held` as the load's ledger (CWE-770): the pages the source's cache keeps, the endstream index and the one a reconstruction keeps for its scan are elastic, kept only as far as they fit and dropped, the pages least recently used first and the index all at once, before the ledger refuses another holder, and the holders of LoadHolders reserve each allocation before it is made.
 * Everything is given back, and the caches detached, when `run` returns or throws, so that the document's later calls count nothing in the load's ledger.
 */
export const holdLoad = <T>(held: HeldBytes, source: ByteSource, endstreams: EndstreamIndex, run: () => T): T => {
  const releases: Array<() => void> = [];
  const outer = running;
  let scanIndex: EndstreamIndex | undefined;
  const scanAccount = held.elastic("The reconstruction's endstream index", () => {
    scanIndex?.dropHeld();
  });
  const holders: LoadHolders = {
    entries: held.account('The cross-reference entries'),
    index: held.account('The cross-reference index'),
    copies: held.account('The recovered copies'),
    warnings: held.account('The load warnings'),
    strings: held.account('The strings being parsed'),
    holdScanIndex: index => {
      scanIndex = index;
      const release = index.holdIn(scanAccount);
      return () => {
        release();
        scanIndex = undefined;
      };
    },
  };
  try {
    const { pages } = source;
    if (pages !== undefined) {
      releases.push(
        pages.holdIn(
          held.elastic('The source page cache', bytes => {
            pages.dropHeld(bytes);
          }),
        ),
      );
    }
    releases.push(
      endstreams.holdIn(
        held.elastic('The endstream index', () => {
          endstreams.dropHeld();
        }),
      ),
    );
    const key = operationKey();
    running = { key, holders };
    return countParseStrings(holders.strings, () => operationKey() === key, run);
  } finally {
    running = outer;
    for (let release = releases.pop(); release !== undefined; release = releases.pop()) {
      release();
    }
    for (const account of [holders.entries, holders.index, holders.copies, holders.warnings, holders.strings]) {
      account.release(account.rawBytes);
    }
  }
};
