import type { Artboard, Bleed, IllustratorDocument } from '../model/illustratorDocument.ts';
import type { NativeOrigin } from './nativeOrigin.ts';

import { InvalidArgumentError, mm, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { createNativeWriter } from './nativeWriter.ts';
import { writeDocumentData } from './writeDocumentData.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 0, minute: 0, second: 0, offset: 'Z' });
const uuid = 'd1407a68-df67-3fd7-9ab1-e274337d49bd';

// The artboard with the document's bleed beside it, as one value.
const render = ({ bleed, ...artboard }: Artboard & { readonly bleed?: Bleed }, nativeOrigin?: NativeOrigin): string => {
  const document: IllustratorDocument =
    bleed === undefined ? { artboards: [artboard], layers: [], lastModified: date } : { artboards: [artboard], bleed, layers: [], lastModified: date };
  const writer = createNativeWriter();
  writeDocumentData(writer, document, nativeOrigin === undefined ? { artboardUuids: [uuid] } : { artboardUuids: [uuid], nativeOrigin });
  return new TextDecoder().decode(writer.finish());
};

const bleedLines = (text: string): Array<string> => text.split('\r').filter(line => /Bleed\w+Value/u.test(line));

describe('native document data', () => {
  it('declares the artboard, ruler origin, bleed and the UUID it is given', () => {
    const text = render({ width: 100, height: 70, bleed: { top: 3, right: 2, bottom: 1, left: 4 } });
    expect(text).toContain('%_0 70 /RealPointRelToROrigin\r%_ (PositionPoint1) ,\r%_100 0 /RealPointRelToROrigin\r');
    expect(text).toContain('%_8141 8156 /RealPoint\r%_ (RulerOrigin) ,\r');
    expect(text).toContain(`%_(${uuid}) /String (ArtboardUUID) ,\r`);
    expect(text).toContain('%_4 /Real (BleedLeftValue) ,\r%_2 /Real (BleedRightValue) ,\r%_3 /Real (BleedTopValue) ,\r%_1 /Real (BleedBottomValue) ,\r');
    expect(text).toMatch(/%_; \/Recorded ,\r%_;\r%AI9_EndDocumentData\r$/u);
  });

  it('places the artboard below a top-left ruler origin without flooring it', () => {
    const text = render({ width: 100, height: 70 }, 'artboard-top-left');
    expect(text).toContain('%_0 0 /RealPointRelToROrigin\r%_ (PositionPoint1) ,\r%_100 -70 /RealPointRelToROrigin\r%_ (PositionPoint2) ,\r');
    expect(text).toContain('%_8141.5 8226.5 /RealPoint\r%_ (RulerOrigin) ,\r');
  });

  it.each([
    ['no bleed', undefined, []],
    ['a zero bleed', 0, []],
    ['a zero exact bleed', mm(0), []],
    ['a uniform bleed', 3, ['3', '3', '3', '3']],
    ['a uniform exact bleed', mm(3), ['8.5039370079', '8.5039370079', '8.5039370079', '8.5039370079']],
    ['a bleed on the left only', { top: 0, right: 0, bottom: 0, left: 0.5 }, ['0.5', '0', '0', '0']],
    ['a bleed on the right only', { top: 0, right: 0.5, bottom: 0, left: 0 }, ['0', '0.5', '0', '0']],
    ['a bleed on the top only', { top: 0.5, right: 0, bottom: 0, left: 0 }, ['0', '0', '0.5', '0']],
    ['a bleed on the bottom only', { top: 0, right: 0, bottom: 0.5, left: 0 }, ['0', '0', '0', '0.5']],
  ] as const)('writes the bleed keys for %s', (_name, bleed, values) => {
    const text = render(bleed === undefined ? { width: 100, height: 70 } : { width: 100, height: 70, bleed });
    const keys = ['BleedLeftValue', 'BleedRightValue', 'BleedTopValue', 'BleedBottomValue'];
    expect(bleedLines(text)).toStrictEqual(values.map((value, index) => `%_${value} /Real (${keys[index] ?? ''}) ,`));
  });

  it.each([
    ['an unnamed artboard as the default name', undefined, '%_1 /Bool (IsArtboardDefaultName) ,\r', '%_(Artboard 1) /UnicodeString (Name) ,\r'],
    ['a named artboard by its name', 'Cover', '%_0 /Bool (IsArtboardDefaultName) ,\r', '%_(Cover) /UnicodeString (Name) ,\r'],
  ] as const)('writes %s', (_name, name, flag, nameLine) => {
    const text = render(name === undefined ? { width: 100, height: 70 } : { width: 100, height: 70, name });
    expect(text).toContain(flag);
    expect(text).toContain(nameLine);
  });
});

// Three artboards of different sizes, the second below and right of the first and the third above and left of it, so that each entry's corners, ruler origin, name and identifier tell it from the others; the second keeps its default name, which carries its number.
const artboards: ReadonlyArray<Artboard> = [
  { width: 100, height: 70, name: 'Front' },
  { x: 150, y: -40, width: 60, height: 50 },
  { x: -120, y: 90, width: 80, height: 30, name: '裏面 ③' },
];
const renderAll = (nativeOrigin?: NativeOrigin): string => {
  const writer = createNativeWriter();
  const uuids = ['00000000-0000-3000-8000-000000000001', '00000000-0000-3000-8000-000000000002', '00000000-0000-3000-8000-000000000003'];
  writeDocumentData(
    writer,
    { artboards, layers: [], lastModified: date },
    nativeOrigin === undefined ? { artboardUuids: uuids } : { artboardUuids: uuids, nativeOrigin },
  );
  return new TextDecoder().decode(writer.finish());
};
const entry = (selected: 0 | 1, defaultName: 0 | 1, topLeft: string, bottomRight: string, name: string, ruler: string, uuid: number): Array<string> => [
  '%_/Dictionary :',
  `%_${String(selected)} /Bool (IsArtboardSelected) ,`,
  `%_${String(defaultName)} /Bool (IsArtboardDefaultName) ,`,
  '%_0 /Bool (IsArtboardLocked) ,',
  '%_/FillStyle : 0 1 0 0 0 Xy',
  '%_0 J 0 j 1 w 10 M []0 d',
  '%_0 XR',
  '%_0 0 Xd',
  '%_/Def ; ',
  '%_ (EachArtboardColor) ,',
  `%_${topLeft} /RealPointRelToROrigin`,
  '%_ (PositionPoint1) ,',
  `%_${bottomRight} /RealPointRelToROrigin`,
  '%_ (PositionPoint2) ,',
  '%_1 /Real (PAR) ,',
  `%_(${name}) /UnicodeString (Name) ,`,
  '%_0 /Int (DisplayMark) ,',
  `%_${ruler} /RealPoint`,
  '%_ (RulerOrigin) ,',
  `%_(00000000-0000-3000-8000-00000000000${String(uuid)}) /String (ArtboardUUID) ,`,
  '%_; ,',
];
// The artboard array alone, from its opening line through its closing one.
const artboardArray = (text: string): Array<string> => {
  const lines = text.split('\r');
  return lines.slice(lines.indexOf('%_/Array :'), lines.indexOf('%_; (ArtboardArray) ,') + 1);
};

describe('native document data of several artboards', () => {
  // Under the default origin native coordinates are the model's: each entry's upper-left and lower-right corners are (x, y + h) and (x + w, y), the first ruler origin is (⌊8191.5 − 100/2⌋, ⌊8191.5 − 70/2⌋), and each later one lies x right of it and as far below it as its top edge, y + h, lies below the first's at 70.
  it('writes one entry for each artboard, the first alone selected', () => {
    expect(artboardArray(renderAll())).toStrictEqual([
      '%_/Array :',
      ...entry(1, 0, '0 70', '100 0', 'Front', '8141 8156', 1),
      ...entry(0, 1, '150 10', '210 -40', 'Artboard 2', '8291 8216', 2),
      ...entry(0, 0, '-120 120', '-40 90', '裏面 ③', '8021 8106', 3),
      '%_; (ArtboardArray) ,',
    ]);
    expect(renderAll()).toContain('%_; (ArtboardArray) ,\r%_0 /Int (CropAreaActive) ,\r');
  });

  // Under the top-left origin every native y is moved down by the first artboard's height, 70, not by each artboard's own, and the ruler origins are offset as under the default origin from the first's, (8191.5 − 100/2, 8191.5 + 70/2).
  it('measures every entry from the first artboard under the top-left origin', () => {
    expect(artboardArray(renderAll('artboard-top-left'))).toStrictEqual([
      '%_/Array :',
      ...entry(1, 0, '0 0', '100 -70', 'Front', '8141.5 8226.5', 1),
      ...entry(0, 1, '150 -60', '210 -110', 'Artboard 2', '8291.5 8286.5', 2),
      ...entry(0, 0, '-120 50', '-40 20', '裏面 ③', '8021.5 8176.5', 3),
      '%_; (ArtboardArray) ,',
    ]);
  });

  // 8191.5 + 1928 mm / 2, whose sum with the height would lose its last digit before the height is taken away again.
  it('writes the ruler origin of a first artboard 1928 mm high under the top-left origin from its size alone', () => {
    const height = mm(1928);
    const writer = createNativeWriter();
    writeDocumentData(
      writer,
      { artboards: [{ width: 100, height }], layers: [], lastModified: date },
      { artboardUuids: ['00000000-0000-3000-8000-000000000001'], nativeOrigin: 'artboard-top-left' },
    );
    expect(new TextDecoder().decode(writer.finish())).toContain('%_8141.5 10924.0984251969 /RealPoint\r%_ (RulerOrigin) ,\r');
  });

  // The three artboards take exactly three identifiers, so two and four are each refused.
  it.each([2, 4])('refuses %i identifiers for three artboards', count => {
    const uuids = Array.from({ length: count }, (_value, index) => `00000000-0000-3000-8000-00000000000${String(index + 1)}`);
    const write = (): void => {
      writeDocumentData(createNativeWriter(), { artboards, layers: [], lastModified: date }, { artboardUuids: uuids });
    };
    expect(write).toThrow(InvalidArgumentError);
    expect(write).toThrow(expect.objectContaining({ argument: 'options.artboardUuids' }));
  });
});
