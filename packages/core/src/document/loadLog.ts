import type { LoadWarning } from '../parse/loadWarning.ts';

import { MAX_LOAD_WARNINGS, keptWarning } from '../parse/loadWarning.ts';
import { truncatedDetail } from '../warning/warningText.ts';
import { LOAD_WARNING_BYTES, loadHolders } from '../xref/loadHeld.ts';

// Warnings that no common reader reports, or that describe values rather than structure, leave the status intact.
const INTACT_CODES = new Set<LoadWarning['code']>(['dangling-reference', 'resources-missing', 'generation-mismatch', 'page-count-mismatch']);

// The object a `recovery-unreadable-object` warning names, which a save reports as left out whether or not the warning is kept.
const unreadableObject = (warning: LoadWarning): number | undefined => (warning.code === 'recovery-unreadable-object' ? warning.objectNumber : undefined);

/** What an attempt reports to: `warn` applies the tolerated rule, as LoadLog.warn does, and `note` does not, as LoadLog.note does. */
export interface AttemptLog {
  readonly warn: (warning: LoadWarning) => void;
  readonly note: (warning: LoadWarning) => void;
}

// A warning an attempt holds back, and whether it was given to warn, so that it makes the structure tolerated, or to note.
interface Held {
  readonly warning: LoadWarning;
  readonly warned: boolean;
}

// What a running call has reported: its first MAX_LOAD_WARNINGS warnings as keptWarning keeps them, and for the rest their count, whether one of them makes the structure tolerated and the objects the unreadable ones name.
interface CallReports {
  readonly held: Array<Held>;
  dropped: number;
  tolerates: boolean;
  readonly unreadable: Array<number>;
}

/** How a call ended for its warnings: `keep` reports them, as warn and note would have, and `drop` drops them. */
export type CallOutcome = 'keep' | 'drop';

/**
 * Collects load warnings and decides whether they make the structure tolerated.
 * It keeps the first MAX_LOAD_WARNINGS warnings as keptWarning keeps them and counts the rest, repeats included, so that the warnings it holds do not grow with the warnings a document reports: at most MAX_LOAD_WARNINGS + 1 details of at most 1,024 bytes each and MAX_LOAD_WARNINGS keys of at most 256 bytes each, about 1.25 MiB in all.
 * A warning it does not keep still makes the structure tolerated and still names its unreadable object, so that beside the warnings it holds one number for each `recovery-unreadable-object` warning.
 * The warnings reported during a call are held, as many as an attempt holds, until the call ends (`call`).
 */
export class LoadLog {
  tolerated = false;
  readonly #kept: Array<LoadWarning> = [];
  #dropped = 0;
  readonly #unreadable: Array<number> = [];
  // The reports of the running calls, the innermost last.
  readonly #calls: Array<CallReports> = [];

  /** A copy of the kept warnings in the order they were reported, then a `warnings-truncated` warning counting the rest when any were not kept. */
  get warnings(): Array<LoadWarning> {
    return this.#dropped === 0 ? [...this.#kept] : [...this.#kept, { code: 'warnings-truncated', detail: truncatedDetail(this.#dropped, MAX_LOAD_WARNINGS) }];
  }

  /** The objects that `recovery-unreadable-object` warnings name, kept or not, in the order they were reported. */
  get unreadableObjects(): Array<number> {
    return [...this.#unreadable];
  }

  warn(warning: LoadWarning): void {
    this.#report(warning, true);
  }

  /** Records a warning about a deviation no common reader reports, which leaves the status as it is. */
  note(warning: LoadWarning): void {
    this.#report(warning, false);
  }

  /**
   * Starts a call, during which the warnings reported are held as an attempt holds them, and returns what ends it: with `keep` it reports them, in the order they came, to the call it runs in or else to the log, and with `drop` it drops them and returns the objects the warnings it held name.
   * Calls nest, and each ends before the call it runs in.
   */
  call(): (outcome: CallOutcome) => ReadonlySet<number> {
    const reports: CallReports = { held: [], dropped: 0, tolerates: false, unreadable: [] };
    this.#calls.push(reports);
    return outcome => {
      if (this.#calls.at(-1) === reports) {
        this.#calls.pop();
      }
      if (outcome === 'drop') {
        return new Set(reports.held.flatMap(({ warning }) => (warning.objectNumber === undefined ? [] : [warning.objectNumber])));
      }
      for (const { warning, warned } of reports.held) {
        this.#report(warning, warned);
      }
      const outer = this.#calls.at(-1);
      if (outer === undefined) {
        this.#dropped += reports.dropped;
        this.tolerated ||= reports.tolerates;
        this.#unreadable.push(...reports.unreadable);
      } else {
        outer.dropped += reports.dropped;
        outer.tolerates ||= reports.tolerates;
        outer.unreadable.push(...reports.unreadable);
      }
      return new Set();
    };
  }

  // Holds a warning for the running call, or records it when none runs.
  #report(warning: LoadWarning, warned: boolean): void {
    const reports = this.#calls.at(-1);
    if (reports === undefined) {
      this.#record(warning);
      if (warned && !INTACT_CODES.has(warning.code)) {
        this.tolerated = true;
      }
    } else if (reports.held.length < MAX_LOAD_WARNINGS) {
      reports.held.push({ warning: keptWarning(warning), warned });
    } else {
      reports.dropped++;
      reports.tolerates ||= warned && !INTACT_CODES.has(warning.code);
      const object = unreadableObject(warning);
      if (object !== undefined) {
        reports.unreadable.push(object);
      }
    }
  }

  #record(warning: LoadWarning): void {
    const unreadable = unreadableObject(warning);
    if (unreadable !== undefined) {
      this.#unreadable.push(unreadable);
    }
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
    let state: 'holding' | 'committed' | 'discarded' = 'holding';
    let held: Array<Held> = [];
    let unreadable: Array<number> = [];
    let dropped = 0;
    let tolerates = false;
    const report = (warning: LoadWarning, warned: boolean): void => {
      if (state === 'discarded') {
        return;
      }
      if (state === 'committed') {
        if (warned) {
          this.warn(warning);
        } else {
          this.note(warning);
        }
      } else if (held.length < MAX_LOAD_WARNINGS) {
        held.push({ warning: keptWarning(warning), warned });
      } else {
        dropped++;
        tolerates ||= warned && !INTACT_CODES.has(warning.code);
        const object = unreadableObject(warning);
        if (object !== undefined) {
          unreadable.push(object);
        }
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
      state = 'discarded';
      held = [];
      unreadable = [];
      throw error;
    }
    state = 'committed';
    const committed = held;
    const counted = unreadable;
    held = [];
    unreadable = [];
    for (const { warning, warned } of committed) {
      report(warning, warned);
    }
    this.#dropped += dropped;
    this.tolerated ||= tolerates;
    this.#unreadable.push(...counted);
    return result;
  }
}
