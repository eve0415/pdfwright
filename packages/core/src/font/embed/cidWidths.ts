import type { PdfDirectObject } from '../../object/pdfObject.ts';

import { formatNumber } from '../../number/formatNumber.ts';
import { lockedRealPrecision, pdfArray, pdfInteger, pdfReal } from '../../object/pdfObject.ts';

/** A CIDFont's DW and W entries (ISO 32000-1:2008, 9.7.4.3 and Table 117). */
export interface CidWidths {
  readonly defaultWidth: number;
  readonly widths: Array<PdfDirectObject>;
}

interface Piece {
  readonly start: number;
  readonly range: boolean;
}

// The DW of the most frequent width, ties going to the smaller; Table 117 makes DW an integer, and with no CIDs it is the table's default of 1000.
const defaultWidthOf = (widths: ReadonlyArray<number>): number => {
  const counts = new Map<number, number>();
  let best: number | undefined;
  let bestCount = 0;
  for (const width of widths) {
    const count = (counts.get(width) ?? 0) + 1;
    counts.set(width, count);
    if (best === undefined || count > bestCount || (count === bestCount && width < best)) {
      best = width;
      bestCount = count;
    }
  }
  return best === undefined ? 1000 : Math.round(best);
};

// The shortest way to write one run of consecutive CIDs, as `c [w1 w2 …]` pieces and `cfirst clast w` pieces whose widths are written alike, counting the bytes of each written token and the spaces between them.
// best[i] is the shortest writing of the run's first i CIDs. An array piece from j costs a term of j alone plus a term of i alone, so one running minimum over j serves every i; a range piece needs j within the stretch of equal tokens that ends at i − 1, so a second running minimum restarts with each stretch. The work is linear in the run.
const writeRun = (
  first: number,
  widths: ReadonlyArray<number>,
  tokens: ReadonlyArray<string>,
  items: Array<PdfDirectObject>,
  real: (width: number) => PdfDirectObject,
): void => {
  const count = widths.length;
  const digits = (index: number): number => String(first + index).length;
  const best = new Float64Array(count + 1);
  const choice: Array<Piece> = [];
  let tokenBytes = 0;
  let arrayMin = Number.POSITIVE_INFINITY;
  let arrayStart = 0;
  let rangeMin = Number.POSITIVE_INFINITY;
  let rangeStart = 0;
  for (let end = 1; end <= count; end++) {
    const last = end - 1;
    const token = tokens[last] ?? '';
    // The pieces may start at the CID just reached: j = end − 1.
    const arrayTerm = (best[last] ?? 0) + digits(last) - tokenBytes - last;
    if (arrayTerm < arrayMin) {
      arrayMin = arrayTerm;
      arrayStart = last;
    }
    if (last === 0 || tokens[last - 1] !== token) {
      rangeMin = Number.POSITIVE_INFINITY;
    }
    const rangeTerm = (best[last] ?? 0) + digits(last);
    if (rangeTerm < rangeMin) {
      rangeMin = rangeTerm;
      rangeStart = last;
    }
    tokenBytes += token.length;
    // c, a space, the brackets, the tokens and the spaces between them, and the space after the piece.
    const arrayCost = arrayMin + tokenBytes + end + 3;
    // cfirst, clast and w, each followed by a space.
    const rangeCost = rangeMin + digits(last) + token.length + 3;
    best[end] = Math.min(arrayCost, rangeCost);
    choice[end] = rangeCost < arrayCost ? { start: rangeStart, range: true } : { start: arrayStart, range: false };
  }
  const pieces: Array<readonly [number, number, boolean]> = [];
  for (let end = count; end > 0;) {
    const piece = choice[end];
    if (piece === undefined) {
      break;
    }
    pieces.push([piece.start, end, piece.range]);
    end = piece.start;
  }
  for (const [start, end, range] of pieces.toReversed()) {
    if (range) {
      items.push(pdfInteger(first + start), pdfInteger(first + end - 1), real(widths[start] ?? 0));
    } else {
      items.push(pdfInteger(first + start), pdfArray(widths.slice(start, end).map(real)));
    }
  }
};

/**
 * DW and W for CIDs 1 to widths.length, whose widths in glyph space (1000 units to the em) are widths[cid − 1].
 * DW is the most frequent width, rounded; W lists every CID whose exact width differs from DW, choosing between the two forms of 9.7.4.3 so that the array is as short as it is written at fractionDigits.
 */
export const cidWidths = (widths: ReadonlyArray<number>, fractionDigits: number, fixedPrecision = false): CidWidths => {
  // A mark's TJ adjustment must match the width the saved CIDFont writes, even if saving later uses a different precision.
  const real = (width: number): PdfDirectObject => (fixedPrecision ? { ...pdfReal(width), [lockedRealPrecision]: fractionDigits } : pdfReal(width));
  const defaultWidth = defaultWidthOf(widths);
  const items: Array<PdfDirectObject> = [];
  let runStart = -1;
  for (let index = 0; index <= widths.length; index++) {
    const listed = index < widths.length && widths[index] !== defaultWidth;
    if (listed && runStart < 0) {
      runStart = index;
    }
    if (!listed && runStart >= 0) {
      const run = widths.slice(runStart, index);
      writeRun(
        runStart + 1,
        run,
        run.map(width => formatNumber(width, fractionDigits)),
        items,
        real,
      );
      runStart = -1;
    }
  }
  return { defaultWidth, widths: items };
};
