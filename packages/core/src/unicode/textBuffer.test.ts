import { describe, expect, it } from 'vitest';

import { TextBuffer } from './textBuffer.ts';

describe('building text in chunks', () => {
  it.each([4095, 4096, 4097, 8192])('keeps code points in order when an astral one follows %i others', count => {
    const text = new TextBuffer();
    const expected = Array.from({ length: count }, (_, index) => String.fromCharCode(0x41 + (index % 26))).join('');
    const whole = `${expected}\u{20BB7}B`;
    for (const character of whole) {
      text.push(character.codePointAt(0) ?? 0);
    }
    expect(text.text()).toBe(whole);
  });

  it.each([0, 1, 4095, 4096, 4097])('appends a run of %i code units between code points', length => {
    const run = Array.from({ length }, (_, index) => String.fromCharCode(0x61 + (index % 26))).join('');
    const text = new TextBuffer();
    text.push(0x41);
    text.append(`12${run}34`, 2, 2 + length);
    text.push(0xff_ff);
    text.append('\u{20BB7}', 0, 2);
    expect(text.text()).toBe(`A${run}\u{FFFF}\u{20BB7}`);
  });
});
