import { describe, expect, it } from 'vitest';

import { rangeTable } from './rangeTable.ts';

describe('rangeTable', () => {
  it('gives the value of the range that holds a code point, both ends included, and undefined between and outside the ranges', () => {
    const find = rangeTable('A;C;first\nE;E;second\n1F;2A;third\n10FFF0;10FFFF;last', field => field.toUpperCase());
    expect([9, 10, 11, 12, 13, 14, 15, 30, 31, 42, 43, 0x10_ff_ef, 0x10_ff_f0, 0x10_ff_ff].map(codePoint => find(codePoint))).toStrictEqual([
      undefined,
      'FIRST',
      'FIRST',
      'FIRST',
      undefined,
      'SECOND',
      undefined,
      undefined,
      'THIRD',
      'THIRD',
      undefined,
      undefined,
      'LAST',
      'LAST',
    ]);
  });

  it('gives valueOf an empty string for a line of two fields', () => {
    const find = rangeTable('30;39\n41;5A', field => `<${field}>`);
    expect([find(0x35), find(0x40), find(0x5a)]).toStrictEqual(['<>', undefined, '<>']);
  });

  it('reads the table once, at the first lookup', () => {
    const read: Array<string> = [];
    const find = rangeTable('1;1;a\n3;3;b', field => {
      read.push(field);
      return field;
    });
    const before = [...read];
    const found = [find(3), find(1), find(2)];
    expect({ before, found, read }).toStrictEqual({ before: [], found: ['b', 'a', undefined], read: ['a', 'b'] });
  });
});
