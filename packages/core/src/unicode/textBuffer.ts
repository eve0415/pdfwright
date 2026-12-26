// The code units kept as numbers before they become a part of the text.
const CHUNK = 4096;

/** Text built a chunk of code units at a time: a string grown one character at a time keeps a node per character until it is flattened, which for long text costs many times the text's own size. */
export class TextBuffer {
  private readonly parts: Array<string> = [];
  private units: Array<number> = [];

  /** Appends one code point. */
  push(code: number): void {
    if (code > 0xff_ff) {
      this.units.push(0xd8_00 + Math.floor((code - 0x1_00_00) / 1024), 0xdc_00 + ((code - 0x1_00_00) % 1024));
    } else {
      this.units.push(code);
    }
    if (this.units.length >= CHUNK) {
      this.flush();
    }
  }

  /** Appends the code units of `text` from `start` to `end`, copying a run shorter than a chunk, since a part for each short run would cost more than its text. */
  append(text: string, start: number, end: number): void {
    if (end - start >= CHUNK) {
      this.flush();
      this.parts.push(text.slice(start, end));
      return;
    }
    for (let index = start; index < end; index++) {
      this.push(text.charCodeAt(index));
    }
  }

  text(): string {
    this.flush();
    return this.parts.join('');
  }

  private flush(): void {
    this.parts.push(String.fromCharCode(...this.units));
    this.units = [];
  }
}
