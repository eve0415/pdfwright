import type { FlatPath, HeldRecords } from '../path.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { imageBytesBudget, processedBytesBudget, sourceReadBytesBudget, structureBytesBudget } from '../../error/workBudget.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { withBudgets } from '../../operation/operation.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderCharges } from '../renderCharges.ts';
import { RenderMemory } from '../renderMemory.ts';
import { renderPage } from '../renderPage.ts';
import { strokePath } from '../stroke.ts';

import { withWork } from './pageRender.ts';

const line = (from: number, to: number): FlatPath => ({
  subpaths: [{ start: { x: from, y: 0 }, points: [{ x: to, y: 0 }], closed: false }],
  fillRule: 'nonzero',
});

// A real numeral of `digits` followed by `zeros` zeros, since content numbers have no exponent and an integer past 2^53 − 1 is invalid.
const big = (digits: string, zeros: number): string => `${digits}${'0'.repeat(zeros)}.`;

// The page is 4 by 4 points at one pixel a point; the fill after Q covers columns and rows 1 and 2.
const renderStroke = (content: string) =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content: `q ${content} Q 1 1 2 2 re f`, entries: '/CropBox[0 0 4 4]' }] })), 0, {
    size: { kind: 'resolution', pixelsPerInch: 72 },
  });

describe('a stroke whose matrix is not finite', () => {
  it.each([
    // 1e200 × 1e200 overflows, so the second cm makes the CTM's entries infinite.
    ['matrix entries are', `${big('1', 200)} 0 0 ${big('1', 200)} 0 0 cm ${big('1', 200)} 0 0 ${big('1', 200)} 0 0 cm`, 'The stroke matrix must be finite.'],
    // The entries ±1.5e308 are finite, but the matrix scales by 1.5e308 × √2, past the largest double.
    ['matrix scale is', `${big('15', 307)} ${big('15', 307)} -${big('15', 307)} ${big('15', 307)} 0 0 cm`, 'The stroke matrix must have a finite scale.'],
  ])('skips a stroke whose %s not finite with a warning without a reason, and draws the fill after it', (_name, cm, message) => {
    const page = renderStroke(`${cm} 0 0 m 1 1 l S`);
    expect(page.warnings).toStrictEqual([{ kind: 'paint-not-drawn', detail: `paint 0 is not drawn: ${message}` }]);
    const ink = Array.from({ length: 16 }, (_, pixel) => (page.rgba[pixel * 4] === 0 ? '#' : '.')).join('');
    expect(ink).toBe('.....##..##.....');
  });
});

describe('withWork', () => {
  it('charges the segments counted before a budget stopped the work and reports the budget that stopped it', () => {
    // A round dot of radius 1 at 2^60 keeps its first point, a segment, and drops its 32 arc points, each charged as it is dropped.
    const centre = { x: 2 ** 60, y: 2 ** 60 };
    const dot: FlatPath = { subpaths: [{ start: centre, points: [centre], closed: false }], fillRule: 'nonzero' };
    // The meter lies inside a budget with 8 bytes less room, which the 32nd arc point passes; the segment charged afterwards passes the meter's own limit too.
    const outer = structureBytesBudget(31 * 16);
    const meter = processedBytesBudget(31 * 16 + 8, [outer]);
    let thrown: unknown;
    try {
      withBudgets({ meter, images: imageBytesBudget(0), sourceReads: sourceReadBytesBudget(0), charged: new WeakSet(), sourceAllowances: new WeakMap() }, () =>
        withWork(new RenderCharges(), work => strokePath(dot, { width: 2, cap: 'round' }, work)),
      );
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toMatchObject({ reason: 'max-structure-bytes' });
    expect([meter.used, outer.used]).toStrictEqual([33 * 16, 33 * 16]);
  });

  // A bound of 800 bytes admits the round-capped stroke outline's subpath record, 320 bytes, and five of its segments' records, 96 bytes each, so that the sixth is refused after five segments are counted, with a reservation of one paint's own drawing buffers (RenderMemory) or of the call's (a holder's account).
  it.each([
    ['maxRenderBytes refuses', (): HeldRecords => new RenderMemory({ maxRenderBytes: 800 }), 'max-processed-bytes'],
    [
      'maxHeldBytes refuses, as one paint owns,',
      (): HeldRecords => new RenderMemory({}, new HeldBytes({ maxBytes: 800, reason: 'max-held-bytes', call: 'renderPage' })),
      'max-processed-bytes',
    ],
    [
      'maxHeldBytes refuses, as the call owns,',
      (): HeldRecords => new HeldBytes({ maxBytes: 800, reason: 'max-held-bytes', call: 'renderPage' }).account('The records'),
      'max-held-bytes',
    ],
  ])('charges the work counted before %s the records, reporting a budget the charge passes unless the refusal ends the call', (_name, held, reason) => {
    // The meter has no room, so that charging the segments counted passes it.
    const meter = processedBytesBudget(0);
    let thrown: unknown;
    try {
      withBudgets({ meter, images: imageBytesBudget(0), sourceReads: sourceReadBytesBudget(0), charged: new WeakSet(), sourceAllowances: new WeakMap() }, () =>
        withWork(new RenderCharges(), work => strokePath(line(0, 100), { width: 1, cap: 'round' }, work), held()),
      );
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toMatchObject({ reason });
  });
});
