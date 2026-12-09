import type { LoadWarning } from '../parse/loadWarning.ts';

import { MAX_QUOTED_BYTES } from '../parse/loadWarning.ts';

// Warnings that no common reader reports, or that describe values rather than structure, leave the status intact.
const INTACT_CODES = new Set<LoadWarning['code']>(['dangling-reference', 'resources-missing', 'generation-mismatch', 'page-count-mismatch']);

/** The most warnings a loaded document keeps, in the order they were reported; the rest are counted in one final `warnings-truncated` warning. */
export const MAX_LOAD_WARNINGS = 1024;

// The object a `recovery-unreadable-object` warning names, which a save reports as left out whether or not the warning is kept.
const unreadableObject = (warning: LoadWarning): number | undefined => (warning.code === 'recovery-unreadable-object' ? warning.objectNumber : undefined);

// The most UTF-16 code units of a detail the log keeps; a longer detail is cut before it, at a character boundary, and ends in `…`.
const MAX_LOAD_WARNING_DETAIL = 512;

// A character of one code unit that opens a surrogate pair, which a cut after it has split.
const isLoneHighSurrogate = (character: string): boolean => character.length === 1 && character >= '\uD800' && character <= '\uDBFF';

// A warning without its key.
const withoutKey = ({ code, detail, offset, objectNumber }: LoadWarning): LoadWarning => {
  if (offset === undefined) {
    return objectNumber === undefined ? { code, detail } : { code, detail, objectNumber };
  }
  return objectNumber === undefined ? { code, detail, offset } : { code, detail, offset, objectNumber };
};

// A warning as the log keeps it: its detail at most MAX_LOAD_WARNING_DETAIL code units, rebuilt from its characters when cut, since a slice of a string can keep the whole string alive, and its key only when it is at most MAX_QUOTED_BYTES bytes.
const bounded = (warning: LoadWarning): LoadWarning => {
  const kept = warning.key !== undefined && warning.key.length > MAX_QUOTED_BYTES ? withoutKey(warning) : warning;
  if (kept.detail.length <= MAX_LOAD_WARNING_DETAIL) {
    return kept;
  }
  const characters = Array.from(kept.detail.slice(0, MAX_LOAD_WARNING_DETAIL - 1));
  const last = characters.at(-1);
  if (last !== undefined && isLoneHighSurrogate(last)) {
    characters.pop();
  }
  characters.push('…');
  return { ...kept, detail: characters.join('') };
};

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

/**
 * Collects load warnings and decides whether they make the structure tolerated.
 * It keeps the first MAX_LOAD_WARNINGS warnings and counts the rest, repeats included, cuts each kept detail to MAX_LOAD_WARNING_DETAIL UTF-16 code units and keeps a `duplicate-key` warning's key only when it is at most MAX_QUOTED_BYTES bytes, so that what it holds does not grow with the warnings a document reports: at most MAX_LOAD_WARNINGS + 1 details of at most 1,024 bytes each and MAX_LOAD_WARNINGS keys of at most 256 bytes each, about 1.25 MiB in all.
 * A warning it does not keep still makes the structure tolerated and still names its unreadable object.
 */
export class LoadLog {
  tolerated = false;
  readonly #kept: Array<LoadWarning> = [];
  #dropped = 0;
  readonly #unreadable: Array<number> = [];

  /** A copy of the kept warnings in the order they were reported, then a `warnings-truncated` warning counting the rest when any were not kept. */
  get warnings(): Array<LoadWarning> {
    return this.#dropped === 0
      ? [...this.#kept]
      : [
          ...this.#kept,
          { code: 'warnings-truncated', detail: `${String(this.#dropped)} further warnings were not kept past the first ${String(MAX_LOAD_WARNINGS)}` },
        ];
  }

  /** The objects that `recovery-unreadable-object` warnings name, kept or not, in the order they were reported. */
  get unreadableObjects(): Array<number> {
    return [...this.#unreadable];
  }

  warn(warning: LoadWarning): void {
    this.note(warning);
    if (!INTACT_CODES.has(warning.code)) {
      this.tolerated = true;
    }
  }

  /** Records a warning about a deviation no common reader reports, which leaves the status as it is. */
  note(warning: LoadWarning): void {
    const unreadable = unreadableObject(warning);
    if (unreadable !== undefined) {
      this.#unreadable.push(unreadable);
    }
    if (this.#kept.length < MAX_LOAD_WARNINGS) {
      this.#kept.push(bounded(warning));
    } else {
      this.#dropped++;
    }
  }

  /**
   * Runs `attempt` with the warnings and notes it reports held back in the order reported; they are kept only if it returns, and those given to its callbacks later go straight to the log, or nowhere if it threw.
   * It holds at most MAX_LOAD_WARNINGS of them, which are all the log could keep, counts the rest, and lets go of what it held once the attempt returns or throws.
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
        held.push({ warning, warned });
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
