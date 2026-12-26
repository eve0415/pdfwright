/** The most characters of a string V8 hashes: it hashes a longer one by its length alone, so names of one such length all meet in one bucket of a Map or Set, and only looking one up, whether or not anything is stored, takes time in proportion to the names of its length looked up before it. */
export const HASHED_CHARACTERS = 16_383;

/** Whether a set of fixed names, each of at most 16,383 characters, holds a name, without looking up a longer one. */
export const holdsName = (names: ReadonlySet<string>, name: string): boolean => name.length <= HASHED_CHARACTERS && names.has(name);

// The characters of a name one part key holds, which leaves room for the number before them.
const PART = 16_000;

// No name's text holds U+0100, since each of its characters is a byte.
const numbered = (part: number): string => `\u0100${String(part)}`;

/**
 * Keys for the names of one Map or Set by their text of one character a byte: a name's own text, or, for a name too long for an engine to hash whole, a short text that stands for it alone among the names given to `keyOf`.
 * CWE-407: the parts of a long name are numbered as they are met, each kept under its characters and the number of the parts before it, so that finding a name takes work in proportion to its length however many others share it.
 */
export class LongNameKeys {
  private parts: Map<string, number> | undefined;

  /** The key of a name, which a name met first is given. */
  keyOf(name: string): string {
    if (name.length <= HASHED_CHARACTERS) {
      return name;
    }
    const parts = (this.parts ??= new Map<string, number>());
    let last = 0;
    for (let start = 0; start < name.length; start += PART) {
      const part = `${String(last)} ${name.slice(start, start + PART)}`;
      last = parts.get(part) ?? parts.size + 1;
      parts.set(part, last);
    }
    return numbered(last);
  }

  /** The key of a name `keyOf` was given, or undefined for a long name it was not. */
  find(name: string): string | undefined {
    if (name.length <= HASHED_CHARACTERS) {
      return name;
    }
    let last = 0;
    for (let start = 0; start < name.length; start += PART) {
      const next = this.parts?.get(`${String(last)} ${name.slice(start, start + PART)}`);
      if (next === undefined) {
        return undefined;
      }
      last = next;
    }
    return numbered(last);
  }
}
