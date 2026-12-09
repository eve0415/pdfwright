import type { LoadWarning } from '../parse/loadWarning.ts';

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

// A warning whose detail is at most MAX_LOAD_WARNING_DETAIL code units, rebuilt from its characters when cut, since a slice of a string can keep the whole string alive.
const bounded = (warning: LoadWarning): LoadWarning => {
  if (warning.detail.length <= MAX_LOAD_WARNING_DETAIL) {
    return warning;
  }
  const characters = Array.from(warning.detail.slice(0, MAX_LOAD_WARNING_DETAIL - 1));
  const last = characters.at(-1);
  if (last !== undefined && isLoneHighSurrogate(last)) {
    characters.pop();
  }
  characters.push('…');
  return { ...warning, detail: characters.join('') };
};

/**
 * Collects load warnings and decides whether they make the structure tolerated.
 * It keeps the first MAX_LOAD_WARNINGS warnings and counts the rest, repeats included, and cuts each kept detail to MAX_LOAD_WARNING_DETAIL UTF-16 code units, so that what it holds does not grow with the warnings a document reports: at most MAX_LOAD_WARNINGS + 1 details of at most 1,024 bytes each, about 1 MiB, and the key each kept `duplicate-key` warning carries in full, at most `maxTokenBytes` bytes each, 64 MiB for 1,024 of them at the default.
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

  /** Runs `attempt` with its warnings held back; they are kept only if it returns, and warnings given to its callback later go straight to the log. It holds at most MAX_LOAD_WARNINGS of them, which are all the log could keep, and counts the rest. */
  attempt<T>(attempt: (warn: (warning: LoadWarning) => void) => T): T {
    const held: Array<LoadWarning> = [];
    const unreadable: Array<number> = [];
    let dropped = 0;
    let tolerates = false;
    let settled = false;
    const result = attempt(warning => {
      if (settled) {
        this.warn(warning);
      } else if (held.length < MAX_LOAD_WARNINGS) {
        held.push(warning);
      } else {
        dropped++;
        tolerates ||= !INTACT_CODES.has(warning.code);
        const object = unreadableObject(warning);
        if (object !== undefined) {
          unreadable.push(object);
        }
      }
    });
    settled = true;
    for (const warning of held) {
      this.warn(warning);
    }
    this.#dropped += dropped;
    this.tolerated ||= tolerates;
    this.#unreadable.push(...unreadable);
    return result;
  }
}
