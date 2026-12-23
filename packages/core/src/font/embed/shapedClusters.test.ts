import type { PositionedGlyph, ShapedGlyph } from '@pdfwright/core';

import { InvalidArgumentError, ResourceLimitError, glyphClustersFromShaping } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { clustersFromRun } from './shapedClusters.ts';

const font = { glyphCount: 8 };
const glyph = (glyphId: number, xAdvance = 0, yAdvance = 0, xOffset = 0, yOffset = 0): PositionedGlyph => ({
  glyphId,
  xAdvance,
  yAdvance,
  xOffset,
  yOffset,
});
const shaped = (cluster: number, position: PositionedGlyph = glyph(0)): ShapedGlyph => ({ cluster, ...position });

describe('glyphClustersFromShaping', () => {
  it('maps a ligature to several characters and a decomposition to one character', () => {
    expect(
      glyphClustersFromShaping('fiÅ', [shaped(0, glyph(3, 650)), shaped(2, glyph(1, 500)), shaped(2, glyph(2, 0, 0, -220, 120))], font, 'ltr'),
    ).toStrictEqual([
      { text: 'fi', glyphs: [glyph(3, 650)] },
      { text: 'Å', glyphs: [glyph(1, 500), glyph(2, 0, 0, -220, 120)] },
    ]);
  });

  it('keeps kerning, mark attachment and paint order within a cluster', () => {
    const run = Object.freeze([
      Object.freeze(shaped(0, glyph(1, 610))),
      Object.freeze(shaped(1, glyph(6, 0, 0, 220, 380))),
      Object.freeze(shaped(1, glyph(2, 695, 0, -14, 0))),
    ]);
    expect(glyphClustersFromShaping('AV\u0301', run, font, 'ltr')).toStrictEqual([
      { text: 'A', glyphs: [glyph(1, 610)] },
      { text: 'V\u0301', glyphs: [glyph(6, 0, 0, 220, 380), glyph(2, 695, 0, -14, 0)] },
    ]);
  });

  it('preserves both advance and offset axes in a forward vertical run', () => {
    expect(glyphClustersFromShaping('😀x', [shaped(0, glyph(7, 2, -2048, -13, 22)), shaped(2, glyph(1, -3, -2000, 12, -15))], font, 'ttb')).toStrictEqual([
      { text: '😀', glyphs: [glyph(7, 2, -2048, -13, 22)] },
      { text: 'x', glyphs: [glyph(1, -3, -2000, 12, -15)] },
    ]);
  });

  it.each(['rtl', 'btt'] as const)('keeps glyph origins and paint order within backward clusters in %s', direction => {
    expect(
      glyphClustersFromShaping(
        'א\u05b0ב',
        [shaped(2, glyph(2, 512, 8, 2, 1)), shaped(0, glyph(6, 60, 2, 220, -130)), shaped(0, glyph(1, 708, 18, 2, 1))],
        font,
        direction,
      ),
    ).toStrictEqual([
      { text: 'א\u05b0', glyphs: [glyph(6, -60, -2, -548, -150), glyph(1, -708, -18, -646, -15)] },
      { text: 'ב', glyphs: [glyph(2, -512, -8, -510, -7)] },
    ]);
  });

  it('accepts an empty run', () => {
    expect(glyphClustersFromShaping('', [], font, 'ltr')).toStrictEqual([]);
  });

  it('returns no clusters when a default-ignorable is removed from the run', () => {
    expect(glyphClustersFromShaping('a\u200db', [], font, 'ltr', { range: { start: 1, end: 2 } })).toStrictEqual([]);
  });

  it.each([
    { boundary: 'first', text: '\u{10000}' },
    { boundary: 'last', text: '\u{10ffff}' },
  ])('refuses a cluster at the $boundary low surrogate', ({ text }) => {
    const run = () => glyphClustersFromShaping(text, [shaped(0), shaped(1)], font, 'ltr');
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-cluster-boundary' }));
  });

  it('accepts a rebased offset at the position limit', () => {
    expect(glyphClustersFromShaping('A', [shaped(0, glyph(1, 2_147_483_647))], font, 'rtl')).toStrictEqual([
      { text: 'A', glyphs: [glyph(1, -2_147_483_647, 0, -2_147_483_647)] },
    ]);
  });

  it.each([
    {
      label: 'a truncated run',
      text: 'ab אבג',
      range: { start: 0, end: 3 },
      glyphs: [shaped(0), shaped(1), shaped(2)],
      expected: [
        { text: 'a', glyphs: [glyph(0)] },
        { text: 'b', glyphs: [glyph(0)] },
        { text: ' ', glyphs: [glyph(0)] },
      ],
    },
    { label: 'an empty range without glyphs', text: '😀abc', range: { start: 2, end: 2 }, glyphs: [], expected: [] },
    {
      label: 'a range after an unpaired surrogate',
      text: '\ud800ab',
      range: { start: 1, end: 3 },
      glyphs: [shaped(1), shaped(2)],
      expected: [
        { text: 'a', glyphs: [glyph(0)] },
        { text: 'b', glyphs: [glyph(0)] },
      ],
    },
  ])('groups $label', ({ text, range, glyphs, expected }) => {
    expect(glyphClustersFromShaping(text, glyphs, font, 'ltr', { range })).toStrictEqual(expected);
  });

  it('names the missing glyphId field', () => {
    const glyphs = [{ codepoint: 1, cluster: 0, xAdvance: 500, yAdvance: 0, xOffset: 0, yOffset: 0 }];
    const run = () => clustersFromRun('A', glyphs, font, 'ltr');
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-id' }));
    expect(run).toThrow(/glyphId/u);
  });

  it('counts only the selected range toward the run text limit', () => {
    const text = 'a'.repeat(524_288) + '😀x';
    expect(glyphClustersFromShaping(text, [shaped(524_288)], font, 'ltr', { range: { start: 524_288, end: 524_290 } })).toStrictEqual([
      { text: '😀', glyphs: [glyph(0)] },
    ]);
    const run = () => glyphClustersFromShaping(text, [shaped(1)], font, 'ltr', { range: { start: 1, end: text.length } });
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-run-text' }));
  });

  it.each(['ltr', 'rtl'] as const)('requires a cluster at the range start in %s', direction => {
    const text = '😀ab';
    const options = { range: { start: 2, end: 4 } };
    const withStart = direction === 'ltr' ? [shaped(2), shaped(3)] : [shaped(3), shaped(2)];
    expect(glyphClustersFromShaping(text, withStart, font, direction, options)).toStrictEqual([
      { text: 'a', glyphs: [glyph(0)] },
      { text: 'b', glyphs: [glyph(0)] },
    ]);
    const run = () => glyphClustersFromShaping(text, [shaped(3)], font, direction, options);
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-cluster-start' }));
  });

  it.each([
    { start: 2, end: 4, clusters: [0, 2], direction: 'ltr', reason: 'glyph-cluster-index' },
    { start: 2, end: 3, clusters: [2, 3], direction: 'ltr', reason: 'glyph-cluster-index' },
    { start: 1, end: 4, clusters: [2, 3], direction: 'ltr', reason: 'glyph-cluster-boundary' },
    { start: 0, end: 1, clusters: [0], direction: 'ltr', reason: 'glyph-cluster-boundary' },
    { start: -1, end: 2, clusters: [0], direction: 'ltr', reason: 'glyph-run-range' },
    { start: 0, end: 6, clusters: [0], direction: 'ltr', reason: 'glyph-run-range' },
    { start: 2, end: 0, clusters: [0], direction: 'ltr', reason: 'glyph-run-range' },
    { start: 2.5, end: 5, clusters: [3], direction: 'ltr', reason: 'glyph-run-range' },
    { start: 0, end: 2.5, clusters: [0], direction: 'ltr', reason: 'glyph-run-range' },
  ] as const)('refuses range [$start, $end) and clusters $clusters with reason $reason', ({ start, end, clusters, direction, reason }) => {
    const run = () =>
      glyphClustersFromShaping(
        '😀abc',
        clusters.map(cluster => shaped(cluster)),
        font,
        direction,
        { range: { start, end } },
      );
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason }));
  });

  it.each([
    { label: 'missing initial text', text: 'AB', glyphs: [shaped(1)], direction: 'ltr', reason: 'glyph-cluster-start' },
    { label: 'missing initial text in a backward run', text: 'ABC', glyphs: [shaped(2), shaped(1)], direction: 'rtl', reason: 'glyph-cluster-start' },
    { label: 'a step backward in a forward run', text: 'ABC', glyphs: [shaped(0), shaped(2), shaped(1)], direction: 'ltr', reason: 'glyph-cluster-order' },
    { label: 'a step forward in a backward run', text: 'ABC', glyphs: [shaped(2), shaped(0), shaped(1)], direction: 'rtl', reason: 'glyph-cluster-order' },
    { label: 'a negative cluster index', text: 'A', glyphs: [shaped(-1)], direction: 'ltr', reason: 'glyph-cluster-index' },
    { label: 'a fractional cluster index', text: 'AB', glyphs: [shaped(0.5)], direction: 'ltr', reason: 'glyph-cluster-index' },
    { label: 'an infinite cluster index', text: 'AB', glyphs: [shaped(Infinity)], direction: 'ltr', reason: 'glyph-cluster-index' },
    { label: 'a cluster at the end of the text', text: 'A', glyphs: [shaped(0), shaped(1)], direction: 'ltr', reason: 'glyph-cluster-index' },
    { label: 'a glyph with no text', text: '', glyphs: [shaped(0)], direction: 'ltr', reason: 'glyph-cluster-index' },
    { label: 'a split surrogate pair', text: '😀', glyphs: [shaped(0), shaped(1)], direction: 'ltr', reason: 'glyph-cluster-boundary' },
    { label: 'an unpaired surrogate', text: '\ud800', glyphs: [shaped(0)], direction: 'ltr', reason: 'glyph-source-text' },
    { label: 'a non-integer glyph ID', text: 'A', glyphs: [shaped(0, glyph(1.5))], direction: 'ltr', reason: 'glyph-id' },
    { label: 'a negative glyph ID', text: 'A', glyphs: [shaped(0, glyph(-1))], direction: 'ltr', reason: 'glyph-id' },
    { label: 'a glyph beyond the font', text: 'A', glyphs: [shaped(0, glyph(8))], direction: 'ltr', reason: 'glyph-id' },
    { label: 'an infinite X advance', text: 'A', glyphs: [shaped(0, glyph(1, Infinity))], direction: 'ltr', reason: 'glyph-position' },
    { label: 'a NaN Y advance', text: 'A', glyphs: [shaped(0, glyph(1, 0, Number.NaN))], direction: 'ltr', reason: 'glyph-position' },
    { label: 'an infinite X offset', text: 'A', glyphs: [shaped(0, glyph(1, 0, 0, -Infinity))], direction: 'ltr', reason: 'glyph-position' },
    { label: 'a NaN Y offset', text: 'A', glyphs: [shaped(0, glyph(1, 0, 0, 0, Number.NaN))], direction: 'ltr', reason: 'glyph-position' },
    {
      label: 'an offset beyond the position limit',
      text: 'A',
      glyphs: [shaped(0, glyph(1, 0, 0, 0, 2_147_483_648))],
      direction: 'ltr',
      reason: 'glyph-position',
    },
    {
      label: 'a rebased offset beyond the position limit',
      text: 'א',
      glyphs: [shaped(0, glyph(1, 2_147_483_647, 0, -1))],
      direction: 'rtl',
      reason: 'glyph-position',
    },
    { label: 'a sparse glyph array', text: 'A', glyphs: Array<ShapedGlyph>(1), direction: 'ltr', reason: 'glyph-id' },
  ] as const)('refuses $label', ({ text, glyphs, direction, reason }) => {
    const run = () => glyphClustersFromShaping(text, glyphs, font, direction);
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason }));
  });

  it.each([
    { text: 'A', glyphs: [shaped(0)], metrics: font, direction: 'auto', reason: 'glyph-direction' },
    { text: null, glyphs: [shaped(0)], metrics: font, direction: 'ltr', reason: 'glyph-source-text' },
    { text: 'A', glyphs: {}, metrics: font, direction: 'ltr', reason: 'glyph-cluster' },
    { text: 'A', glyphs: [shaped(0)], metrics: null, direction: 'ltr', reason: 'glyph-font' },
  ])('refuses malformed arguments with reason $reason', ({ text, glyphs, metrics, direction, reason }) => {
    const run = () => clustersFromRun(text, glyphs, metrics, direction);
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason }));
  });

  it.each([{ glyphCount: 0 }, { glyphCount: 65_536 }, { glyphCount: 8.5 }, { glyphCount: Infinity }])('refuses invalid font glyph counts %j', metrics => {
    const run = () => glyphClustersFromShaping('A', [shaped(0)], metrics, 'ltr');
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-font' }));
  });

  it('needs only a glyph count and accepts its boundaries and the largest glyph ID and position', () => {
    const position = glyph(65_534, -2_147_483_647, 2_147_483_647);
    expect(glyphClustersFromShaping('A', [shaped(0, position)], { glyphCount: 65_535 }, 'ltr')).toStrictEqual([{ text: 'A', glyphs: [position] }]);
    expect(glyphClustersFromShaping('A', [shaped(0)], { glyphCount: 1 }, 'ltr')).toStrictEqual([{ text: 'A', glyphs: [glyph(0)] }]);
  });

  it('accepts 65,535 glyphs and refuses one more', () => {
    const input = Array.from({ length: 65_535 }, (_, i) => shaped(0, glyph(i % 8)));
    const expected = Array.from({ length: 65_535 }, (_, i) => glyph(i % 8));
    expect(glyphClustersFromShaping('A', input, font, 'ltr')).toStrictEqual([{ text: 'A', glyphs: expected }]);
    const run = () => glyphClustersFromShaping('A', [...input, shaped(0)], font, 'ltr');
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-run-glyphs' }));
  });

  it('accepts 256 source code units per cluster and refuses one more', () => {
    const text = '😀'.repeat(128);
    expect(glyphClustersFromShaping(text, [shaped(0)], font, 'ltr')).toStrictEqual([{ text, glyphs: [glyph(0)] }]);
    const run = () => glyphClustersFromShaping(text + 'x', [shaped(0)], font, 'ltr');
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-cluster-text' }));
  });

  it('accepts 1 MiB of source UTF-16 bytes and refuses one more code unit', () => {
    const segments = Array.from({ length: 2048 }, (_, i) => 'ab'.repeat(126) + String(i).padStart(4, '0'));
    const text = segments.join('');
    const input = segments.map((_, i) => shaped(i * 256, glyph(i % 8)));
    expect(glyphClustersFromShaping(text, input, font, 'ltr')).toStrictEqual(segments.map((segment, i) => ({ text: segment, glyphs: [glyph(i % 8)] })));
    const run = () => glyphClustersFromShaping(text + 'x', [...input, shaped(text.length)], font, 'ltr');
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-run-text' }));
  });

  describe('properties', () => {
    it.each(['ltr', 'rtl', 'ttb', 'btt'] as const)('returns the selected source text in logical order in %s', async direction => {
      const segment = fc.array(fc.constantFrom('a', 'ß', '\u0301', '😀'), { minLength: 1, maxLength: 8 }).map(codePoints => codePoints.join(''));
      await fc.assert(
        fc.property(segment, fc.array(fc.tuple(segment, fc.integer({ min: 1, max: 4 }))), segment, (prefix, segments, suffix) => {
          let text = prefix;
          const groups = segments.map(([part, count]) => {
            const group = Array.from({ length: count }, (_, i) => shaped(text.length, glyph(i, 600)));
            text += part;
            return group;
          });
          const range = { start: prefix.length, end: text.length };
          text += suffix;
          if (direction === 'rtl' || direction === 'btt') {
            groups.reverse();
          }
          const clusters = glyphClustersFromShaping(text, groups.flat(), font, direction, { range });
          expect(clusters.map(cluster => cluster.text).join('')).toBe(text.slice(range.start, range.end));
          expect(clusters.map(cluster => cluster.text)).toStrictEqual(segments.map(([part]) => part));
        }),
      );
    });
  });
});
