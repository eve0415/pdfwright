import type { LinearGradient, PathItem, Subpath } from '../model/illustratorDocument.ts';

import { ParseError, UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it, vi } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';
import { encoder, lineStart, startOf, thrown } from '../testing/nativeEdits.ts';
import { date, geometry, gold, rampStops, shadedModel, shadedPath, shadedText, sky, yellowPath } from '../testing/nativeFixtures.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';

import { readNative } from './readNative.ts';

const [square] = geometry.subpaths;

const lineOf = (text: string, pattern: RegExp): string => {
  const line = pattern.exec(text)?.[0];
  if (line === undefined) {
    throw new Error(`fixture text has no line matching ${String(pattern)}`);
  }
  return line;
};
const bgLine = lineOf(shadedText, /^1 \(Ramp\) [^\r]* Bg$/mu);
const xmLine = lineOf(shadedText, /^[^\r]* Xm$/mu);
// A token moved by one unit of its last written digit.
const nudged = (token: string): string => formatNativeNumber(Number(token) + 1e-10);
const withToken = (line: string, index: number, token: string): string => line.split(' ').with(index, token).join(' ');
// The native byte at which each mode refuses the text as unsupported, or what else it does.
const refusals = (text: string): ReadonlyArray<number | string> =>
  (['skip', 'refuse'] as const).map(mode => {
    const error = thrown(() => readNative(encoder.encode(text), date, mode));
    const at = error instanceof UnsupportedFeatureError ? /native byte (\d+)\b/u.exec(error.message)?.[1] : undefined;
    return at === undefined ? `not refused as unsupported: ${String(error)}` : Number(at);
  });
// The offset of the line of the text that holds `needle`, once for each mode.
const atLine = (text: string, needle: string): ReadonlyArray<number> => {
  const offset = lineStart(encoder.encode(text), needle);
  return [offset, offset];
};
const replaced = (text: string, needle: string, replacement: string): string => {
  if (!text.includes(needle)) {
    throw new Error(`fixture text is missing ${JSON.stringify(needle)}`);
  }
  return text.replace(needle, replacement);
};
// The stop lines of the Ramp definition and their twins, from the end of the ramp back.
const skyStop = '0.8 0.3 0 0 (Sky) 0 3 1 6 50 100 %_BS';
const skyTwin = '%_0.8 0.3 0 0 0.2 0.6 1 (Sky) 0 1 4 1 6 50 100 Bs';
const goldStop = '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 70 40 %_BS';
const cyanStop = '1 0 0 0 1 1 6 30 0 %_BS';
// A stop line followed by the twin that repeats it.
const withTwin = (line: string): string => `${line}\r%_${line.slice(0, -' %_BS'.length)} Bs`;
const rampDefinition = `%AI5_BeginGradient: (Ramp)\r(Ramp) 0 3 Bd\r[\r${skyStop}\r${skyTwin}\r${withTwin(goldStop)}\r${withTwin(cyanStop)}\rBD\r%AI5_EndGradient\r`;
// The stops of the first path's gradient as read from `text`.
const readStops = (text: string): LinearGradient['stops'] | undefined => {
  const item = readNative(encoder.encode(text), date).document.layers[0]?.items[0];
  return item?.kind === 'path' && item.fill?.paint.kind === 'gradient' ? item.fill.paint.gradient.stops : undefined;
};

// A box `width` wide under a ramp along x extends `width` along it.
const narrowBox = (width: number): Subpath => ({
  start: [0, 0],
  segments: [
    { kind: 'line', to: [width, 0] },
    { kind: 'line', to: [width, 10] },
    { kind: 'line', to: [0, 10] },
  ],
});
const acrossBox: LinearGradient = { shape: { kind: 'linear', start: [0, 5], end: [10, 5] }, stops: rampStops, name: 'Ramp' };

// The entries of every map and set the read makes, for layers that each hold paths filled with one gradient of spot stops.
const entriesFor = ({ stops: count, layers, paths }: { readonly stops: number; readonly layers: number; readonly paths: number }): number => {
  const stops = Array.from({ length: count }, (_, index) => ({
    offset: index / 100,
    ...(index === count - 1 ? null : { midpoint: 0.5 }),
    color: { kind: 'spot', spot: { ...gold, name: `Gold ${String(index)}` } } as const,
  }));
  const items = Array.from({ length: paths }, () => shadedPath([1, 2], [9, 7], stops));
  const model = { ...shadedModel(), layers: Array.from({ length: layers }, (_, index) => ({ name: `Layer ${String(index)}`, items })) };
  const bytes = writeNative(model).bytes;
  const set = vi.spyOn(Map.prototype, 'set');
  const add = vi.spyOn(Set.prototype, 'add');
  const read = readNative(bytes, date);
  const entries = set.mock.calls.length + add.mock.calls.length;
  set.mockRestore();
  add.mockRestore();
  expect(read.document).toStrictEqual(normalizeModel(model));
  return entries;
};

describe('gradient fills', () => {
  it('reads the written form back as the model and reports no unknown block once every definition is used', () => {
    const model = shadedModel(shadedPath([1, 2], [9, 7]), shadedPath([10, 0], [0, 10]), yellowPath);
    const read = readNative(writeNative(model).bytes, date);
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(read.unknownBlocks).toStrictEqual([]);
    const fill = read.document.layers[0]?.items[0];
    expect(fill?.kind === 'path' ? fill.fill : undefined).toStrictEqual({
      paint: {
        kind: 'gradient',
        gradient: {
          shape: { kind: 'linear', start: [2.25, 0], end: [10.25, 5] },
          stops: [
            { offset: 0, midpoint: 0.3, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
            { offset: 0.4, midpoint: 0.7, color: { kind: 'spot', spot: gold, tint: 1 - 0.7 } },
            { offset: 1, color: { kind: 'spot', spot: sky, tint: 1 } },
          ],
          name: 'Ramp',
        },
      },
      overprint: false,
    });
  });

  it('reads the ends of a ramp written under the top-left native origin', () => {
    const model = shadedModel(shadedPath([1.2345, 2], [9, 7.0001]));
    expect(readNative(writeNative(model, { nativeOrigin: 'artboard-top-left' }).bytes, date).document).toStrictEqual(normalizeModel(model));
  });

  it('reads an end of 0.1 + 0.2 back as 0.3, as normalizeModel gives it', () => {
    const model = shadedModel(shadedPath([0, 2], [0, 0.1 + 0.2]));
    const read = readNative(writeNative(model).bytes, date).document;
    expect(read).toStrictEqual(normalizeModel(model));
    const item = read.layers[0]?.items[0];
    expect(
      item?.kind === 'path' && item.fill?.paint.kind === 'gradient' && item.fill.paint.gradient.shape.kind === 'linear'
        ? item.fill.paint.gradient.shape.end
        : undefined,
    ).toStrictEqual([0, 0.3]);
  });

  it.each([
    { case: 'an unknown definition type', from: '(Ramp) 0 3 Bd', to: '(Ramp) 2 3 Bd', at: '(Ramp) 2 3 Bd' },
    { case: 'a count below its stops', from: '(Ramp) 0 3 Bd', to: '(Ramp) 0 2 Bd', at: '1 0 0 0 1 1 6 30 0 %_BS' },
    { case: 'a count above its stops', from: '(Ramp) 0 3 Bd', to: '(Ramp) 0 4 Bd', at: '(Ramp) 0 4 Bd' },
    { case: 'a gradient with no definition', from: '\rBb\r1 (Ramp)', to: '\rBb\r1 (Other)', at: '1 (Other)' },
    { case: 'a Bg flag other than 1', from: '\rBb\r1 (Ramp)', to: '\rBb\r2 (Ramp)', at: '2 (Ramp)' },
    { case: 'a yOrigin other than 0', from: bgLine, to: withToken(bgLine, 3, '1'), at: withToken(bgLine, 3, '1') },
    { case: 'a Bg matrix other than identity', from: bgLine, to: withToken(bgLine, 7, '0.5'), at: withToken(bgLine, 7, '0.5') },
    { case: 'an aspect ratio other than 1', from: bgLine, to: withToken(bgLine, 12, '2'), at: withToken(bgLine, 12, '2') },
    {
      case: 'stop operands other than 1 6',
      from: '1 0 0 0 1 1 6 30 0 %_BS\r%_1 0 0 0 1 1 6 30 0 Bs',
      to: '1 0 0 0 1 2 6 30 0 %_BS\r%_1 0 0 0 1 2 6 30 0 Bs',
      at: '1 0 0 0 1 2 6 30 0 %_BS',
    },
    {
      case: 'a gray stop',
      from: '1 0 0 0 1 1 6 30 0 %_BS\r%_1 0 0 0 1 1 6 30 0 Bs',
      to: '0.5 0 1 6 30 0 %_BS\r%_0.5 0 1 6 30 0 Bs',
      at: '0.5 0 1 6 30 0 %_BS',
    },
    { case: 'a stop and its twin that disagree', from: '%_1 0 0 0 1 1 6 30 0 Bs', to: '%_1 0 0 0 1 1 6 31 0 Bs', at: '%_1 0 0 0 1 1 6 31 0 Bs' },
    { case: 'an RGB twin with another tint', from: '(Sky) 0 1 4 1 6', to: '(Sky) 0.5 1 4 1 6', at: '(Sky) 0.5 1 4 1 6' },
    {
      case: 'stops that fall along the ramp',
      from: '1 0 0 0 1 1 6 30 0 %_BS\r%_1 0 0 0 1 1 6 30 0 Bs',
      to: '1 0 0 0 1 1 6 30 50 %_BS\r%_1 0 0 0 1 1 6 30 50 Bs',
      at: '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 70 40 %_BS',
    },
    {
      case: 'a single stop',
      from: `(Ramp) 0 3 Bd\r[\r${skyStop}\r${skyTwin}\r${withTwin(goldStop)}\r`,
      to: '(Ramp) 0 1 Bd\r[\r',
      at: '(Ramp) 0 1 Bd',
    },
    {
      case: 'a midpoint one unit below 13',
      from: withTwin(cyanStop),
      to: withTwin('1 0 0 0 1 1 6 12.9999999999 0 %_BS'),
      at: '1 0 0 0 1 1 6 12.9999999999 0 %_BS',
    },
    {
      case: 'a midpoint one unit above 87',
      from: withTwin(goldStop),
      to: withTwin('0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 87.0000000001 40 %_BS'),
      at: '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 87.0000000001 40 %_BS',
    },
    {
      case: 'a ramp point one unit above 100',
      from: `${skyStop}\r${skyTwin}`,
      to: `${skyStop.replace(' 100 ', ' 100.0000000001 ')}\r${skyTwin.replace(' 100 ', ' 100.0000000001 ')}`,
      at: skyStop.replace(' 100 ', ' 100.0000000001 '),
    },
    {
      case: 'a last stop whose midpoint is not 50',
      from: `${skyStop}\r${skyTwin}`,
      to: `${skyStop.replace(' 50 100 ', ' 60 100 ')}\r${skyTwin.replace(' 50 100 ', ' 60 100 ')}`,
      at: skyStop.replace(' 50 100 ', ' 60 100 '),
    },
    { case: 'an RGB twin with another CMYK component', from: skyTwin, to: skyTwin.replace('%_0.8 ', '%_0.7 '), at: skyTwin.replace('%_0.8 ', '%_0.7 ') },
    { case: 'an RGB twin with another name', from: skyTwin, to: skyTwin.replace('(Sky)', '(Skye)'), at: skyTwin.replace('(Sky)', '(Skye)') },
    { case: 'an RGB twin with another ramp point', from: skyTwin, to: skyTwin.replace(' 100 Bs', ' 99 Bs'), at: skyTwin.replace(' 100 Bs', ' 99 Bs') },
    { case: 'a definition named twice', from: rampDefinition, to: `${rampDefinition}${rampDefinition}`, at: bgLine },
    { case: 'a Bd line under another name', from: '(Ramp) 0 3 Bd', to: '(Other) 0 3 Bd', at: '(Other) 0 3 Bd' },
    { case: 'a definition that does not end in %AI5_EndGradient', from: 'BD\r%AI5_EndGradient\r', to: 'BD\r%AI5_EndGradients\r', at: '%AI5_EndGradients' },
    // The gradient path's own 0 O is the first in the layer.
    { case: 'an overprinting gradient path', from: '0 Xw\r4 As\r0 O\r', to: '0 Xw\r4 As\r1 O\r', at: 'Bb' },
    { case: 'a gradient path that clips', from: 'Xm\rf\r0 BB', to: 'Xm\rh\rW\rn\r0 BB', at: 'h\rW\rn\r0 BB' },
  ])('refuses $case at its line under either mode', ({ from, to, at }) => {
    const text = replaced(shadedText, from, to);
    expect(refusals(text)).toStrictEqual(atLine(text, at));
  });

  it.each([
    { case: 'tint operand', stop: '0 0.3 0.9 0.1 (Gold) 1.0000000001 3 1 6 70 40 %_BS', from: goldStop },
    { case: 'process component', stop: '1 0 -0.0000000001 0 1 1 6 30 0 %_BS', from: cyanStop },
  ])('refuses a stop whose $case is outside 0 to 1 as malformed at its line', ({ stop, from }) => {
    const native = encoder.encode(replaced(shadedText, withTwin(from), withTwin(stop)));
    const error = thrown(() => readNative(native, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: startOf(native, stop) });
  });

  it('round trips one native unit of extent', () => {
    const model = shadedModel({ kind: 'path', geometry: { subpaths: [narrowBox(1e-10)] }, fill: { paint: { kind: 'gradient', gradient: acrossBox } } });
    const written = writeNative(model).bytes;
    const read = readNative(written, date);
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(writeNative(read.document).bytes).toStrictEqual(written);
  });

  it('reads circular gradients and refuses a shifted highlight, an ellipse and printing steps', () => {
    const model = shadedModel({
      kind: 'path',
      geometry,
      fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'radial', center: [5, 5], radius: 3 }, stops: rampStops } } },
    });
    const written = writeNative(model, { nativeOrigin: 'artboard-top-left' }).bytes;
    const text = new TextDecoder().decode(written);
    expect(readNative(written, date).document).toStrictEqual(normalizeModel(model));
    for (const [from, to] of [
      ['0 0 0 0 Bh', '1 0 0 0 Bh'],
      ['3 0 0 -3 5 -65 Bm', '3 0 0 -4 5 -65 Bm'],
      ['3 0 0 -3 5 -65 Bm', '3 0 0 -3 5.1 -65 Bm'],
    ] as const) {
      const changed = replaced(text, from, to);
      expect(refusals(changed)).toStrictEqual(atLine(changed, to));
    }
    const steps = replaced(shadedText, 'Xm\rf', 'Xm\r1 2 Bc\r3 4 Bm\rf');
    expect(refusals(steps)).toStrictEqual(atLine(steps, '1 2 Bc'));
  });

  // Each end is within the native number range, but the ramp between them is about 1.8e15 times the path's extent, more than a Bg line can hold.
  it('refuses an Xm line whose ramp the native copy cannot hold as out of range at the line, under either mode', () => {
    const unitBox = {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [1, 0] },
        { kind: 'line', to: [1, 1] },
        { kind: 'line', to: [0, 1] },
      ],
    } as const;
    const model = shadedModel({
      kind: 'path',
      geometry: { subpaths: [unitBox] },
      fill: { paint: { kind: 'gradient', gradient: { ...acrossBox, shape: { kind: 'linear', start: [0, 0], end: [1, 1] } } } },
    });
    const written = new TextDecoder().decode(writeNative(model).bytes);
    const huge = '1800000000000000 1800000000000000 0 0 -900000000000000 -900000000000000 Xm';
    const bytes = encoder.encode(replaced(written, lineOf(written, /^[^\r]* Xm$/mu), huge));
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ offset: lineStart(bytes, huge) });
    }
  });

  // A single point has no extent along any ramp, so unlike a solid path of one point it is refused rather than skipped.
  it('refuses a gradient path of a single point at its Bg line under either mode', () => {
    const text = replaced(shadedText, '0 0 m\r10 0 L\r10 10 L\r0 10 L\r0 0 L\rBb\r', '0 0 m\rBb\r');
    expect(refusals(text)).toStrictEqual(atLine(text, bgLine));
  });

  it('refuses a gradient name that is not UTF-8 text at its Bd line', () => {
    const text = shadedText.replaceAll('(Ramp)', String.raw`(Ramp\377)`);
    expect(refusals(text)).toStrictEqual(atLine(text, String.raw`(Ramp\377) 0 3 Bd`));
  });

  it('reads the midpoints 13 and 87 at the ends of their range', () => {
    const text = replaced(
      replaced(shadedText, withTwin(cyanStop), withTwin('1 0 0 0 1 1 6 13 0 %_BS')),
      withTwin(goldStop),
      withTwin('0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 87 40 %_BS'),
    );
    expect(readStops(text)).toStrictEqual([
      { offset: 0, midpoint: 0.13, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
      { offset: 0.4, midpoint: 0.87, color: { kind: 'spot', spot: gold, tint: 1 - 0.7 } },
      { offset: 1, color: { kind: 'spot', spot: sky, tint: 1 } },
    ]);
  });

  it('reads transparency on a gradient and compound path and restores neutral before a clip', () => {
    const transparency = { opacity: 0.37, blendMode: 'Overlay', alphaIsShape: true } as const;
    const compound = { ...yellowPath, geometry: { subpaths: [square, square] }, transparency };
    const model = shadedModel({ kind: 'clipGroup', clip: geometry, items: [{ ...shadedPath([1, 2], [9, 7]), transparency }, compound] }, yellowPath);
    const bytes = writeNative(model).bytes;
    const read = readNative(bytes, date, 'refuse');
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(writeNative(read.document).bytes).toStrictEqual(bytes);
  });

  it('skips a gradient with an unsupported transparency operand', () => {
    const text = replaced(shadedText, '0 O\r0 1 0 0 0 Xy\r', '0 O\r0 0.5 0 1 0 Xy\r');
    const read = readNative(encoder.encode(text), date);
    expect(read.document).toStrictEqual(normalizeModel(shadedModel(yellowPath)));
    expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: lineStart(encoder.encode(text), '4 As') }]);
    const error = thrown(() => readNative(encoder.encode(text), date, 'refuse'));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-object-transparency' });
  });

  it('refuses a gradient in a compound path at its Bb line', () => {
    const text = replaced(replaced(shadedText, '0 Xw\r4 As\r', '0 Xw\r0 Ae\r*u\r4 As\r'), '\r0 BB\r', '\r0 BB\r*U\r');
    expect(refusals(text)).toStrictEqual(atLine(text, 'Bb'));
  });

  it.each([
    { operand: 'origin', index: 2 },
    { operand: 'angle', index: 4 },
    { operand: 'length', index: 5 },
  ])('refuses a Bg line whose $operand is one unit off the one its ramp gives, at the line', ({ index }) => {
    const changed = withToken(bgLine, index, nudged(bgLine.split(' ')[index] ?? ''));
    const text = replaced(shadedText, bgLine, changed);
    expect(refusals(text)).toStrictEqual(atLine(text, changed));
  });

  it.each([0, 2, 5])('refuses an Xm line whose entry %i is one unit off at the first disagreement', index => {
    const changed = withToken(xmLine, index, nudged(xmLine.split(' ')[index] ?? ''));
    const text = replaced(shadedText, xmLine, changed);
    expect(refusals(text)).toStrictEqual(atLine(text, index === 0 ? bgLine : changed));
  });

  it('refuses an Xm that only scales and moves the frame, with the rotation left to the Bg angle', () => {
    const [a = '', b = '', , , e = '', f = ''] = xmLine.split(' ');
    const scale = formatNativeNumber(Math.sqrt(Number(a) * Number(a) + Number(b) * Number(b)));
    const changed = `${scale} 0 0 ${scale} ${e} ${f} Xm`;
    const text = replaced(shadedText, xmLine, changed);
    expect(refusals(text)).toStrictEqual(atLine(text, bgLine));
  });

  it('leaves the fill unset after a gradient, so a later path that sets none is refused', () => {
    // A process fill before the gradient sets the fill, which the path after the gradient would otherwise take.
    const magentaPath: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] } } };
    const written = new TextDecoder().decode(writeNative(shadedModel(yellowPath, shadedPath([1, 2], [9, 7]), magentaPath)).bytes);
    const text = replaced(written, '0 O\r0 1 0 0 k\r', '0 O\r');
    expect(refusals(text)).toStrictEqual(atLine(text, 'f\rLB'));
    // With a fill line of its own, the last path reads.
    const last = text.lastIndexOf('0 O\r0 1 0 0 0 Xy');
    const filled = `${text.slice(0, last)}0 O\r0 0 1 0 k\r${text.slice(last + '0 O\r'.length)}`;
    expect(readNative(encoder.encode(filled), date).skipped).toStrictEqual([]);
  });

  it('reads past an unused radial definition and reports its block', () => {
    const spare = '%AI5_BeginGradient: (Spare)\r(Spare) 1 2 Bd\r[\rBD\r%AI5_EndGradient\r';
    const read = readNative(encoder.encode(replaced(shadedText, '%AI5_BeginGradient: (Ramp)', `${spare}%AI5_BeginGradient: (Ramp)`)), date);
    expect(read.document).toStrictEqual(normalizeModel(shadedModel(shadedPath([1, 2], [9, 7]), yellowPath)));
    expect(read.unknownBlocks).toStrictEqual(['%AI5_BeginGradient:']);
  });

  it.each([
    { more: 'layers', layers: 9, paths: 1 },
    { more: 'paths', layers: 1, paths: 9 },
  ])('records the spots of a gradient once, so that $more it fills add as many entries for 60 stops as for 10', ({ layers, paths }) => {
    const added = [10, 60].map(stops => entriesFor({ stops, layers, paths }) - entriesFor({ stops, layers: 1, paths: 1 }));
    expect(added[1]).toBe(added[0]);
    // The stops themselves are recorded, so that a count that missed them could not pass.
    expect(entriesFor({ stops: 60, layers: 1, paths: 1 }) - entriesFor({ stops: 10, layers: 1, paths: 1 })).toBeGreaterThanOrEqual(50);
  });

  // The first layer hides its gradient path, so a read that took the gradient's spots as checked there would pass the conflict in the second.
  it('checks the spots of a gradient in the first layer that keeps a path of it', () => {
    const shaded = shadedPath([1, 2], [9, 7]);
    const goldFill: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: { ...gold, name: 'Gild' }, tint: 0.5 } } };
    const model = {
      ...shadedModel(),
      layers: [
        { name: 'A', items: [shaded] },
        { name: 'B', items: [shaded, goldFill] },
      ],
    };
    const written = replaced(new TextDecoder().decode(writeNative(model).bytes), '0 Xw\r4 As\r', '0 Xw\r1 Xw\r4 As\r');
    const fill = '0.5 0.3 0.9 0.1 (Gold) 0.5 x';
    const bytes = encoder.encode(replaced(written, '0 0.3 0.9 0.1 (Gild) 0.5 x', fill));
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, fill) });
  });

  it('refuses a stop spot that conflicts with a kept fill spot of its name, under either mode', () => {
    const goldFill: PathItem = {
      kind: 'path',
      geometry,
      fill: { paint: { kind: 'spot', spot: { ...gold, name: 'Gild', alternate: { space: 'cmyk', components: [0, 0.5, 0.9, 0.1] } }, tint: 0.5 } },
    };
    const written = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), goldFill)).bytes);
    const fill = '0 0.5 0.9 0.1 (Gold) 0.5 x';
    const bytes = encoder.encode(replaced(written, '0 0.5 0.9 0.1 (Gild) 0.5 x', fill));
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, fill) });
    }
  });

  it('refuses a stop spot and a kept fill spot whose different literal bytes decode to one name', () => {
    const goldFill: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: { ...gold, name: 'Gild' }, tint: 0.5 } } };
    const written = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), goldFill)).bytes);
    // Both \376 and \377 are invalid UTF-8, which decodes to U+FFFD.
    const stops = replaced(
      written,
      '(Gold) 0.7 3 1 6 70 40 %_BS\r%_0 0.3 0.9 0.1 (Gold)',
      String.raw`(Gold\376) 0.7 3 1 6 70 40 %_BS` + '\r%_0 0.3 0.9 0.1 ' + String.raw`(Gold\376)`,
    );
    const fill = String.raw`0 0.3 0.9 0.1 (Gold\377) 0.5 x`;
    const bytes = encoder.encode(replaced(stops, '0 0.3 0.9 0.1 (Gild) 0.5 x', fill));
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, fill) });
    }
  });

  it('refuses a kept stop spot named as the registration paint, at its stop line', () => {
    const registered: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'registration' } } };
    const written = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), registered)).bytes);
    const stop = '0 0.3 0.9 0.1 ([Registration]) 0.7 3 1 6 70 40 %_BS';
    const bytes = encoder.encode(
      replaced(written, '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 70 40 %_BS\r%_0 0.3 0.9 0.1 (Gold)', `${stop}\r%_0 0.3 0.9 0.1 ([Registration])`),
    );
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, stop) });
    }
  });
});
