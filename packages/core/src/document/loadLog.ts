import type { LoadWarning } from '../parse/loadWarning.ts';

import { MAX_LOAD_WARNINGS, keptWarning } from '../parse/loadWarning.ts';
import { truncatedDetail } from '../warning/warningText.ts';
import { LOAD_WARNING_BYTES, loadHolders } from '../xref/loadHeld.ts';

// Warnings that no common reader reports, or that describe values rather than structure, leave the status intact.
const INTACT_CODES = new Set<LoadWarning['code']>(['dangling-reference', 'resources-missing', 'generation-mismatch', 'page-count-mismatch']);

const tolerating = (warning: LoadWarning): boolean => !INTACT_CODES.has(warning.code);

/** What an attempt reports to: `warn` applies the tolerated rule, as LoadLog.warn does, and `note` does not, as LoadLog.note does. */
export interface AttemptLog {
  readonly warn: (warning: LoadWarning) => void;
  readonly note: (warning: LoadWarning) => void;
}

// A warning held back, and whether it was given to warn, so that it makes the structure tolerated, or to note.
interface Held {
  readonly warning: LoadWarning;
  readonly warned: boolean;
}

// What a running attempt or call holds back from the log: its first MAX_LOAD_WARNINGS warnings as keptWarning keeps them, which are all the log could keep, and for the rest their count and whether one of them makes the structure tolerated.
class HeldReports {
  readonly held: Array<Held> = [];
  dropped = 0;
  tolerates = false;

  add(warning: LoadWarning, warned: boolean): void {
    if (this.held.length < MAX_LOAD_WARNINGS) {
      this.held.push({ warning: keptWarning(warning), warned });
    } else {
      this.dropped++;
      this.tolerates ||= warned && tolerating(warning);
    }
  }
}

/** How a call ended for its warnings: `keep` reports them, as warn and note would have, and `drop` drops them. */
export type CallOutcome = 'keep' | 'drop';

/**
 * Collects load warnings and decides whether they make the structure tolerated.
 * It keeps the first MAX_LOAD_WARNINGS warnings as keptWarning keeps them and counts the rest, repeats included, so that the warnings it holds do not grow with the warnings a document reports: at most MAX_LOAD_WARNINGS + 1 details of at most 1,024 bytes each and MAX_LOAD_WARNINGS keys of at most 256 bytes each, about 1.25 MiB in all.
 * A warning it does not keep still makes the structure tolerated.
 * The warnings reported during a call are held, as many as an attempt holds, until the call ends (`call`).
 */
export class LoadLog {
  tolerated = false;
  readonly #kept: Array<LoadWarning> = [];
  #dropped = 0;
  // What the running calls hold back, the innermost last.
  readonly #calls: Array<HeldReports> = [];

  /** A copy of the kept warnings in the order they were reported, then a `warnings-truncated` warning counting the rest when any were not kept. */
  get warnings(): Array<LoadWarning> {
    return this.#dropped === 0 ? [...this.#kept] : [...this.#kept, { code: 'warnings-truncated', detail: truncatedDetail(this.#dropped, MAX_LOAD_WARNINGS) }];
  }

  warn(warning: LoadWarning): void {
    this.#report(warning, true);
  }

  /** Records a warning about a deviation no common reader reports, which leaves the status as it is. */
  note(warning: LoadWarning): void {
    this.#report(warning, false);
  }

  /**
   * Starts a call, during which the warnings reported are held as an attempt holds them, and returns what ends it: with `keep` it reports them, in the order they came, to the call it runs in or else to the log, and with `drop` it drops them.
   * Calls nest, and each ends before the call it runs in.
   */
  call(): (outcome: CallOutcome) => void {
    const reports = new HeldReports();
    this.#calls.push(reports);
    return outcome => {
      if (this.#calls.at(-1) === reports) {
        this.#calls.pop();
      }
      if (outcome === 'keep') {
        this.#commit(reports);
      }
    };
  }

  // Holds a warning for the running call, or records it when none runs.
  #report(warning: LoadWarning, warned: boolean): void {
    const reports = this.#calls.at(-1);
    if (reports === undefined) {
      this.#record(warning);
      this.tolerated ||= warned && tolerating(warning);
    } else {
      reports.add(warning, warned);
    }
  }

  // Gives what was held back to the running call, or to the log when none runs, in the order it came.
  #commit({ held, dropped, tolerates }: HeldReports): void {
    for (const { warning, warned } of held) {
      this.#report(warning, warned);
    }
    const reports = this.#calls.at(-1);
    if (reports === undefined) {
      this.#dropped += dropped;
      this.tolerated ||= tolerates;
    } else {
      reports.dropped += dropped;
      reports.tolerates ||= tolerates;
    }
  }

  #record(warning: LoadWarning): void {
    if (this.#kept.length < MAX_LOAD_WARNINGS) {
      // A bounded load counts each warning it keeps before keeping it.
      loadHolders()?.warnings.reserve(LOAD_WARNING_BYTES);
      this.#kept.push(keptWarning(warning));
    } else {
      this.#dropped++;
    }
  }

  /**
   * Runs `attempt` with the warnings and notes it reports held back in the order reported; they are kept only if it returns, and those given to its callbacks later go straight to the log, or nowhere if it threw.
   * It holds at most MAX_LOAD_WARNINGS of them, which are all the log could keep, as keptWarning keeps them, counts the rest, and lets go of what it held once the attempt returns or throws.
   */
  attempt<T>(attempt: (log: AttemptLog) => T): T {
    // What the attempt holds back while it runs, then how it ended.
    let holding: HeldReports | 'committed' | 'discarded' = new HeldReports();
    const report = (warning: LoadWarning, warned: boolean): void => {
      if (holding === 'committed') {
        this.#report(warning, warned);
      } else if (holding !== 'discarded') {
        holding.add(warning, warned);
      }
    };
    let result: T;
    try {
      result = attempt({
        warn: warning => {
          report(warning, true);
        },
        note: warning => {
          report(warning, false);
        },
      });
    } catch (error: unknown) {
      holding = 'discarded';
      throw error;
    }
    const committed = holding;
    holding = 'committed';
    this.#commit(committed);
    return result;
  }
}
