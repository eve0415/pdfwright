import type { LoadWarning } from '../parse/loadWarning.ts';
import type { TestPdf, TestSection } from '../testing/pdfBuilder.ts';
import type { XrefEntry } from '../testing/xrefEntries.ts';
import type { SectionChain } from './sectionChain.ts';
import type { XrefSection } from './xrefSection.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { ByteSource } from '../parse/byteSource.ts';
import { DEFAULT_MAX_TOKEN_BYTES } from '../parse/lexer.ts';
import { DEFAULT_MAX_OBJECT_VALUES } from '../parse/parseObject.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes } from '../testing/pdfBuilder.ts';
import { entryList } from '../testing/xrefEntries.ts';

import { locateStartxref as locateStartxrefRaw } from './locate.ts';
import { readSectionChain as readSectionChainRaw, searchOrder } from './sectionChain.ts';

const locateStartxref = inOperationOf(locateStartxrefRaw);
const readSectionChain = inOperationOf(readSectionChainRaw);

interface Chain {
  chain: SectionChain;
  warnings: Array<LoadWarning>;
}

const chainOf = (bytes: Uint8Array, shift = 0): Chain => {
  const warnings: Array<LoadWarning> = [];
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  const source = new ByteSource(bytes);
  const startxref = locateStartxref(source)?.offset ?? -1;
  const chain = readSectionChain(
    source,
    { startxref, shift },
    {
      warn,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
      maxNesting: 256,
      maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
      maxDecodedBytes: 1_048_576,
    },
  );
  return { chain, warnings };
};

// The offset a ParseError reports, or a description of the other outcome, so that one equality checks both the class and the offset.
const parseErrorOffset = (run: () => void): { readonly offset: number } | string => {
  try {
    run();
  } catch (error: unknown) {
    return error instanceof ParseError ? { offset: error.offset } : String(error);
  }
  return 'no error';
};

// The trailer dictionary of the newest classic section starts after its keyword trailer and the line end.
const newestTrailerStart = (text: string): number => text.lastIndexOf('trailer\n') + 'trailer\n'.length;

const order = (chain: SectionChain): Array<string> => searchOrder(chain).map(section => `${section.kind}@${String(section.offset)}`);

const expectedOrder = (pdf: TestPdf, formats: ReadonlyArray<string>): Array<string> =>
  pdf.sections.map((offset, index) => `${formats[index] ?? ''}@${String(offset)}`).toReversed();

const hybridOffset = (chain: SectionChain): number => chain.sections[0]?.hybrid?.offset ?? -1;

const catalog = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };
const pages = { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' };

const updated = (formats: ReadonlyArray<'classic' | 'stream'>): TestPdf =>
  buildPdf(formats.map((xref, index) => ({ xref, objects: index === 0 ? [catalog, pages] : [{ number: 3, body: String(index) }], trailer: '/Root 1 0 R' })));

const hybridSections: ReadonlyArray<TestSection> = [
  { xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' },
  {
    xref: 'hybrid',
    objects: [{ number: 5, body: '<<>>' }],
    objectStreams: [{ number: 4, members: [{ number: 3, body: '(hidden)' }] }],
    trailer: '/Root 1 0 R',
  },
];

const hybridPdf = (): TestPdf => buildPdf(hybridSections);

// The processed bytes of reading a chain of two cross-reference stream sections whose dictionaries each hold an array of `items` integers.
const chargedWithArrays = (items: number): number => {
  const trailer = `/Root 1 0 R/A[${'1 '.repeat(items)}]`;
  const pdf = buildPdf([
    { xref: 'stream', objects: [catalog, pages], trailer },
    { xref: 'stream', objects: [{ number: 3, body: '(update)' }], trailer },
  ]);
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    chainOf(pdf.bytes);
    return currentMeter().used;
  });
};

describe('cross-reference section chains', () => {
  it('follows Prev from the newest section to the oldest', () => {
    for (const formats of [
      ['classic', 'classic', 'classic'],
      ['stream', 'stream'],
    ] as const) {
      const pdf = updated(formats);
      const { chain, warnings } = chainOf(pdf.bytes);
      expect(order(chain)).toStrictEqual(expectedOrder(pdf, formats));
      expect(warnings).toStrictEqual([]);
    }
  });

  it('searches a hybrid section, then its XRefStm stream, then the previous section', () => {
    const pdf = buildPdf([
      { xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' },
      {
        xref: 'hybrid',
        objects: [{ number: 5, body: '<<>>' }],
        objectStreams: [{ number: 4, members: [{ number: 3, body: '(hidden)' }] }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const { chain, warnings } = chainOf(pdf.bytes);
    const [newest, oldest] = pdf.sections.toReversed();
    expect(order(chain)).toStrictEqual([`classic@${String(newest)}`, `stream@${String(hybridOffset(chain))}`, `classic@${String(oldest)}`]);
    // A hybrid section's stream is not a Prev, so the chain is not mixed.
    expect(warnings).toStrictEqual([]);
  });

  it('reports mixed chains, Prev cycles and a corrected startxref', () => {
    expect(chainOf(updated(['classic', 'stream']).bytes).warnings.map(warning => warning.code)).toStrictEqual(['mixed-xref-chain']);
    const pdf = updated(['classic', 'classic']);
    const [, newest = 0] = pdf.sections;
    const cyclic = pdf.text.replace(/\/Prev \d+/u, `/Prev ${String(newest)}`);
    expect(chainOf(latin1Bytes(cyclic)).warnings.map(warning => warning.code)).toStrictEqual(['prev-cycle']);
    const aliased = pdf.text.replace(/\/Prev \d+/u, `/Prev ${String(newest - 1)}`);
    const aliasedChain = chainOf(latin1Bytes(aliased));
    expect([aliasedChain.chain.sections.length, aliasedChain.warnings.map(warning => warning.code)]).toStrictEqual([1, ['prev-cycle']]);
    const shifted = pdf.text.replace(/startxref\n(\d+)\n%%EOF\n$/u, (_, offset: string) => `startxref\n${String(Number(offset) + 3)}\n%%EOF\n`);
    const corrected = chainOf(latin1Bytes(shifted));
    expect(corrected.warnings.map(warning => warning.code)).toStrictEqual(['startxref-corrected']);
  });

  it('ends a Prev cycle that leaves out the newest section, through offsets that stand before their sections by white space', () => {
    const pdf = buildPdf([
      { xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R/Prev 000000' },
      { xref: 'classic', objects: [{ number: 3, body: '(middle)' }], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [{ number: 3, body: '(newest)' }], trailer: '/Root 1 0 R' },
    ]);
    const [oldest = 0, middle = 0, newest = 0] = pdf.sections;
    // The oldest section's Prev points at the middle one and the middle one's at the oldest, each at the line end before the section, written in the digits already there so that no offset moves.
    const targets = [middle - 1, oldest - 1, middle - 1];
    let index = 0;
    const cyclic = pdf.text.replaceAll(/\/Prev (\d+)/gu, (_, digits: string) => `/Prev ${String(targets[index++]).padStart(digits.length, '0')}`);
    // A chain that did not end would be refused at this allowance rather than read for ever.
    const { chain, warnings } = withOperation([], { maxProcessedBytes: 1_000_000, maxImageBytes: 0 }, () => chainOf(latin1Bytes(cyclic)));
    expect([chain.sections.map(({ section }) => section.offset), warnings.map(warning => warning.code)]).toStrictEqual([
      [newest, middle, oldest],
      ['prev-cycle'],
    ]);
  });

  it('parses the dictionary of each cross-reference stream section once to find it and once to read it', () => {
    // 1000 more integers in each of the two dictionaries, a parse of which charges 128 for each and 1 for each of its 2 bytes.
    expect(chargedWithArrays(2000) - chargedWithArrays(1000)).toBe(2 * 2 * 1000 * (128 + 2));
  });

  it('rejects a Prev entry that points into garbage or is not an offset', () => {
    const pdf = updated(['classic', 'classic']);
    expect(() => chainOf(latin1Bytes(pdf.text.replace(/\/Prev \d+/u, '/Prev 17')))).toThrow(ParseError);
    expect(() => chainOf(latin1Bytes(pdf.text.replace(/\/Prev \d+/u, '/Prev 4 0 R')))).toThrow(ParseError);
    expect(() => chainOf(latin1Bytes('%PDF-1.4\nnothing\nstartxref\n9\n%%EOF'))).toThrow(ParseError);
  });

  it('refuses to correct a Prev entry a few bytes off a section, unlike startxref', () => {
    const pdf = updated(['classic', 'classic']);
    const [oldest = 0] = pdf.sections;
    const text = pdf.text.replace(/\/Prev \d+/u, `/Prev ${String(oldest + 2)}`);
    expect(parseErrorOffset(() => chainOf(latin1Bytes(text)))).toStrictEqual({ offset: oldest + 2 });
  });

  // ISO 32000-1:2008, 7.5.5, Table 15 gives Prev, and 7.5.8.4, Table 19 gives XRefStm, as byte offsets.
  it.each([
    ['a negative Prev', (pdf: TestPdf): string => pdf.text.replace(/\/Prev \d+/u, '/Prev -1'), (): TestPdf => updated(['classic', 'classic'])],
    ['an XRefStm that is a reference', (pdf: TestPdf): string => pdf.text.replace(/\/XRefStm \d+/u, '/XRefStm 4 0 R'), hybridPdf],
  ])('rejects %s at the start of its trailer', (_, edit, build) => {
    const text = edit(build());
    expect(parseErrorOffset(() => chainOf(latin1Bytes(text)))).toStrictEqual({ offset: newestTrailerStart(text) });
  });

  it('reads and consults a stream that several XRefStm entries name once, at the first section that names it', () => {
    const base = hybridPdf();
    const stream = Number(/\/XRefStm (\d+)/u.exec(base.text)?.[1]);
    const repeated = (updates: number): Uint8Array =>
      buildPdf([
        ...hybridSections,
        ...Array.from({ length: updates }, (_, index) => ({
          xref: 'classic' as const,
          objects: [{ number: 20 + index, body: '(update)' }],
          trailer: `/Root 1 0 R/XRefStm ${String(stream)}`,
        })),
      ]).bytes;
    const { chain, warnings } = chainOf(repeated(2));
    const offsets = chain.sections.map(({ section }) => `classic@${String(section.offset)}`);
    expect([order(chain), chain.sections.map(({ hybrid }) => hybrid?.offset), warnings]).toStrictEqual([
      [offsets[0], `stream@${String(stream)}`, ...offsets.slice(1)],
      [stream, stream, stream, undefined],
      [],
    ]);
    using parsed = vi.spyOn(ByteSource.prototype, 'parseAt');
    chainOf(repeated(2));
    expect(parsed.mock.calls.filter(([offset]) => offset === stream)).toHaveLength(1);
  });

  // ISO 32000-1:2008, 7.5.8.4, Table 19: XRefStm gives the byte offset of a cross-reference stream.
  it('rejects an XRefStm entry that points at an object other than a cross-reference stream', () => {
    const pdf = hybridPdf();
    const text = pdf.text.replace(/\/XRefStm \d+/u, `/XRefStm ${String(pdf.offsets.get(1) ?? 0)}`);
    expect(() => chainOf(latin1Bytes(text))).toThrow(ParseError);
  });

  it('adds the header position to Prev and XRefStm offsets in a header-relative file', () => {
    // A file whose offsets count from its header, behind 4 bytes of junk, is read with a shift of 4.
    const pdf = buildPdf([
      { xref: 'classic', objects: [catalog, pages], trailer: '/Root 1 0 R' },
      { xref: 'classic', objects: [{ number: 3, body: '(update)' }], trailer: '/Root 1 0 R' },
      {
        xref: 'hybrid',
        objects: [{ number: 5, body: '<<>>' }],
        objectStreams: [{ number: 4, members: [{ number: 6, body: '(hidden)' }] }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const { chain, warnings } = chainOf(latin1Bytes(`JUNK${pdf.text}`), 4);
    const [newest = 0, middle = 0, oldest = 0] = pdf.sections.toReversed();
    const stream = Number(/\/XRefStm (\d+)/u.exec(pdf.text)?.[1]);
    expect([order(chain), warnings]).toStrictEqual([
      [`classic@${String(newest + 4)}`, `stream@${String(stream + 4)}`, `classic@${String(middle + 4)}`, `classic@${String(oldest + 4)}`],
      [],
    ]);
  });
});

interface ChainView {
  readonly sections: Array<readonly [XrefSection['kind'], number, ReadonlyArray<XrefEntry>, number, number]>;
  readonly codes: Array<LoadWarning['code']>;
}

// Each section with its offset, entries and trailer span, and the chain's warnings, so that two reads can be compared whole.
const viewOf = (bytes: Uint8Array | ReadonlyArray<Uint8Array>, startxref: number): ChainView => {
  const warnings: Array<LoadWarning> = [];
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  const chain = readSectionChain(
    new ByteSource(bytes),
    { startxref, shift: 0 },
    {
      warn,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
      maxNesting: 256,
      maxObjectValues: DEFAULT_MAX_OBJECT_VALUES,
      maxDecodedBytes: 1_048_576,
    },
  );
  return {
    sections: searchOrder(chain).map(section => [section.kind, section.offset, entryList(section.entries), section.trailerStart, section.trailerEnd] as const),
    codes: warnings.map(warning => warning.code),
  };
};

describe('properties', () => {
  const formats = fc.array(fc.constantFrom<'classic' | 'stream' | 'hybrid'>('classic', 'stream', 'hybrid'), { minLength: 1, maxLength: 3 });

  it('reads the same chain whatever the segment sizes', async () => {
    await fc.assert(
      fc.property(formats, fc.integer({ min: 1, max: 64 }), (drawn, size) => {
        const pdf = buildPdf(
          drawn.map((xref, index): TestSection => ({
            xref,
            objects: index === 0 ? [catalog, pages] : [{ number: 3, body: String(index) }],
            objectStreams: xref === 'classic' ? [] : [{ number: 10 + index, members: [{ number: 20 + index, body: `(member ${String(index)})` }] }],
            trailer: '/Root 1 0 R',
          })),
          { nonConforming: ['original-hybrid'] },
        );
        const chunks = Array.from({ length: Math.ceil(pdf.bytes.length / size) }, (_, index) => pdf.bytes.subarray(index * size, index * size + size));
        const startxref = pdf.sections.at(-1) ?? 0;
        expect(viewOf(chunks, startxref)).toStrictEqual(viewOf(pdf.bytes, startxref));
      }),
    );
  });
});
