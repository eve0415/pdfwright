import type { NameRead, PageNames } from './nameReads.ts';

import { describe, expect, it } from 'vitest';

import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { latin1Text } from '../testing/pdfBuilder.ts';

import { NotedNames, PageMemo, readKey, spaceReads } from './nameReads.ts';

const drawn = (name: string): NameRead => ({ kind: 'drawn', name: pdfName(name).bytes });

const textOf = (read: NameRead): string => (read.kind === 'default-rgb' ? readKey(read) : `${read.kind} ${latin1Text(read.name)}`);

/** A page that gives the names it draws `values`, and the reads it is asked for. */
const pageOf = (values: Readonly<Record<string, string>>): { readonly page: PageNames; readonly asked: Array<string> } => {
  const asked: Array<string> = [];
  return {
    asked,
    page: {
      entries: new PdfDictionaryEntries(),
      valueOf: read => {
        const text = textOf(read);
        asked.push(text);
        return values[text] ?? '-';
      },
    },
  };
};

/** Reads A twice, and then B where A is a form and C where it is not. */
const compute = ({ valueOf }: PageNames): string => {
  const form = valueOf(drawn('A')) === 'form' && valueOf(drawn('A')) === 'form';
  const mask = valueOf(drawn(form ? 'B' : 'C')) === 'mask';
  return `${form ? 'B' : 'C'} is ${mask ? 'a' : 'no'} mask`;
};

describe('results kept by the names of the page that they depend on', () => {
  it('serve the pages that give each of those names the same value, whatever they give others, and ask for each name once', () => {
    const memo = new PageMemo<string>();
    const resultOn = (a: string, b: string, c: string): readonly [result: string, found: boolean, asked: ReadonlyArray<string>] => {
      const { page, asked } = pageOf({ 'drawn A': a, 'drawn B': b, 'drawn C': c });
      const names = new NotedNames(page);
      const known = memo.find(names.valueOf);
      const result = known ?? compute(names);
      memo.keep(names.noted, result);
      return [result, known !== undefined, asked];
    };
    expect([
      resultOn('form', 'mask', 'image'),
      resultOn('form', 'mask', 'mask'),
      resultOn('form', 'image', 'image'),
      resultOn('image', 'image', 'mask'),
      resultOn('image', 'mask', 'mask'),
      resultOn('form', 'image', 'mask'),
    ]).toStrictEqual([
      ['B is a mask', false, ['drawn A', 'drawn B']],
      ['B is a mask', true, ['drawn A', 'drawn B']],
      ['B is no mask', false, ['drawn A', 'drawn B']],
      ['C is a mask', false, ['drawn A', 'drawn C']],
      ['C is a mask', true, ['drawn A', 'drawn C']],
      ['B is no mask', true, ['drawn A', 'drawn B']],
    ]);
  });

  it('serve every page where they depend on no name', () => {
    const memo = new PageMemo<string>();
    memo.keep(new Map(), 'kept');
    const { page, asked } = pageOf({});
    expect([memo.find(page.valueOf), asked]).toStrictEqual(['kept', []]);
  });
});

// ISO 32000-1:2008, 8.6.8, Table 74, and 8.9.7, Table 94: cs names a device space in full, and an inline image also by its abbreviation.
it.each([
  { space: 'DeviceRGB', operand: ['default-rgb'], inline: ['default-rgb'] },
  { space: 'RGB', operand: ['default-rgb', 'space RGB'], inline: ['default-rgb'] },
  { space: 'CMYK', operand: ['space CMYK'], inline: [] },
  { space: 'DeviceGray', operand: [], inline: [] },
  { space: 'Spot', operand: ['space Spot'], inline: ['image-space Spot'] },
])('the colour space $space takes $operand as an operand of cs and $inline in an inline image', ({ space, operand, inline }) => {
  const read = (ofOperand: boolean): ReadonlyArray<string> => spaceReads(pdfName(space), ofOperand).map(item => textOf(item));
  expect([read(true), read(false)]).toStrictEqual([operand, inline]);
});
