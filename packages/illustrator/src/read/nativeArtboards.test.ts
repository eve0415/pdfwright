import type { IllustratorDocument } from '../model/illustratorDocument.ts';

import { ParseError, ResourceLimitError, UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { artboardEntry, savedNative, savedPath, withArtboards } from '../testing/nativeBuilder.ts';
import { atOffset, edited, encoder, lastLine, offsetAfter, offsetOf, thrown } from '../testing/nativeEdits.ts';
import { date, document, geometry } from '../testing/nativeFixtures.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';
import { black, blackFill } from '../testing/savedArtwork.ts';

import { readNative } from './readNative.ts';

// Native data with `count` artboards in a row, 200 points apart.
const many = (count: number): Uint8Array =>
  withArtboards(
    savedNative([[]], date),
    Array.from({ length: count }, (_, index) => artboardEntry({ left: index * 200, bottom: 0, right: index * 200 + 100, top: 70 })),
    [0, 0, 100, 70],
  );

// An artboard entry with an array of one dictionary, closed by keyed lines, before its own closing line.
const nested = (lines: ReadonlyArray<string>): Array<string> => [
  ...lines.slice(0, -1),
  '%_/Array :',
  '%_/Dictionary :',
  '%_0 /Int (Placeholder) ,',
  '%_; (Inner) ,',
  '%_; (Outer) ,',
  ...lines.slice(-1),
];

// The second artboard's x is half a unit at native precision, so it rounds to zero. The binary difference rounds up at the same precision.
const besideOneAt30 = (right: number): Uint8Array =>
  withArtboards(
    savedNative([[]], date),
    [artboardEntry({ left: 0.3, bottom: 0, right: 100.3, top: 70 }), artboardEntry({ left: 0.30000000005, bottom: 0, right, top: 70 })],
    [0.3, 0, 100.3, 70],
  );

describe('several artboards', () => {
  // Three artboards whose order is neither by position nor by size, the second of them selected and in the cropmarks, so that coordinates measured from the first, from the selected one or from the cropmarks all differ.
  const front = { left: -40.5, bottom: 12.25, right: 59.5, top: 82.25 };
  const back = { left: 200.75, bottom: -150.5, right: 260.75, top: -110.5, name: 'Back', selected: true };
  const side = { left: -300, bottom: 300.125, right: -250, top: 330.125 };
  const three = (body: ReadonlyArray<string>, cropmarks: readonly [number, number, number, number] = [200.75, -150.5, 260.75, -110.5]): Uint8Array =>
    withArtboards(savedNative([body], date), [front, back, side].map(artboardEntry), cropmarks);
  const body = [
    ...blackFill,
    ...savedPath(
      [
        [-38.5, 15.25],
        [-18.5, 15.25],
        [-18.5, 35.25],
      ],
      ['f'],
    ),
    ...savedPath(
      [
        [202.75, -147.5],
        [222.75, -147.5],
        [222.75, -127.5],
      ],
      ['f'],
    ),
  ];

  it('reads every artboard in array order, each corner and every item measured from the first artboard', () => {
    const { document: read, nativeOrigin } = readNative(three(body), date);
    expect(read.artboards).toStrictEqual([
      { x: 0, y: 0, width: 100, height: 70 },
      { x: 241.25, y: -162.75, width: 60, height: 40, name: 'Back' },
      { x: -259.5, y: 287.875, width: 50, height: 30 },
    ]);
    expect(read.layers[0]?.items).toStrictEqual([
      {
        kind: 'path',
        locked: false,
        geometry: {
          subpaths: [
            {
              start: [2, 3],
              segments: [
                { kind: 'line', to: [22, 3], anchor: 'corner' },
                { kind: 'line', to: [22, 23], anchor: 'corner' },
              ],
              closed: true,
            },
          ],
          fillRule: 'nonzero',
        },
        fill: { paint: black, overprint: false },
      },
      // On the second artboard, still measured from the first: 202.75 + 40.5 and -147.5 - 12.25.
      {
        kind: 'path',
        locked: false,
        geometry: {
          subpaths: [
            {
              start: [243.25, -159.75],
              segments: [
                { kind: 'line', to: [263.25, -159.75], anchor: 'corner' },
                { kind: 'line', to: [263.25, -139.75], anchor: 'corner' },
              ],
              closed: true,
            },
          ],
          fillRule: 'nonzero',
        },
        fill: { paint: black, overprint: false },
      },
    ]);
    expect(nativeOrigin).toBeUndefined();
  });

  // The model's origin is the first artboard's lower-left corner, so the origin the reader names is that artboard's, wherever the cropmarks are.
  it.each([
    { case: 'at the native origin', first: { left: 0, bottom: 0, right: 100, top: 70 }, origin: 'artboard-bottom-left' },
    { case: 'below the native origin', first: { left: 0, bottom: -70, right: 100, top: 0 }, origin: 'artboard-top-left' },
    { case: 'away from the native origin', first: { left: 0.5, bottom: 0, right: 100.5, top: 70 }, origin: undefined },
  ] as const)('names the origin of a first artboard $case when the cropmarks are the second', ({ first, origin }) => {
    const bytes = withArtboards(savedNative([[]], date), [first, back].map(artboardEntry), [200.75, -150.5, 260.75, -110.5]);
    expect(readNative(bytes, date).nativeOrigin).toBe(origin);
  });

  it('reads the cropmarks when they are the first artboard as when they are another', () => {
    expect(readNative(three(body, [-40.5, 12.25, 59.5, 82.25]), date).document).toStrictEqual(readNative(three(body), date).document);
  });

  it.each([
    { case: 'match no artboard', cropmarks: [200.75, -150.5, 260.75, -110.25] },
    { case: 'take the edges of one artboard in another order', cropmarks: [200.75, -110.5, 260.75, -150.5] },
  ] as const)('refuses cropmarks that $case', ({ cropmarks }) => {
    const bytes = three(body, cropmarks);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '%AI3_Cropmarks'))));
  });

  // An entry that lacks or repeats a position point, or holds a dictionary of its own, places no artboard the reader can trust.
  const entry = artboardEntry(back);
  // Each refusal names the line it is at: the second entry's opening line, the second of its PositionPoint1 points, or the dictionary inside it.
  it.each([
    {
      case: 'no PositionPoint2',
      lines: entry.filter(line => !line.includes('PositionPoint2') && !line.startsWith('%_260.75')),
      at: (bytes: Uint8Array): number => offsetAfter(bytes, '%_; ,\r'),
    },
    {
      case: 'a second PositionPoint1',
      lines: [...entry.slice(0, 4), ...entry.slice(2, 4), ...entry.slice(4)],
      at: (bytes: Uint8Array): number => lastLine(bytes, '%_200.75 -110.5 /RealPointRelToROrigin\r'),
    },
    {
      case: 'a dictionary inside it',
      lines: [...entry.slice(0, 2), '%_/Dictionary :', '%_; ,', ...entry.slice(2)],
      at: (bytes: Uint8Array): number => lastLine(bytes, '%_/Dictionary :\r%_; ,'),
    },
  ])('refuses an artboard entry with $case', ({ lines, at }) => {
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(back), lines], [200.75, -150.5, 260.75, -110.5]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(at(bytes))));
  });

  // A structure inside an entry, closed by a keyed line, would otherwise end the walk early and leave artboards out unreported.
  it.each([
    { case: 'the second', at: 1 },
    { case: 'the first', at: 0 },
  ])('refuses an array closed by keyed lines inside $case artboard entry', ({ at }) => {
    const entries = [artboardEntry(front), artboardEntry(back)].map((lines, index) => (index === at ? nested(lines) : lines));
    const bytes = withArtboards(savedNative([body], date), entries, [-40.5, 12.25, 59.5, 82.25]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '%_/Array :\r%_/Dictionary :\r%_0 /Int (Placeholder)'))));
  });

  // An array end line that names ArtboardArray in any other way is refused at that line, and position points with no artboard array around them at the first of them, so no artboard is left out.
  it.each([
    { end: '%_; (ArtboardArray) , ', at: '%_; (ArtboardArray) , ' },
    { end: '%_;  (ArtboardArray) ,', at: '%_;  (ArtboardArray) ,' },
    { end: '%_; (Artboards) ,', at: '%_ (PositionPoint1) ,' },
  ])('refuses artboard entries whose array ends with $end', ({ end, at }) => {
    const bytes = edited(three(body), '%_; (ArtboardArray) ,\r', `${end}\r`);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, at))));
  });

  // Each edge is compared at native precision, so an entry written with an eleventh fractional digit is still the cropmarks' artboard.
  it('compares the cropmarks with an artboard one unit in the eleventh fractional digit wider at native precision', () => {
    const bytes = withArtboards(
      savedNative([[]], date),
      [artboardEntry({ left: 0, bottom: 0, right: 100.00000000001, top: 70 }), artboardEntry(back)],
      [0, 0, 100, 70],
    );
    expect(readNative(bytes, date).document.artboards[0]).toStrictEqual({ x: 0, y: 0, width: 100, height: 70 });
  });

  it('refuses cropmarks one unit in the tenth fractional digit narrower than every artboard', () => {
    const bytes = withArtboards(
      savedNative([[]], date),
      [artboardEntry({ left: 0, bottom: 0, right: 100.0000000001, top: 70 }), artboardEntry(back)],
      [0, 0, 100, 70],
    );
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  it.each([1e15, 999_999_999_999_999.9])('refuses a cropmark outside native precision at its offset (%s)', left => {
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(front), artboardEntry(back)], [left, 0, left + 100, 70]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '%AI3_Cropmarks:') });
  });

  it('refuses an artboard edge outside native precision at the artboard offset', () => {
    const outside = { left: -1e15, bottom: 0, right: -1e15 + 100, top: 70 };
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(outside), artboardEntry(back)], [200.75, -150.5, 260.75, -110.5]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '%_/Dictionary :\r%_0 /Bool (IsArtboardSelected) ,\r%_-1000000000000000 70') });
  });

  it('reads a 15-digit artboard width and refuses a 16-digit width at the artboard offset', () => {
    expect(readNative(besideOneAt30(999_999_999_999_999), date).document.artboards).toStrictEqual([
      { x: 0, y: 0, width: 100, height: 70 },
      { x: 0, y: 0, width: 999_999_999_999_999, height: 70 },
    ]);
    const bytes = besideOneAt30(1_000_000_000_000_000);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '%_/Dictionary :\r%_0 /Bool (IsArtboardSelected) ,\r%_0.30000000005 70') });
  });

  it('refuses a path coordinate that rounds outside native precision at the path offset', () => {
    const path = '999999999999999.9 0 m';
    const bytes = withArtboards(
      savedNative([[...blackFill, path, '20 0 L', '20 20 L', 'f']], date),
      [artboardEntry({ left: 0, bottom: 0, right: 100, top: 70 }), artboardEntry(back)],
      [0, 0, 100, 70],
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, path) });
  });

  it.each([
    { case: 'right edge at its left edge', box: { ...back, right: 200.75 } },
    { case: 'top edge below its bottom edge', box: { ...back, top: -151 } },
  ])('refuses an artboard whose $case', ({ box }) => {
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(front), artboardEntry(box)], [-40.5, 12.25, 59.5, 82.25]);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  // An artboard section the reader cannot parse exactly is refused, never read around, so no artboard is left out and no cropmarks stand in for an array.
  const backLines = artboardEntry(back);
  const otherArray = ['%_/Array :', ...backLines].map(line => `${line}\r`).join('');
  it.each([
    { case: 'document data whose end line has a trailing space', edit: ['%AI9_EndDocumentData\r', '%AI9_EndDocumentData \r'] },
    { case: 'document data without its end line', edit: ['%AI9_EndDocumentData\r', ''] },
    { case: 'a point key after a tab', edit: ['%_ (PositionPoint1) ,\r', '%_\t(PositionPoint1) ,\r'] },
    { case: 'a point line with a tab before its kind', edit: ['82.25 /RealPointRelToROrigin\r', '82.25\t/RealPointRelToROrigin\r'] },
    {
      case: 'a second artboard array whose end line has a trailing space',
      edit: ['%_; (ArtboardArray) ,\r', `%_; (ArtboardArray) ,\r${otherArray}%_; (ArtboardArray) , \r`],
    },
    { case: 'a second artboard array', edit: ['%_; (ArtboardArray) ,\r', `%_; (ArtboardArray) ,\r${otherArray}%_; (ArtboardArray) ,\r`] },
    {
      case: 'the artboard array inside another dictionary',
      edit: ['%_/Array :\r%_/Dictionary :\r%_0 /Bool', '%_/Dictionary :\r%_/Array :\r%_/Dictionary :\r%_0 /Bool'],
      also: ['%_; (ArtboardArray) ,\r', '%_; (ArtboardArray) ,\r%_; (Placeholder) ,\r'],
    },
    { case: 'a Name key after a tab', edit: ['(Back) /UnicodeString (Name) ,', '(Back) /UnicodeString\t(Name) ,'] },
    { case: 'a second Name', edit: ['%_(Back) /UnicodeString (Name) ,\r', '%_(Back) /UnicodeString (Name) ,\r%_(Wrong) /UnicodeString (Name) ,\r'] },
    {
      case: 'a default-name flag that contradicts itself',
      edit: ['%_0 /Bool (IsArtboardDefaultName) ,\r', '%_0 /Bool (IsArtboardDefaultName) ,\r%_1 /Bool (IsArtboardDefaultName) ,\r'],
    },
    { case: 'no Name and a default-name flag of 0', edit: ['%_(Back) /UnicodeString (Name) ,\r', ''] },
    { case: 'no default-name flag', edit: ['%_0 /Bool (IsArtboardDefaultName) ,\r', ''] },
  ])('refuses $case', ({ edit, also }) => {
    const [needle, replacement] = edit;
    const once = edited(three(body), needle ?? '', replacement ?? '');
    const bytes = also === undefined ? once : edited(once, also[0] ?? '', also[1] ?? '');
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    }
  });

  it('refuses an artboard array with no artboard', () => {
    const bytes = withArtboards(savedNative([[]], date), [], [0, 0, 100, 70]);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  describe('count', () => {
    // The entries are counted before any of them is read, so the 1001st is refused for the count whatever it holds.
    it('refuses 1001 artboards whose last holds a dictionary of its own with ResourceLimitError', () => {
      const entries = Array.from({ length: 1001 }, (_, index) => artboardEntry({ left: index * 200, bottom: 0, right: index * 200 + 100, top: 70 }));
      const last = entries[1000] ?? [];
      entries[1000] = [...last.slice(0, -1), '%_/Dictionary :', '%_0 /Int (Placeholder) ,', '%_; ,', ...last.slice(-1)];
      const error = thrown(() => readNative(withArtboards(savedNative([[]], date), entries, [0, 0, 100, 70]), date));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ illustratorReason: 'native-artboard-count' });
    });

    it('reads 1000 artboards', () => {
      const read = readNative(many(1000), date).document.artboards;
      expect(read).toHaveLength(1000);
      expect(read[999]).toStrictEqual({ x: 199_800, y: 0, width: 100, height: 70 });
    });

    it('refuses 1001 artboards with ResourceLimitError', () => {
      const error = thrown(() => readNative(many(1001), date));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ illustratorReason: 'native-artboard-count' });
    });
  });
});

// A bleed line written in another way, or twice, would leave a bleed side read as 0 unreported.
describe('bleed', () => {
  const bled = writeNative({ ...document, layers: [] }).bytes;
  it.each([
    { case: 'after a tab', replacement: '%_3\t/Real (BleedLeftValue) ,\r' },
    { case: 'twice', replacement: '%_3 /Real (BleedLeftValue) ,\r%_4 /Real (BleedLeftValue) ,\r' },
  ])('refuses a bleed line written $case', ({ replacement }) => {
    const bytes = edited(bled, '%_3 /Real (BleedLeftValue) ,\r', replacement);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  it('reads the bleed it wrote', () => {
    expect(readNative(bled, date).document.bleed).toStrictEqual({ left: 3, right: 3, top: 3, bottom: 3 });
  });
});

// With one artboard the cropmarks place it and give the native origin, as they did when the model held one artboard; the entry's position points are checked but place nothing.
describe('one artboard', () => {
  it('measures from the cropmarks when the entry is a little to the right of them', () => {
    const bytes = withArtboards(
      savedNative(
        [
          [
            ...blackFill,
            ...savedPath(
              [
                [6e-11, 3],
                [20, 3],
                [20, 20],
              ],
              ['f'],
            ),
          ],
        ],
        date,
      ),
      [artboardEntry({ left: 4e-11, bottom: 0, right: 100, top: 70 })],
      [0, 0, 100, 70],
    );
    const read = readNative(bytes, date);
    expect(read.document.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
    expect(read.document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [1e-10, 3]);
    expect(read.nativeOrigin).toBe('artboard-bottom-left');
  });

  it('measures from the cropmarks when the entry is elsewhere', () => {
    const bytes = edited(
      savedNative(
        [
          [
            ...blackFill,
            ...savedPath(
              [
                [12, 23],
                [32, 23],
                [32, 43],
              ],
              ['f'],
            ),
          ],
        ],
        date,
      ),
      '%AI3_Cropmarks: 0 0 100 70',
      '%AI3_Cropmarks: 10 20 110 90',
    );
    const read = readNative(bytes, date);
    expect(read.document.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
    expect(read.document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [2, 3]);
    expect(read.nativeOrigin).toBeUndefined();
  });
});

// Native data with one artboard named A.
const singleArtboard = (): Uint8Array =>
  withArtboards(savedNative([[]], date), [artboardEntry({ left: 0, bottom: 0, right: 100, top: 70, name: 'A' })], [0, 0, 100, 70]);

// Artboard data in the document data but outside its artboard array would be an artboard left out, so it is refused.
describe('artboard data outside the artboard array', () => {
  const stray = artboardEntry({ left: 200, bottom: 0, right: 300, top: 70, name: 'B' })
    .map(line => `${line}\r`)
    .join('');
  it.each([
    { case: 'a dictionary after the array', needle: '%_; (ArtboardArray) ,\r', replacement: `%_; (ArtboardArray) ,\r${stray}` },
    { case: 'a dictionary before the array', needle: '%_/Array :\r%_/Dictionary :\r%_0 /Bool', replacement: `${stray}%_/Array :\r%_/Dictionary :\r%_0 /Bool` },
    {
      case: 'a position point after the array',
      needle: '%_; (ArtboardArray) ,\r',
      replacement: '%_; (ArtboardArray) ,\r%_400 70 /RealPointRelToROrigin\r%_ (PositionPoint1) ,\r',
    },
  ])('refuses $case', ({ needle, replacement }) => {
    const bytes = edited(singleArtboard(), needle, replacement);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });
});

const named = (changes: Partial<IllustratorDocument>, layerName = 'Art'): IllustratorDocument => ({
  artboards: [{ width: 100, height: 70, name: 'Board' }],
  bleed: 3,
  layers: [
    {
      name: layerName,
      items: [{ kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: { name: 'Spot', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } } } } }],
    },
  ],
  lastModified: date,
  ...changes,
});

// A name that spells a key the artboard section uses is text, not that key, so the writer's output reads back.
describe('names that spell artboard keys', () => {
  it.each([
    { case: 'an artboard named BleedLeftValue', model: named({ artboards: [{ width: 100, height: 70, name: 'BleedLeftValue' }] }) },
    { case: 'an artboard named ArtboardArray', model: named({ artboards: [{ width: 100, height: 70, name: 'ArtboardArray' }] }) },
    { case: 'a layer named BleedLeftValue', model: named({}, 'BleedLeftValue') },
    { case: 'a layer named PositionPoint1', model: named({}, 'PositionPoint1') },
    { case: 'a title BleedTopValue', model: named({ title: 'BleedTopValue' }) },
    {
      case: 'a spot named BleedRightValue',
      model: named({
        layers: [
          {
            name: 'Art',
            items: [
              {
                kind: 'path',
                geometry,
                fill: { paint: { kind: 'spot', spot: { name: 'BleedRightValue', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } } } },
              },
            ],
          },
        ],
      }),
    },
  ])('reads back the writer output for $case', ({ model }) => {
    expect(readNative(writeNative(model).bytes, date).document).toStrictEqual(normalizeModel(model));
  });

  it('reads a layer named PositionPoint1 in native data without document data', () => {
    const text = new TextDecoder().decode(writeNative(named({}, 'PositionPoint1')).bytes);
    const start = text.indexOf('%AI9_BeginDocumentData\r');
    const end = text.indexOf('%AI9_EndDocumentData\r') + '%AI9_EndDocumentData\r'.length;
    const bytes = encoder.encode(`${text.slice(0, start)}${text.slice(end)}`);
    expect(readNative(bytes, date).document.layers.map(layer => layer.name)).toStrictEqual(['PositionPoint1']);
  });
});
