import type { IllustratorDocument } from '../model/illustratorDocument.ts';

import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { edited } from '../testing/nativeEdits.ts';
import { date, designLb, document, nativeBytes } from '../testing/nativeFixtures.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';

import { readNative } from './readNative.ts';

describe('layer printing', () => {
  const hiddenLb = '0 1 1 1 0 0 0 0 79 128 255 0 50 0 Lb';
  const normalized = normalizeModel(document);
  const withPrinting = (hidden: boolean, design: boolean): IllustratorDocument<Uint8Array> => ({
    ...normalized,
    layers: normalized.layers.map((layer, index) => ({ ...layer, printable: index === 0 ? hidden : design })),
  });

  it.each([
    { case: 'a shown layer whose fourth field is 1', needle: designLb, replacement: designLb, expected: withPrinting(true, true) },
    {
      case: 'a shown layer whose fourth field is 0',
      needle: designLb,
      replacement: '1 1 1 0 0 0 1 1 255 79 79 0 50 0 Lb',
      expected: withPrinting(true, false),
    },
    // A file from another writer may mark a hidden layer as not printing, which this writer never does.
    {
      case: 'a hidden layer whose fourth field is 0',
      needle: hiddenLb,
      replacement: '0 1 1 0 0 0 0 0 79 128 255 0 50 0 Lb',
      expected: withPrinting(false, true),
    },
  ])('reads $case', ({ needle, replacement, expected }) => {
    const read = readNative(edited(nativeBytes, needle, replacement), date, 'refuse');
    expect(read.document).toStrictEqual(expected);
    expect(read.skipped).toStrictEqual([]);
  });

  it('reads back whether each layer prints, keeping a hidden layer printing', () => {
    const states = [
      { name: 'Shown printing', printable: true },
      { name: 'Shown not printing', printable: false, locked: true },
      { name: 'Hidden printing', visible: false, printable: true },
      { name: 'Hidden not printing', visible: false, printable: false },
    ] as const;
    const model: IllustratorDocument = { ...document, layers: states.map(state => ({ ...state, items: [] })) };
    const read = readNative(writeNative(model).bytes, date, 'refuse');
    // A hidden layer's native copy always records it as printing, so the last layer reads back printing.
    expect(read.document.layers.map(layer => [layer.name, layer.visible, layer.printable])).toStrictEqual([
      ['Shown printing', true, true],
      ['Shown not printing', true, false],
      ['Hidden printing', false, true],
      ['Hidden not printing', false, true],
    ]);
    expect(read.document).toStrictEqual(normalizeModel(model));
  });
});

describe('grammar of files saved by Illustrator', () => {
  it('reads an empty hidden layer that ends after 1 Xw', () => {
    expect(readNative(edited(nativeBytes, '1 Xw\r0 Xw\r', '1 Xw\r'), date).document).toStrictEqual(normalizeModel(document));
  });
});
