import type { TestObject, TestObjectStream, TestPdf } from './pdfBuilder.ts';

import { buildPdf, latin1Bytes } from './pdfBuilder.ts';

const pageTree = (numbers: ReadonlyArray<number>): ReadonlyArray<TestObject> => [
  { number: 1, body: `<</Type/Catalog/Pages 2 0 R/Private [${numbers.map(number => `${String(number)} 0 R`).join(' ')}]>>` },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
  { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
];

const trailer = `/Root 1 0 R/ID[<${'01'.repeat(16)}><${'02'.repeat(16)}>]`;

export const lengthStreamText = (index: number): string => `q ${String(index).padStart(6, '0')}`;

/** In-file streams taking their Length from one object stream with many members. */
export const lengthsInObjectStream = (count: number, layout: 'same-holder' | 'reachable'): TestPdf => {
  const objects = Array.from({ length: count }, (_, index) => ({
    number: 200_000 + index,
    body: `<</Length ${String(layout === 'same-holder' ? 10 : 10 + index)} 0 R>>\nstream\n${lengthStreamText(index)}\nendstream`,
  }));
  const members = Array.from({ length: count }, (_, index) => ({ number: 10 + index, body: String(lengthStreamText(index).length) }));
  const padding = Array.from({ length: 4 * count }, (_, index) => ({ number: 100_000 + index, body: `(${'z'.repeat(100)})` }));
  const objectStreams = [{ number: 5, members: [...members, ...padding] }];
  return buildPdf([
    layout === 'reachable'
      ? { xref: 'stream', objects: [...pageTree(objects.map(object => object.number)), ...objects], objectStreams, trailer }
      : { xref: 'stream', objects, objectStreams },
  ]);
};

/** Each object stream's DecodeParms names a member of both streams on the next level. */
export const objectStreamDag = (levels: number, stride: number, reachable = false, permute?: (position: number) => number): TestPdf => {
  const at = (level: number, side: number): number => {
    const position = 2 * level + side;
    return 10 + 2 * stride * (permute?.(position) ?? position);
  };
  const objectStreams: Array<TestObjectStream> = [];
  for (let level = 0; level < levels; level++) {
    for (const side of [0, 1]) {
      const number = at(level, side);
      const dictionary = level < levels - 1 ? `/DecodeParms [${String(at(level + 1, 0) + 1)} 0 R ${String(at(level + 1, 1) + 1)} 0 R]` : '';
      objectStreams.push({ number, members: [{ number: number + 1, body: '<< >>' }], dictionary });
    }
  }
  return buildPdf([reachable ? { xref: 'stream', objects: pageTree([11]), objectStreams, trailer } : { xref: 'stream', objects: [], objectStreams }]);
};

export const memberText = (index: number): string => `member ${String(index)} ${'p'.repeat(200)}`;

/** An object stream whose Length names its first member, which cannot be read until the stream has been decoded. */
export const objectStreamWithCyclicLength = (count: number, reachable = false): TestPdf => {
  const members = Array.from({ length: count }, (_, index) => ({ number: 10 + index, body: `(${memberText(index)})` }));
  const objectStreams = [{ number: 5, members, dictionary: '/Length 10 0 R' }];
  const pdf = buildPdf([
    reachable
      ? { xref: 'stream', objects: pageTree(members.map(member => member.number)), objectStreams, trailer }
      : { xref: 'stream', objects: [], objectStreams },
  ]);
  const text = pdf.text.replace(/\/Length 10 0 R(\/Length \d+)/u, (_match, length: string) => `/Length 10 0 R${' '.repeat(length.length)}`);
  return { ...pdf, text, bytes: latin1Bytes(text) };
};
