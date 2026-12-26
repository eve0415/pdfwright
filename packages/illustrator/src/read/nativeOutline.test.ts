import { ResourceLimitError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { outlineNative } from './nativeOutline.ts';
import { tokenizeNative } from './nativeTokenizer.ts';
import { NativeWork, unboundedWork } from './nativeWork.ts';

const encoder = new TextEncoder();
const bytesOf = (...lines: ReadonlyArray<string>): Uint8Array => encoder.encode(lines.map(line => `${line}\r`).join(''));
const outline = (...lines: ReadonlyArray<string>) => outlineNative(bytesOf(...lines), unboundedWork());
// The offset of the line at `index`.
const at = (lines: ReadonlyArray<string>, index: number): number => bytesOf(...lines.slice(0, index)).length;

const work = (maxProcessedBytes: number) => new NativeWork({ maxProcessedBytes, maxHeldBytes: Number.POSITIVE_INFINITY, stop: undefined });

describe('native outline', () => {
  it('finds each top-level layer from its first line past the line that closes it', () => {
    const lines = ['%%EndSetup', '%AI5_BeginLayer', 'a', '%AI5_BeginLayer', '%AI5_EndLayer--', '%', '%AI5_BeginLayer', '%AI5_EndLayer--', '%AI5_EndLayer--'];
    const { layers, openLayer, outsideLayers } = outline(...lines);
    expect(layers).toStrictEqual([
      { start: at(lines, 1), end: at(lines, 5) },
      { start: at(lines, 6), end: at(lines, 8) },
    ]);
    expect([openLayer, outsideLayers]).toStrictEqual([undefined, undefined]);
  });

  it('gives the offset of a layer that no line closes', () => {
    const lines = ['%AI5_BeginLayer', '%AI5_EndLayer--', '0 A', '%AI5_BeginLayer', '0 A'];
    expect(outline(...lines).openLayer).toBe(at(lines, 3));
  });

  it('gives the first record between %%EndSetup and %%PageTrailer that is neither a comment nor in a layer', () => {
    const lines = ['a', '%%EndSetup', '%', '%AI5_BeginLayer', 'b', '%AI5_EndLayer--', 'c', 'd', '%%PageTrailer', 'e'];
    expect(outline(...lines)).toMatchObject({ setupEnd: at(lines, 1), outsideLayers: at(lines, 6) });
    expect(outline(...lines.filter(line => line !== 'c' && line !== 'd')).outsideLayers).toBeUndefined();
  });

  it('keeps the header through %%EndComments, the last value of a repeated key at its offset', () => {
    const lines = ['%%Title: (a)', '%AI5_FileFormat 14.0', '%%Title:  (b:c)', ': d', '%%EndComments', '%%Title: (e)'];
    expect(outline(...lines).header).toStrictEqual(
      new Map([
        ['%%Title', { text: '(b:c)', offset: at(lines, 2) }],
        ['%AI5_FileFormat', { text: '14.0', offset: at(lines, 1) }],
      ]),
    );
  });

  it('finds the gradient definitions of the first setup section and the markers of every one', () => {
    const lines = [
      '%AI5_BeginGradient: (Before)',
      '%%BeginSetup',
      '%AI5_BeginGradient: (One)',
      '%AI5_BeginGradient: (Two)',
      String.raw`%AI5_BeginGradient: (\124wo)`,
      '%AI9_BeginFoo 1',
      '%%EndSetup',
      '%%BeginSetup',
      '%AI5_BeginGradient: (After)',
      '%AI9_BeginBar',
      '%%EndSetup',
      '%AI9_BeginBaz',
    ];
    const { gradients, setupMarkers } = outline(...lines);
    expect(gradients).toStrictEqual(
      new Map<string, number | 'several'>([
        ['One', at(lines, 2)],
        ['Two', 'several'],
      ]),
    );
    expect([...setupMarkers]).toStrictEqual(['%AI5_BeginGradient:', '%AI9_BeginFoo', '%AI9_BeginBar']);
  });

  // The keys are lines of a layer, which are decoded only when they can end in a comma, spaced however they are.
  it('finds the lines that name an artboard key or a bleed side wherever they stand', () => {
    const lines = [
      '%%EndComments',
      '%AI5_BeginLayer',
      '(PositionPoint1) , 1',
      'x (PositionPoint2)\t,\u00a0',
      '%AI5_EndLayer--',
      '%AI9_BeginDocumentData',
      '%_; (ArtboardArray) ,',
      '%_(A) /UnicodeString (Name) ,',
      '%_(B) /UnicodeString (Name) ,',
      '%_1 /Real (BleedTopValue) ,',
      '%_2 /Real (BleedTopValue) ,',
      '%_3 /Real (BleedTopValue) ,',
      '%AI9_EndDocumentData x',
      '%AI9_EndDocumentData',
    ];
    const line = (index: number) => ({ text: lines[index], offset: at(lines, index) });
    expect(outline(...lines).artboards).toStrictEqual({
      firstKey: at(lines, 3),
      namesArray: true,
      documentData: { offset: at(lines, 5), start: at(lines, 6), end: line(12), repeated: false },
      firstName: line(7),
      defaultName: false,
      bleed: new Map([['Top', [line(9), line(10)]]]),
    });
  });

  // Every record is charged its bytes and 16 more once, so a scan that went back to the start for a layer would pass the limit.
  it('reads each line of native data of many layers once', () => {
    const lines = ['%%EndSetup', ...Array.from({ length: 64 }, () => ['%AI5_BeginLayer', '0 A', '%AI5_EndLayer--']).flat()];
    const native = bytesOf(...lines);
    const charge = native.length + 16 * tokenizeNative(native).length;
    expect(outlineNative(native, work(charge)).layers).toHaveLength(64);
    const over = () => outlineNative(native, work(charge - 1));
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});
