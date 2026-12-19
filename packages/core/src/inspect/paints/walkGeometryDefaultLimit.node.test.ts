import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { walkGeometry } from './walkGeometry.ts';

// A form whose one path holds 4,092 points and whose BBox clip holds 4, drawn `draws` times: about 4,200,000 operations, which only the node project runs in its time.
const formDrawn = (draws: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/F Do '.repeat(draws), resources: '/XObject<</F 100 0 R>>' }],
    objects: [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', `${'0 0 1 1 re '.repeat(1023)}f`) }],
  });

describe('maxPathPoints', () => {
  it('walks 16,777,216 points by default and refuses one path more', { timeout: 120_000 }, () => {
    const atBound = walkGeometry(loadDocument(formDrawn(4096)), 0, () => undefined);
    expect([atBound.paints, atBound.complete]).toStrictEqual([4096, true]);
    let refused: unknown;
    try {
      walkGeometry(loadDocument(formDrawn(4097)), 0, () => undefined);
    } catch (error: unknown) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused).toStrictEqual(expect.objectContaining({ reason: 'max-path-points' }));
  });
});
