import type { LoadedDocument, SavedPdf, StreamedSavedPdf } from '@pdfwright/core';

import { InvalidArgumentError, ResourceLimitError, createBudget, createDocument, loadDocument, pdfReference, pt, readMetadata, rect } from '@pdfwright/core';
import { compareDocuments, extractText } from '@pdfwright/core/inspect';
import { convertToCmyk } from '@pdfwright/core/print';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { deflate, Z_FIXED } from 'pako';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';

// A zlib stream (RFC 1950) of `blocks` stored deflate blocks (RFC 1951, 3.2.4), every one empty but the last, which holds `payload`.
const storedBlocks = (blocks: number, payload: Uint8Array): string => {
  const bytes: Array<number> = [0x78, 0x01];
  for (let index = 1; index < blocks; index++) {
    bytes.push(0x00, 0x00, 0x00, 0xff, 0xff);
  }
  bytes.push(0x01, payload.length & 0xff, payload.length >>> 8, ~payload.length & 0xff, (~payload.length >>> 8) & 0xff, ...payload);
  let a = 1;
  let b = 0;
  for (const byte of payload) {
    a = (a + byte) % 65_521;
    b = (b + a) % 65_521;
  }
  bytes.push(b >>> 8, b & 0xff, a >>> 8, a & 0xff);
  return latin1Text(Uint8Array.from(bytes));
};

// A one-page document whose page content is `content`, with `extra` objects numbered from 5 and `catalog` entries added to the catalog.
const pdf = (content: string, extra: ReadonlyArray<string> = [], catalog = ''): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', content) },
        ...extra.map((body, index) => ({ number: 5 + index, body })),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// A shouldStop that counts its calls and answers false to the first `allowed` of them and true after, both changed between calls.
const counter = () => {
  const state = { calls: 0, allowed: Number.POSITIVE_INFINITY };
  return {
    state,
    shouldStop: (): boolean => ++state.calls > state.allowed,
    // Runs `run` with the count from zero and `allowed` calls answered false, and returns how it ended and the calls made.
    during: (allowed: number, run: () => void): [string, number] => {
      state.calls = 0;
      state.allowed = allowed;
      const ended = outcome(run);
      state.allowed = Number.POSITIVE_INFINITY;
      return [ended, state.calls];
    },
  };
};

function outcome(run: () => void): string {
  try {
    run();
    return 'done';
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? error.reason : String(error);
  }
}

// How extractText ends on a page of `operations` content operations when shouldStop answers false once, and when it answers false twice, with the calls made.
const textOf = (operations: number): Array<[string, number]> => {
  const { shouldStop, during } = counter();
  const document = loadDocument(pdf('0 w\n'.repeat(operations)), { shouldStop });
  return [
    during(1, () => {
      extractText(document, 0);
    }),
    during(2, () => {
      extractText(document, 0);
    }),
  ];
};

// How a whole decode and the read of the first image row end over a zlib stream of `blocks` deflate blocks when shouldStop answers false once, with the calls made.
const inflated = (blocks: number): Array<[string, number]> => {
  const data = storedBlocks(blocks, Uint8Array.of(1, 2, 3, 4));
  const { shouldStop, during } = counter();
  const document = loadDocument(
    pdf('', [
      streamBody('/Filter/FlateDecode', data),
      streamBody('/Type/XObject/Subtype/Image/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode', data),
    ]),
    { shouldStop },
  );
  const rows = document.imageRows(pdfReference(6, 0));
  // Each read of a row asks before it decodes, as a call does when it starts.
  return [
    during(1, () => {
      document.decodeStream(pdfReference(5, 0));
    }),
    during(1, () => {
      rows.next();
    }),
  ];
};

// `bytes` cut into segments of `size` bytes, the last shorter.
const segmentsOf = (bytes: Uint8Array, size: number): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size));

const PAGING = { sourcePageBytes: 4096, sourceCacheBytes: 8192 } as const;
const SIZE = { size: { kind: 'fit', width: 4, height: 4 } } as const;

// A RandomAccessSource over `bytes` that records each read in `events` and its length in `lengths`.
const pagedSource = (bytes: Uint8Array, events: Array<string>, lengths: Array<number> = []) => ({
  byteLength: bytes.length,
  read(offset: number, target: Uint8Array): number {
    events.push('read');
    lengths.push(target.length);
    target.set(bytes.subarray(offset, offset + target.length));
    return target.length;
  },
});

// The asks of a shouldStop and the reads of a RandomAccessSource over `bytes` in pages of 4,096 bytes with two kept, in the order they happen, during a load and during a render of its page; the callback answers true at its ask number `stopAt`, counted across both.
const pagedEvents = (bytes: Uint8Array, stopAt = Number.POSITIVE_INFINITY): { load: Array<string>; render: Array<string>; ended: string } => {
  const events: Array<string> = [];
  let asks = 0;
  const shouldStop = (): boolean => {
    events.push('ask');
    return ++asks >= stopAt;
  };
  let document: LoadedDocument | undefined;
  const loading = outcome(() => {
    document = loadDocument(pagedSource(bytes, events), { ...PAGING, shouldStop });
  });
  const load = events.splice(0);
  const loaded = document;
  const ended = loaded === undefined ? loading : outcome(() => renderPage(loaded, 0, SIZE));
  return { load, render: events.splice(0), ended };
};

describe('shouldStop', () => {
  it.each([['stop'], [null], [{}]])('refuses %o as the callback', given => {
    const bytes = pdf('');
    // @ts-expect-error a value that is not a function
    expect(() => loadDocument(bytes, { shouldStop: given })).toThrow(
      expect.objectContaining({ constructor: InvalidArgumentError, argument: 'options.shouldStop' }),
    );
    // @ts-expect-error a value that is not a function
    expect(() => createBudget([loadDocument(bytes)], { shouldStop: given })).toThrow(expect.objectContaining({ reason: 'budget-options' }));
  });

  it('stops loading, and every call that starts while it answers true, and asks again at the next call', () => {
    const bytes = pdf('');
    expect(() => loadDocument(bytes, { shouldStop: () => true })).toThrow(ResourceLimitError);
    expect(outcome(() => loadDocument(bytes, { shouldStop: () => true }))).toBe('stopped');
    const { shouldStop, during } = counter();
    const document = loadDocument(bytes, { shouldStop });
    const read = () => document.get(pdfReference(3, 0));
    expect([during(0, read), during(1, read), during(0, read)]).toStrictEqual([
      ['stopped', 1],
      ['done', 1],
      ['stopped', 1],
    ]);
  });

  it('asks again after every 256 content operations a page executes, from the first operation', () => {
    expect([textOf(255), textOf(256), textOf(511), textOf(512)]).toStrictEqual([
      [
        ['done', 1],
        ['done', 1],
      ],
      [
        ['stopped', 2],
        ['done', 2],
      ],
      [
        ['stopped', 2],
        ['done', 2],
      ],
      [
        ['stopped', 2],
        ['stopped', 3],
      ],
    ]);
  });

  it('asks again after every 256 deflate blocks a whole decode or a read of image rows inflates', () => {
    expect([inflated(255), inflated(256)]).toStrictEqual([
      [
        ['done', 1],
        ['done', 1],
      ],
      [
        ['stopped', 2],
        ['stopped', 2],
      ],
    ]);
  });

  it('asks as the bytes a call charges reach each multiple of 65,536', () => {
    const { shouldStop, during } = counter();
    const document = loadDocument(pdf('', [streamBody('', 'x'.repeat(100)), streamBody('', 'x'.repeat(200_000))]), { shouldStop });
    expect([during(1, () => document.decodeStream(pdfReference(5, 0))), during(1, () => document.decodeStream(pdfReference(6, 0)))]).toStrictEqual([
      ['done', 1],
      ['stopped', 2],
    ]);
  });

  // 4 MiB of zeros, which zlib writes in far fewer than 256 blocks: in fixed Huffman codes as matches of 258 bytes, about 26 KB of encoded data, and stored, a little over 4 MiB of it.
  // The decode asks when it starts, once more when the encoded data it charges first passes a multiple of 65,536 bytes, as the stored data does, and once for each 65,536 bytes it inflates, 64 in all.
  it.each([
    ['fixed Huffman codes', { strategy: Z_FIXED }, 65],
    ['stored blocks', { level: 0 }, 66],
  ] as const)('asks as a deflate block in %s inflates each further 65,536 bytes, though a whole decode charges them only once it ends', (_, settings, asks) => {
    const { shouldStop, during } = counter();
    const document = loadDocument(pdf('', [streamBody('/Filter/FlateDecode', latin1Text(deflate(new Uint8Array(4 * 1_048_576), settings)))]), { shouldStop });
    expect(during(Number.POSITIVE_INFINITY, () => document.decodeStream(pdfReference(5, 0)))).toStrictEqual(['done', asks]);
  });

  it('asks as loading skips the white space where startxref points, which it charges', () => {
    // 1 MiB of NUL bytes inserted where startxref points, before the keyword xref, so the objects keep their offsets: the load asks when it starts and once for each of the 16 multiples of 65,536 that the run's charge and the 4,589 bytes the file alone charges pass.
    const text = latin1Text(pdf(''));
    const at = Number(/startxref\n(\d+)\n/u.exec(text)?.[1]);
    const bytes = latin1Bytes(`${text.slice(0, at)}${'\u0000'.repeat(1_048_576)}${text.slice(at)}`);
    const { shouldStop, during } = counter();
    expect([during(Number.POSITIVE_INFINITY, () => loadDocument(bytes, { shouldStop })), during(1, () => loadDocument(bytes, { shouldStop }))]).toStrictEqual([
      ['done', 17],
      ['stopped', 2],
    ]);
  });

  it('asks as loading reads the white space after %%EOF for data, which it charges nothing', () => {
    // 3 × 65,536 NUL bytes after %%EOF: the load asks when it starts, at the three multiples of 65,536 that the search for startxref, which charges the 192,922 bytes before the last 4,096, and the 4,589 bytes the file alone charges pass, and once for each 65,536 bytes that reading the run again for data reads.
    const bytes = latin1Bytes(`${latin1Text(pdf(''))}${'\u0000'.repeat(3 * 65_536)}`);
    const { shouldStop, during } = counter();
    expect(during(Number.POSITIVE_INFINITY, () => loadDocument(bytes, { shouldStop }))).toStrictEqual(['done', 7]);
  });

  it('asks as a full save reads the white space after %%EOF for junk, which it charges nothing', () => {
    // As for the load above: the save asks when it starts, as its own search for startxref passes each of three multiples of 65,536, and once for each 65,536 bytes of the run that it reads again to see whether data follows the marker.
    const bytes = latin1Bytes(`${latin1Text(pdf(''))}${'\u0000'.repeat(3 * 65_536)}`);
    const { shouldStop, during } = counter();
    const document = loadDocument(bytes, { shouldStop });
    expect(during(Number.POSITIVE_INFINITY, () => document.save({ mode: 'full' }))).toStrictEqual(['done', 7]);
  });

  it('asks as a parse skips each 65,536 bytes of a run of white space inside an object, which it charges only once the object is read', () => {
    // 3 × 65,536 NUL bytes between two entries of object 5, which loading does not read: reading it asks when the call starts and once for each 65,536 bytes of the run, before the parse charges the run.
    const bytes = pdf('', [`<</A 1${'\u0000'.repeat(3 * 65_536)}/B 2>>`]);
    // How reading object 5 from a fresh load ends when shouldStop answers false `allowed` times, with the calls made.
    const read = (allowed: number): [string, number] => {
      const { shouldStop, during } = counter();
      const document = loadDocument(bytes, { shouldStop });
      return during(allowed, () => document.get(pdfReference(5, 0)));
    };
    expect([read(Number.POSITIVE_INFINITY), read(3)]).toStrictEqual([
      ['done', 4],
      ['stopped', 4],
    ]);
  });

  it('stops on any answer but false, and on a throw, with the thrown value as the cause', () => {
    const bytes = pdf('');
    const answers = [true, undefined, 0, 'false', Promise.resolve(false)];
    expect(
      answers.map(answer =>
        outcome(() =>
          loadDocument(bytes, {
            // @ts-expect-error an answer that is not a boolean, as a caller without type checking can give
            shouldStop: () => answer,
          }),
        ),
      ),
    ).toStrictEqual(['stopped', 'stopped', 'stopped', 'stopped', 'stopped']);
    const cause = new Error('the callback failed');
    let thrown: unknown;
    try {
      loadDocument(bytes, {
        shouldStop: () => {
          throw cause;
        },
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toStrictEqual(expect.objectContaining({ reason: 'stopped', cause }));
  });

  it('is not asked again by a call it makes itself', () => {
    let calls = 0;
    let observed: LoadedDocument | undefined;
    const document = loadDocument(pdf(''), {
      shouldStop: () => {
        calls++;
        return observed?.get(pdfReference(3, 0)).kind === 'stream';
      },
    });
    observed = document;
    calls = 0;
    expect(document.get(pdfReference(1, 0)).kind).toBe('dictionary');
    expect(calls).toBe(1);
  });

  it('stops a reader that reports damage it tolerates, rather than being reported as damage', () => {
    const { shouldStop, during } = counter();
    const document = loadDocument(
      pdf('', [streamBody('/Type/Metadata/Subtype/XML/Filter/FlateDecode', storedBlocks(256, Uint8Array.of(0x3c)))], '/Metadata 5 0 R'),
      {
        shouldStop,
      },
    );
    expect(during(1, () => readMetadata(document))).toStrictEqual(['stopped', 2]);
  });

  it('asks the shouldStop of a budget and of each of its documents when an entry starts', () => {
    const bytes = pdf('');
    const answers = { first: false, second: false, budget: false };
    const first = loadDocument(bytes, { shouldStop: () => answers.first });
    const second = loadDocument(bytes, { shouldStop: () => answers.second });
    const budget = createBudget([first, second, first], { shouldStop: () => answers.budget });
    const entry = (): string => {
      let ran = false;
      const ended = outcome(() => {
        budget.run(() => {
          ran = true;
        });
      });
      return `${ended} ${String(ran)}`;
    };
    const outcomes = (['first', 'second', 'budget'] as const).map(key => {
      answers[key] = true;
      const ended = entry();
      answers[key] = false;
      return ended;
    });
    expect([...outcomes, entry()]).toStrictEqual(['stopped false', 'stopped false', 'stopped false', 'done true']);
  });

  it('asks the shouldStop of both documents a comparison reads', () => {
    const bytes = pdf('');
    const answers = { a: false, b: false };
    const a = loadDocument(bytes, { shouldStop: () => answers.a });
    const b = loadDocument(bytes, { shouldStop: () => answers.b });
    const compare = (stopped: 'a' | 'b' | undefined): string => {
      answers.a = stopped === 'a';
      answers.b = stopped === 'b';
      return outcome(() => compareDocuments(a, b));
    };
    expect([compare('a'), compare('b'), compare(undefined)]).toStrictEqual(['stopped', 'stopped', 'done']);
  });

  it('asks while a full save with generated object streams reads the objects it rewrites again', () => {
    // Streams whose Length is wrong are written again from their syntax.
    const streams = Array.from({ length: 200 }, (_, index) => ({ number: 10 + index, body: `<</Length 5>>\nstream\n${'x'.repeat(1000)}\nendstream` }));
    const bytes = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R/Fill[${streams.map(stream => `${String(stream.number)} 0 R`).join(' ')}]>>` },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
          ...streams,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    let saving = false;
    const reads = new Map<number, number>();
    const document = loadDocument(bytes, {
      parsedObjectCacheBytes: 0,
      beforeRead: read => {
        if (saving) {
          reads.set(read.objectNumber, (reads.get(read.objectNumber) ?? 0) + 1);
        }
      },
      // The save reads each stream twice while it packs the others and twice more while it writes it, so this asks to stop only once that writing has started.
      shouldStop: () => (reads.get(10) ?? 0) > 2,
    });
    saving = true;
    expect(outcome(() => document.save({ objectStreams: 'generate' }))).toBe('stopped');
  });

  it('asks the shouldStop of a saved document at each read of its streamed save', () => {
    const side = 8;
    const created = createDocument();
    const image = created.image({
      width: side,
      height: side,
      colorSpace: 'DeviceRGB',
      bitsPerComponent: 8,
      samples: new Uint8Array(side * side * 3).fill(0x80),
    });
    created.addPage({ mediaBox: rect(pt(0), pt(0), pt(side), pt(side)) }).draw(content => {
      content.image(image, [side, 0, 0, side, 0, 0]);
    });
    let stop = false;
    const document = loadDocument(created.save().toBytes(), { shouldStop: () => stop });
    convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' }, pdfx: false });
    const saved: SavedPdf = document.save();
    const streamed = (): StreamedSavedPdf => {
      if (saved.kind !== 'streamed') {
        throw new Error('expected a streamed save');
      }
      return saved;
    };
    const read = (): string => outcome(() => streamed().toBytes());
    const done = read();
    stop = true;
    expect([done, read()]).toStrictEqual(['done', 'stopped']);
  });
  describe('on a RandomAccessSource', () => {
    // A page whose content runs across five pages of the source, so that loading and rendering it read pages the cache of two has dropped; every call charges less than 65,536 bytes, so no charge asks.
    const bytes = pdf(`0 0 1 rg\n%${'p'.repeat(20_000)}\n0 0 5 5 re f\n`);

    it('asks once before each read of the source, on top of what the same file in segments asks', () => {
      const segmented = counter();
      const document = loadDocument(segmentsOf(bytes, 4096), { shouldStop: segmented.shouldStop });
      const segmentedAsks = [segmented.state.calls, segmented.during(Number.POSITIVE_INFINITY, () => renderPage(document, 0, SIZE))[1]];
      // Each call asks when it starts, and each of the five pages it reads is asked for right before it is read.
      const asked = ['ask', ...Array.from({ length: 5 }, () => ['ask', 'read']).flat()];
      expect([segmentedAsks, pagedEvents(bytes)]).toStrictEqual([[1, 1], { load: asked, render: asked, ended: 'done' }]);
    });

    // Ask 3 comes before loading's second read, and ask 8 before rendering's first, after loading's ask when it starts, its five reads and rendering's ask when it starts.
    it.each([
      [3, 1],
      [8, 5],
    ])('stops at its ask %i, before a read, with %i reads made and none after', (stopAt, reads) => {
      const { load, render, ended } = pagedEvents(bytes, stopAt);
      const events = [...load, ...render];
      expect([ended, events.at(-1), events.filter(event => event === 'ask').length, events.filter(event => event === 'read').length]).toStrictEqual([
        'stopped',
        'ask',
        stopAt,
        reads,
      ]);
    });
    it('stops at the ask before a read before charging the read, so the stop wins over a maxSourceReadBytes the read would pass', () => {
      const plain: Array<number> = [];
      loadDocument(pagedSource(bytes, [], plain), PAGING);
      const first = plain[0] ?? Number.NaN;
      const lengths: Array<number> = [];
      let asks = 0;
      // Ask 3 comes before the second read, which an allowance of exactly the first read's length refuses once charged.
      const ended = outcome(() => {
        loadDocument(pagedSource(bytes, [], lengths), { ...PAGING, maxSourceReadBytes: first, shouldStop: () => ++asks >= 3 });
      });
      expect([ended, lengths]).toStrictEqual(['stopped', [first]]);
    });
    it('asks the shouldStop of a budget once before each read its entry makes', () => {
      const events: Array<string> = [];
      const document = loadDocument(pagedSource(bytes, events), PAGING);
      const budget = createBudget([document], {
        shouldStop: () => {
          events.push('ask');
          return false;
        },
      });
      events.length = 0;
      budget.run(() => renderPage(document, 0, SIZE));
      // The entry asks when it starts, and so does the render inside it.
      expect(events).toStrictEqual(['ask', 'ask', ...Array.from({ length: 5 }, () => ['ask', 'read']).flat()]);
    });

    it('asks once when a read of a streamed save starts and once before each read of the source it makes', () => {
      const events: Array<string> = [];
      const document = loadDocument(pagedSource(bytes, events), {
        ...PAGING,
        shouldStop: () => {
          events.push('ask');
          return false;
        },
      });
      const saved = document.save({ mode: 'incremental' });
      events.length = 0;
      const written = saved.toBytes();
      const asked = ['ask', ...Array.from({ length: Math.ceil(bytes.length / 4096) }, () => ['ask', 'read']).flat()];
      expect([saved.kind, written, events]).toStrictEqual(['streamed', bytes, asked]);
    });

    it('lets a shouldStop read the document at the ask before a read that no parse or decode of the document is in progress for, as a read of content stream data is', () => {
      const plain = renderPage(loadDocument(segmentsOf(bytes, 4096)), 0, SIZE);
      const events: Array<string> = [];
      let observed: LoadedDocument | undefined;
      const document = loadDocument(pagedSource(bytes, events), {
        ...PAGING,
        shouldStop: () => {
          events.push('ask');
          const before = events.length;
          observed?.get(pdfReference(4, 0));
          events.push(`inner ${String(events.slice(before).length)}`);
          return false;
        },
      });
      observed = document;
      events.length = 0;
      const rendered = renderPage(document, 0, SIZE);
      // Each ask reads the five pages of the content stream, a read of its own that asks nothing, before the render's read it was asked for goes on.
      const asked = ['ask', 'read', 'read', 'read', 'read', 'read', 'inner 5'];
      expect([rendered.rgba, events]).toStrictEqual([plain.rgba, [...asked, ...Array.from({ length: 5 }, () => [...asked, 'read']).flat()]]);
    });

    describe('asked while an object stream is decoded', () => {
      // Object stream 10 holds two members of 9,000 bytes each, so that its decode reads several pages of the source, none kept as parsed objects, and names its filters through object 30, an empty array, so that the decode reads another object while it is in progress.
      const packed = buildPdf([
        {
          xref: 'stream',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
            { number: 30, body: '[]' },
          ],
          objectStreams: [
            {
              number: 10,
              dictionary: '/Filter 30 0 R',
              members: [
                { number: 20, body: `(${'a'.repeat(9000)})` },
                { number: 21, body: `(${'b'.repeat(9000)})` },
              ],
            },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes;
      const plain = loadDocument(packed);
      const expected = [plain.get(pdfReference(20, 0)), plain.get(pdfReference(21, 0))];

      // Loads `packed` with a shouldStop that, at ask `at` of the next get, counting the ask when it starts as 1, runs `inner` on the document once.
      const armed = (at: number, inner: (document: LoadedDocument) => void) => {
        let asks = Number.NEGATIVE_INFINITY;
        let loaded: LoadedDocument | undefined;
        const document = loadDocument(pagedSource(packed, []), {
          ...PAGING,
          parsedObjectCacheBytes: 0,
          shouldStop: () => {
            if (++asks === at && loaded !== undefined) {
              inner(loaded);
            }
            return false;
          },
        });
        loaded = document;
        asks = 0;
        return document;
      };

      it('lets the callback read the document at the ask when a call starts, its own decode reading another object included', () => {
        const nested: Array<unknown> = [];
        const document = armed(1, inner => {
          nested.push(inner.get(pdfReference(21, 0)));
        });
        expect([document.get(pdfReference(20, 0)), nested]).toStrictEqual([expected[0], [expected[1]]]);
      });

      // Ask 2 comes before the first read of the source that the decode of object stream 10 makes.
      it('refuses a read of the document from inside the callback with should-stop-reentry, and the decode goes on', () => {
        const nested: Array<unknown> = [];
        const document = armed(2, inner => {
          try {
            nested.push(inner.get(pdfReference(21, 0)));
          } catch (error: unknown) {
            nested.push(error instanceof InvalidArgumentError ? error.reason : error);
          }
        });
        const outer = document.get(pdfReference(20, 0));
        // Once the decode has returned, the same read is served.
        expect([outer, nested, document.get(pdfReference(21, 0))]).toStrictEqual([expected[0], ['should-stop-reentry'], expected[1]]);
      });

      it('stops the call with the refusal as the cause when the callback lets it escape', () => {
        const document = armed(2, inner => {
          inner.get(pdfReference(21, 0));
        });
        let thrown: unknown;
        try {
          document.get(pdfReference(20, 0));
        } catch (error: unknown) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(ResourceLimitError);
        expect(thrown).toStrictEqual(expect.objectContaining({ reason: 'stopped' }));
        const cause = thrown instanceof ResourceLimitError ? thrown.cause : undefined;
        expect(cause).toBeInstanceOf(InvalidArgumentError);
        expect(cause instanceof InvalidArgumentError ? cause.reason : undefined).toBe('should-stop-reentry');
      });
    });
  });
});
