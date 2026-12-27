import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { DrawEvent, PaintEvent } from './contentEvents.ts';
import type { InterpretOptions } from './interpretOptions.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { withOperation } from '../operation/operation.ts';
import { renderPage } from '../render/renderPage.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';
import { KEPT_GRAPHICS_STATES } from './interpreterLimits.ts';

const FIRST_STATE = 100;
const STROKE = '0 400 m 600 400 l S';

// A page whose ExtGState resources G0, G1 and so on are the indirect objects `states`, numbered from 100, and whose content is `content`.
const statesPage = (states: ReadonlyArray<string>, content: string, objects: ReadonlyArray<TestObject> = []): Uint8Array =>
  textPdfBytes({
    pages: [{ content, resources: `/ExtGState<<${states.map((_, index) => `/G${String(index)} ${String(FIRST_STATE + index)} 0 R`).join('')}>>` }],
    objects: [...states.map((body, index) => ({ number: FIRST_STATE + index, body })), ...objects],
  });

// Selects each of `count` states in turn, `rounds` times, with `after` following each gs.
const rounds = (count: number, times: number, after = ''): string =>
  Array.from({ length: times }, () => Array.from({ length: count }, (_, index) => `/G${String(index)} gs ${after}`).join('')).join('');

// A document that keeps no parsed object, so that every read of an object parses it again, which beforeRead counts.
const counted = (bytes: Uint8Array) => {
  const reads = new Map<number, number>();
  const document = loadDocument(bytes, {
    parsedObjectCacheBytes: 0,
    beforeRead: read => {
      if (read.kind === 'object') {
        reads.set(read.objectNumber, (reads.get(read.objectNumber) ?? 0) + 1);
      }
    },
  });
  return { document, reads };
};

const stateReads = (reads: ReadonlyMap<number, number>, count: number): Array<number> =>
  Array.from({ length: count }, (_, index) => reads.get(FIRST_STATE + index) ?? 0);

// Interprets page 0 with a draw handler, giving the line width, cap, dash, stroke alpha and blend mode of each stroke and the reads of each state.
const strokes = (bytes: Uint8Array, count: number, options: InterpretOptions = {}, onPaint?: (document: LoadedDocument, paint: number) => void) => {
  const { document, reads } = counted(bytes);
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  const painted: Array<DrawEvent> = [];
  const result = withOperation([document], parts, () =>
    interpretPage(parts, 0, {
      ...options,
      draw: event => {
        if (event.kind === 'paint') {
          painted.push(event);
          onPaint?.(document, painted.length);
        }
      },
    }),
  );
  return {
    reads: stateReads(reads, count),
    strokes: painted.flatMap(event =>
      event.kind === 'paint'
        ? [[event.event.state.line.width, event.event.state.line.cap, event.event.state.line.dash, event.event.state.strokeAlpha, event.event.state.blendMode]]
        : [],
    ),
    warnings: result.warnings,
  };
};

// G0 sets the line width alone, G1 the stroke alpha and blend mode alone, and G2 the width, cap, dash and stroke alpha, so that each selection keeps what the others set; G3 sets another width.
const STATES = ['<</LW 2>>', '<</CA 0.25/BM/Multiply>>', '<</LW 5/LC 1/D[[3 1]0]/CA 0.75>>', '<</LW 7>>'];

describe('graphics states kept for later gs operators', () => {
  // ISO 32000-1:2008, 7.8.3 and Table 33: a gs operand names a resource of the ExtGState dictionary; 8.4.5, Table 58: its entries set the parameters, and those it omits keep their values.
  it('reads each indirect state once and applies it at each later selection', () => {
    const run = strokes(statesPage(STATES.slice(0, 3), rounds(3, 3, STROKE)), 3, { maxKeptGraphicsStates: 3 });
    const repeated = [
      [2, 1, [3, 1], 0.75, 'Multiply'],
      [2, 1, [3, 1], 0.25, 'Multiply'],
      [5, 1, [3, 1], 0.75, 'Multiply'],
    ];
    expect(run).toStrictEqual({
      reads: [1, 1, 1],
      strokes: [[2, 0, [], 1, 'Normal'], [2, 0, [], 0.25, 'Multiply'], [5, 1, [3, 1], 0.75, 'Multiply'], ...repeated, ...repeated],
      warnings: [],
    });
  });

  it.each([
    [4, [1, 1, 1, 1]],
    [3, [3, 3, 3, 3]],
    [0, [3, 3, 3, 3]],
  ])('keeping %i states reads four states selected in turn %j times', (maxKeptGraphicsStates, reads) => {
    const bytes = statesPage(STATES, rounds(4, 3, STROKE));
    const run = strokes(bytes, 4, { maxKeptGraphicsStates });
    expect(run.reads).toStrictEqual(reads);
    expect(run.strokes).toStrictEqual(strokes(bytes, 4, { maxKeptGraphicsStates: 0 }).strokes);
  });

  // With two kept, G0 selected again before G2 is the one selected most recently, so G2 drops G1 and G0 is still kept, where dropping the one kept first would drop G0.
  it('drops the state selected least recently, not the one kept first', () => {
    const bytes = statesPage(STATES.slice(0, 3), ['G0', 'G1', 'G0', 'G2', 'G0'].map(name => `/${name} gs ${STROKE}`).join(' '));
    const run = strokes(bytes, 3, { maxKeptGraphicsStates: 2 });
    expect(run.reads).toStrictEqual([1, 1, 1]);
    expect(run.strokes).toStrictEqual(strokes(bytes, 3, { maxKeptGraphicsStates: 0 }).strokes);
  });

  // ISO 32000-1:2008, Annex C, Table C.1 limits a name to 127 bytes; a state selected by a longer name is read at each selection.
  it.each([
    [127, 1],
    [128, 2],
  ])('reads a state selected by a name of %i bytes %i times when selected twice', (length, reads) => {
    const name = 'N'.repeat(length);
    const bytes = textPdfBytes({
      pages: [{ content: `/${name} gs ${STROKE} /G1 gs ${STROKE} /${name} gs ${STROKE}`, resources: `/ExtGState<</${name} 100 0 R/G1 101 0 R>>` }],
      objects: [
        { number: 100, body: '<</LW 2>>' },
        { number: 101, body: '<</LW 3>>' },
      ],
    });
    const run = strokes(bytes, 2);
    expect({ reads: run.reads, widths: run.strokes.map(([width]) => width) }).toStrictEqual({ reads: [reads, 1], widths: [2, 3, 2] });
  });

  // 7.3.7: a dictionary "should" not repeat a key, and the document warns at each parse of one that does, so a state whose object repeats one is read, and parsed, at each selection, as when no state is kept.
  it('reads a state whose object repeats a key at each selection', () => {
    // G1 also repeats a key, so that neither state is kept and each gs parses its object as it does when none is.
    const bytes = statesPage(['<</LW 2/LW 3>>', '<</LW 4/LW 5>>'], ['G0', 'G0', 'G1', 'G0', 'G1', 'G0'].map(name => `/${name} gs ${STROKE}`).join(' '));
    const duplicateKeys = (maxKeptGraphicsStates: number) => {
      const { document, reads } = counted(bytes);
      const parts = internalsOf(document);
      if (parts === undefined) {
        throw new Error('the document has no internals');
      }
      withOperation([document], parts, () => interpretPage(parts, 0, { maxKeptGraphicsStates, draw: () => undefined }));
      return { reads: stateReads(reads, 2), warnings: document.warnings.filter(({ code }) => code === 'duplicate-key').length };
    };
    expect(duplicateKeys(KEPT_GRAPHICS_STATES)).toStrictEqual({ reads: [3, 2], warnings: 5 });
    expect(duplicateKeys(0)).toStrictEqual({ reads: [3, 2], warnings: 5 });
  });

  it('reads a state again after an edit of it made during the call', () => {
    const bytes = statesPage(STATES.slice(0, 2), `/G0 gs ${STROKE} /G1 gs ${STROKE} /G0 gs ${STROKE}`);
    const run = strokes(bytes, 2, {}, (document, paint) => {
      if (paint === 1) {
        document.set(pdfReference(FIRST_STATE, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('LW').bytes, pdfInteger(9)]])));
      }
    });
    expect(run.strokes.map(([width, , , alpha]) => [width, alpha])).toStrictEqual([
      [2, 1],
      [2, 0.25],
      [9, 0.25],
    ]);
  });

  it('reads a state again after an edit of an object its entries name', () => {
    const bytes = statesPage(['<</LW 300 0 R>>', '<</LW 4>>'], `/G0 gs ${STROKE} /G1 gs ${STROKE} /G0 gs ${STROKE}`, [{ number: 300, body: '3' }]);
    const run = strokes(bytes, 2, {}, (document, paint) => {
      if (paint === 1) {
        document.set(pdfReference(300, 0), pdfInteger(8));
      }
    });
    expect(run.strokes.map(([width]) => width)).toStrictEqual([3, 4, 8]);
  });

  it('reads a state whose reading warns at each selection, and warns each time', () => {
    // Reading LW parses object 301 after G0, so that the document's cache, which keeps the object parsed last, does not keep G0.
    const run = strokes(statesPage(['<</LW 301 0 R/Font[300 0 R]>>', '<</LW 3>>'], rounds(2, 3, STROKE), [{ number: 301, body: '2' }]), 2);
    expect({ reads: run.reads, warnings: run.warnings.map(({ code }) => code) }).toStrictEqual({
      reads: [3, 1],
      warnings: ['bad-operands', 'bad-operands', 'bad-operands'],
    });
  });
});

// Interprets page 0 of a document that keeps no parsed object with draw, ambiguous and fontKey handlers, giving the paints of `kind`, the ambiguities, the font keys asked about and the reads of each state.
const handled = (bytes: Uint8Array, count: number, kind: PaintEvent['kind'], options: InterpretOptions = {}) => {
  const { document, reads } = counted(bytes);
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  const painted: Array<PaintEvent> = [];
  const ambiguities: Array<string> = [];
  const fontKeys: Array<string> = [];
  withOperation([document], parts, () =>
    interpretPage(parts, 0, {
      ...options,
      draw: event => {
        if (event.kind === 'paint' && event.event.kind === kind) {
          painted.push(event.event);
        }
      },
      ambiguous: detail => {
        ambiguities.push(detail);
        return undefined;
      },
      fontKey: key => {
        fontKeys.push(key);
        return undefined;
      },
    }),
  );
  return { reads: stateReads(reads, count), painted, ambiguities, fontKeys };
};

const FORM_GROUP: TestObject = {
  number: 301,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 g 0 0 5 5 re f'),
};

describe('a state applied again at a later gs', () => {
  // 8.4.5, Table 58, TR: the transfer function set by the first state stays its reference when the state is applied again after another sets Identity.
  it('sets its transfer function again', () => {
    const bytes = statesPage(['<</TR 300 0 R>>', '<</TR/Identity>>'], `/G0 gs ${STROKE} /G1 gs ${STROKE} /G0 gs ${STROKE}`, [
      { number: 300, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
    ]);
    const run = handled(bytes, 2, 'stroke');
    expect({
      reads: run.reads,
      transfers: run.painted.map(({ state }) => (state.transfer?.kind === 'reference' ? state.transfer.objectNumber : state.transfer)),
    }).toStrictEqual({
      reads: [1, 1],
      transfers: [300, undefined, 300],
    });
  });

  // Table 58, SMask: the name None removes the soft mask a later state set.
  it('removes the soft mask again', () => {
    const bytes = statesPage(['<</SMask/None>>', '<</SMask<</S/Alpha/G 301 0 R>>>>'], `/G0 gs ${STROKE} /G1 gs ${STROKE} /G0 gs ${STROKE}`, [FORM_GROUP]);
    const run = handled(bytes, 2, 'stroke');
    expect({ reads: run.reads[0], masked: run.painted.map(({ state }) => state.softMask !== undefined) }).toStrictEqual({
      reads: 1,
      masked: [false, true, false],
    });
  });

  // Table 58, SMask: a state whose SMask is a dictionary sets its mask again after another state removed it, so it is read at each selection.
  it('sets its soft mask dictionary again after another state removed it', () => {
    const bytes = statesPage(['<</SMask/None>>', '<</SMask<</S/Alpha/G 301 0 R>>>>'], `/G1 gs ${STROKE} /G0 gs ${STROKE} /G1 gs ${STROKE}`, [FORM_GROUP]);
    const run = handled(bytes, 2, 'stroke');
    expect({ reads: run.reads, masked: run.painted.map(({ state }) => state.softMask !== undefined) }).toStrictEqual({
      reads: [1, 2],
      masked: [true, false, true],
    });
  });

  // Table 58, Font: the state selects its font as Tf does, after a Tf selected another.
  it('selects its font again', () => {
    const text = 'BT 10 10 Td (A) Tj ET';
    const bytes = textPdfBytes({
      pages: [{ content: `/G0 gs ${text} /F2 9 Tf ${text} /G0 gs ${text}`, resources: '/ExtGState<</G0 100 0 R>>/Font<</F2 111 0 R>>' }],
      objects: [
        { number: 100, body: '<</Font[110 0 R 12]>>' },
        { number: 110, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 111, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
      ],
    });
    const run = handled(bytes, 1, 'text');
    expect({ reads: run.reads, fontKeys: run.fontKeys, sizes: run.painted.map(({ state }) => state.fontSize) }).toStrictEqual({
      reads: [1],
      fontKeys: ['110.0', '111.0', '110.0'],
      sizes: [12, 9, 12],
    });
  });

  // 11.3.5: a BM that names no blend mode is read differently by renderers while a blend mode other than Normal is current.
  it('reports a blend mode it names none of against the current one', () => {
    const bytes = statesPage(['<</BM/Unknown>>', '<</BM/Multiply>>'], `/G0 gs ${STROKE} /G1 gs ${STROKE} /G0 gs ${STROKE}`);
    const run = handled(bytes, 2, 'stroke');
    expect({ reads: run.reads, ambiguities: run.ambiguities, blendModes: run.painted.map(({ state }) => state.blendMode) }).toStrictEqual({
      reads: [1, 1],
      ambiguities: [expect.stringContaining('BM names no blend mode while Multiply is current')],
      blendModes: ['Normal', 'Multiply', 'Normal'],
    });
  });
});

// 7.8.3 reads a form without Resources in the page's resources, and renderers read it in the stream drawing it; walkPaints reports a resource that differs between the two at each gs that selects it, kept or not.
describe('a form without resources of its own', () => {
  it('reads a state again where the stream drawing it names another', () => {
    const bytes = textPdfBytes({
      pages: [{ content: '/F Do /X Do', resources: '/ExtGState<</G0 100 0 R>>/XObject<</F 200 0 R/X 201 0 R>>' }],
      objects: [
        { number: 100, body: '<</LW 2>>' },
        { number: 101, body: '<</LW 3>>' },
        { number: 200, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]', `/G0 gs ${STROKE}`) },
        { number: 201, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]/Resources<</ExtGState<</G0 101 0 R>>/XObject<</F 200 0 R>>>>', '/F Do') },
      ],
    });
    let paints = 0;
    const result = walkPaints(loadDocument(bytes), 0, () => {
      paints++;
      return undefined;
    });
    expect({ paints, differs: result.warnings.filter(({ code }) => code === 'renderers-differ').map(({ detail }) => detail) }).toStrictEqual({
      paints: 2,
      differs: [expect.stringContaining('the ExtGState resource G0 differs in the stream drawing this one')],
    });
  });
});

const widths = (count: number): Array<string> => Array.from({ length: count }, (_, index) => `<</LW ${String(index + 1)}>>`);

describe('the states each call keeps', () => {
  // Each call gives the reads of the states made while the page's content is interpreted: walkPaints reads every object it read again after the walk, so its reads are taken at the stroke, which follows every gs.
  it.each([
    [
      'renderPage',
      (document: LoadedDocument, reads: ReadonlyMap<number, number>) => {
        renderPage(document, 0, { size: { kind: 'fit', width: 8, height: 8 } });
        return new Map(reads);
      },
    ],
    [
      'walkPaints',
      (document: LoadedDocument, reads: ReadonlyMap<number, number>) => {
        let atStroke = new Map<number, number>();
        walkPaints(document, 0, () => {
          atStroke = new Map(reads);
          return undefined;
        });
        return atStroke;
      },
    ],
    [
      'extractText',
      (document: LoadedDocument, reads: ReadonlyMap<number, number>) => {
        extractText(document, 0);
        return new Map(reads);
      },
    ],
  ])(
    '%s keeps 4,096 states and reads the 4,097th again',
    (_name, call) => {
      for (const { count, read } of [
        { count: 4096, read: 1 },
        { count: 4097, read: 2 },
      ]) {
        const { document, reads } = counted(statesPage(widths(count), `${rounds(count, 2)}${STROKE}`));
        expect(new Set(stateReads(call(document, reads), count))).toStrictEqual(new Set([read]));
      }
    },
    60_000,
  );

  // After the walk, walkPaints asks ObjectStore.spelling how the source writes each object it read, which reads again each one the store no longer keeps; the store remembers the answer, so a later walk of the same document reads none again. G2, parsed last, is still held for the call, so only G0 and G1 are read again.
  it('walkPaints reads each state once during the walk, and after it reads again only the states the store dropped, on the first walk of a document', () => {
    const { document, reads } = counted(statesPage(STATES.slice(0, 3), rounds(3, 3, STROKE)));
    const walkReads = () => {
      const before = stateReads(reads, 3);
      let atLastPaint = before;
      walkPaints(document, 0, () => {
        atLastPaint = stateReads(reads, 3);
        return undefined;
      });
      const after = stateReads(reads, 3);
      return [atLastPaint.map((count, index) => count - (before[index] ?? 0)), after.map((count, index) => count - (atLastPaint[index] ?? 0))];
    };
    expect([walkReads(), walkReads()]).toStrictEqual([
      [
        [1, 1, 1],
        [1, 1, 0],
      ],
      [
        [1, 1, 1],
        [0, 0, 0],
      ],
    ]);
  });

  // scaledCount(4096, keptStateScaleBytes) is 4 at 32,768 and 3 at 24,576.
  it('renderPage keeps the states keptStateScaleBytes scales and draws the same pixels past them', () => {
    const bytes = statesPage(STATES, rounds(4, 3, STROKE));
    const rendered = (keptStateScaleBytes: number) => {
      const { document, reads } = counted(bytes);
      const { rgba } = renderPage(document, 0, { size: { kind: 'fit', width: 20, height: 20 }, keptStateScaleBytes });
      return { reads: stateReads(reads, 4), rgba };
    };
    const kept = rendered(32_768);
    const past = rendered(24_576);
    expect([kept.reads, past.reads]).toStrictEqual([
      [1, 1, 1, 1],
      [3, 3, 3, 3],
    ]);
    expect(kept.rgba).toStrictEqual(past.rgba);
  });
});
