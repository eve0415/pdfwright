// Measures the native layer copy of generated vector artwork, 6,000 closed paths of 12 cubic segments with a fill and a stroke (216,000 point objects), and prints one JSON line for the run.
// Run each case in a fresh process, `pnpm exec node --expose-gc scripts/measureNativeWrite.ts <native|full> <pdf|illustrator-17> <number|length> [time|live]`, or with `bun` in place of `pnpm exec node`. It is a benchmark, not a test: its figures depend on the engine and the machine and are not part of the gate.
// `native` runs the native step alone, `writeNative` for `pdf` and `writeNativeRuns` for `illustrator-17`; `full` runs `writeIllustratorPdf`. `live` also samples the bytes held after collection whenever a write reads the last layer's items, which costs time, so CPU and wall time are read from `time` runs.
import type { Length } from '../packages/core/src/length/length.ts';
import type { IllustratorDocument, Item, Point, Segment } from '../packages/illustrator/src/model/illustratorDocument.ts';

import { hexText } from '../packages/core/src/bytes/hexText.ts';
import { joinFlateRuns } from '../packages/core/src/codec.ts';
import { createMd5 } from '../packages/core/src/hash/md5.ts';
import { pdfDate } from '../packages/core/src/index.ts';
import { streamSpans } from '../packages/core/src/object/streamBytes.ts';
import { prepareDocument } from '../packages/illustrator/src/model/prepareDocument.ts';
import { writeNative, writeNativeRuns } from '../packages/illustrator/src/native/writeNative.ts';
import { writeIllustratorPdf } from '../packages/illustrator/src/writeIllustratorPdf.ts';

const PATHS = 6000;
const SEGMENTS = 12;

const [step, compatibility, coordinates, mode = 'time'] = process.argv.slice(2);
if (
  (step !== 'native' && step !== 'full') ||
  (compatibility !== 'pdf' && compatibility !== 'illustrator-17') ||
  (coordinates !== 'number' && coordinates !== 'length') ||
  (mode !== 'time' && mode !== 'live')
) {
  throw new Error('run as scripts/measureNativeWrite.ts <native|full> <pdf|illustrator-17> <number|length> [time|live]');
}

// An exact length in 1/7200 pt, the form a caller gets from a rational measure.
const coordinate = (value: number): number | Length => (coordinates === 'number' ? value : { numerator: BigInt(Math.round(value * 7200)), denominator: 7200n });
const point = (x: number, y: number): Point => [coordinate(x), coordinate(y)];

const collect = (): void => {
  globalThis.gc?.();
  globalThis.gc?.();
};

const heldBytes = (): number => {
  collect();
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.arrayBuffers;
};

let baseline = 0;
let live = 0;

const buildItems = (): Array<Item> => {
  const items: Array<Item> = [];
  for (let index = 0; index < PATHS; index++) {
    const x = 20 + (index % 80) * 7.123456789;
    const y = 20 + Math.floor(index / 80) * 3.987654321;
    const start = point(x, y);
    const segments: Array<Segment> = [];
    for (let segment = 1; segment <= SEGMENTS; segment++) {
      const turn = (segment / SEGMENTS) * 2 * Math.PI;
      segments.push({
        kind: 'curve',
        control1: point(x + segment * 0.1111111, y - 0.3333333),
        control2: point(x - 0.7777777, y + segment * 0.2222222),
        to: segment === SEGMENTS ? start : point(x + 3 * Math.cos(turn) + index * 1e-7, y + 3 * Math.sin(turn)),
      });
    }
    items.push({
      kind: 'path',
      geometry: { subpaths: [{ start, segments }] },
      fill: { paint: { kind: 'process', cmyk: [0.1, 0.2, 0.3, 0.4] } },
      stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0.5 },
    });
  }
  return items;
};

const items = buildItems();
const document: IllustratorDocument = {
  artboards: [{ width: 600, height: 400 }],
  layers: [
    {
      name: 'Art',
      // Each read of the items marks a pass over the layer, where the bytes held then are sampled.
      get items() {
        if (mode === 'live') {
          live = Math.max(live, heldBytes() - baseline);
        }
        return items;
      },
    },
  ],
  lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 0, minute: 0, second: 0, offset: 'Z' }),
};

baseline = heldBytes();
const rssBefore = process.memoryUsage.rss();
const maxRssBefore = process.resourceUsage().maxRSS * 1024;
const cpuBefore = process.cpuUsage();
const started = performance.now();

// The written bytes, or for `illustrator-17` the metadata prefix and the compressed runs, which are joined only after the clocks are read.
const write = (): Array<Uint8Array> => {
  if (step === 'full') {
    return [writeIllustratorPdf(document, { compatibility })];
  }
  if (compatibility === 'pdf') {
    return [writeNative(document, {}, prepareDocument(document)).bytes];
  }
  const { metaData, runs } = writeNativeRuns(document, { compatibility }, prepareDocument(document));
  return [metaData, ...streamSpans(joinFlateRuns(runs))];
};
const parts = write();

const elapsed = performance.now() - started;
const cpu = process.cpuUsage(cpuBefore);
const peakRssGrowth = process.resourceUsage().maxRSS * 1024 - Math.max(rssBefore, maxRssBefore);
const hash = createMd5();
for (const part of parts) {
  hash.update(part);
}
const bytes = parts.reduce((total, part) => total + part.length, 0);
const digest = hash.digest();
const mebibytes = (value: number): number => Math.round((value / 2 ** 20) * 10) / 10;

console.log(
  JSON.stringify({
    step,
    compatibility,
    coordinates,
    mode,
    bytes,
    digest: hexText(digest),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    wallMs: Math.round(elapsed),
    peakRssGrowthMiB: mebibytes(peakRssGrowth),
    liveMiB: mode === 'live' && globalThis.gc !== undefined ? mebibytes(live) : null,
  }),
);
