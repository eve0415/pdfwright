import type { XmlToken } from './xmlTokenizer.ts';

import { expect, it } from 'vitest';

import { heldHeap } from '../../testing/heldHeap.ts';

import { decodeXml, visitXml } from './xmlTokenizer.ts';

const CHARACTERS = 1_000_000;

// The text is Latin, which takes at most 2 bytes a character when it is kept flat, and a node per character would take at least 20.
const MOST = 2 * CHARACTERS + 65_536;

it('holds the text of a UTF-32 packet without a node per character', () => {
  const bytes = new Uint8Array(CHARACTERS * 4);
  for (let index = 0; index < CHARACTERS; index++) {
    bytes[index * 4] = index === 0 ? 0x3c : 0x61;
  }
  const before = heldHeap();
  const decoded = decodeXml(bytes);
  const held = heldHeap() - before;
  expect(held).toBeLessThanOrEqual(MOST);
  expect(decoded).toStrictEqual({ ok: true, text: `<${'a'.repeat(CHARACTERS - 1)}`, encoding: 'utf-32le' });
});

it.each([
  ['predefined entities', '&lt;', '<'],
  ['character references', '&#65;', 'A'],
])('holds text written as %s without a node per character', (_, reference, character) => {
  const text = `<a>${reference.repeat(CHARACTERS)}</a>`;
  // Flattens the source, so that its own size is not counted.
  expect(text.charCodeAt(text.length - 1)).toBe(0x3e);
  const tokens: Array<XmlToken> = [];
  const before = heldHeap();
  visitXml(text, token => {
    tokens.push(token);
  });
  const held = heldHeap() - before;
  expect(held).toBeLessThanOrEqual(MOST);
  expect(tokens.map(token => (token.kind === 'text' ? token.text : token.kind))).toStrictEqual(['start', character.repeat(CHARACTERS), 'end']);
});
