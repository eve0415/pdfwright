import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { formatNumber } from '../../number/formatNumber.ts';
import { lockedRealPrecision, pdfArray, pdfInteger, pdfReal } from '../../object/pdfObject.ts';

/** A CIDFont's DW and W entries (ISO 32000-1:2008, 9.7.4.3 and Table 117). */
export interface CidWidths {
  readonly defaultWidth: number;
  readonly widths: Array<PdfDirectObject>;
}

/** A CIDFont's DW2 and W2 entries (ISO 32000-1:2008, 9.7.4.3 and Table 117). */
export interface CidVerticalMetrics {
  readonly defaultVertical: PdfDirectObject;
  readonly verticals: Array<PdfDirectObject>;
}

/** A glyph's vertical metrics in glyph space (1000 units to the em): the vertical displacement w1y, negative downward, and the y of the position vector, the vertical origin above the horizontal one. */
export interface GlyphVerticalMetrics {
  readonly w1: number;
  readonly vy: number;
}

/** Scales the font's metrics to 1000 units per em, with the defaults of ISO 32000-1:2008, 9.7.4.3 for unavailable values. */
export const glyphVerticalMetrics = (font: OpenTypeFont, glyph: number, scale: number): GlyphVerticalMetrics => {
  const metrics = font.verticalMetrics(glyph);
  return {
    w1: metrics === undefined ? -1000 : -metrics.advanceHeight * scale,
    vy: metrics?.originY === undefined ? 880 : metrics.originY * scale,
  };
};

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
// Each CID's values are written as its token, the values written alike with a space between them, so a run's tokens decide the shortest writing whatever each value is.
const writeRun = (first: number, values: ReadonlyArray<ReadonlyArray<PdfDirectObject>>, tokens: ReadonlyArray<string>, items: Array<PdfDirectObject>): void => {
  const count = values.length;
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
      items.push(pdfInteger(first + start), pdfInteger(first + end - 1), ...(values[start] ?? []));
    } else {
      items.push(pdfInteger(first + start), pdfArray(values.slice(start, end).flat()));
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
        run.map(width => [real(width)]),
        run.map(width => formatNumber(width, fractionDigits)),
        items,
      );
      runStart = -1;
    }
  }
  return { defaultWidth, widths: items };
};

const lockedReal = (value: number, digits: number): PdfDirectObject => ({ ...pdfReal(value), [lockedRealPrecision]: digits });

/**
 * DW2 and W2 for CIDs 1 to verticals.length, whose metrics are verticals[cid − 1] and whose horizontal displacements are written as writtenWidths[cid − 1], as `cidWidths` writes them.
 * Every value is written locked to its precision, so that drawGlyphs can place a glyph by the position vector a reader takes from them: w1y and vy at fractionDigits, as W is written, and vx, half a written width, at one digit more, which writes it exactly up to the 10 digits a PDF real is written with at most.
 * DW2 is the most frequent pair of written vy and w1y, ties going to the pair of the lowest CID, or the table's default of [880 −1000] with no CIDs. A CID is left to DW2 only when its written vy and w1y are DW2's, since DW2's vx of half the CID's width (9.7.4.3) is then its own; W2 lists every other CID, choosing between the two forms of 9.7.4.3 so that the array is as short as it is written.
 */
export const cidVerticalMetrics = (
  verticals: ReadonlyArray<GlyphVerticalMetrics>,
  writtenWidths: ReadonlyArray<number>,
  fractionDigits: number,
): CidVerticalMetrics => {
  const halfDigits = Math.min(fractionDigits + 1, 10);
  const keys = verticals.map(({ w1, vy }) => `${formatNumber(vy, fractionDigits)} ${formatNumber(w1, fractionDigits)}`);
  // Each pair's count and its lowest CID − 1, in the order the pairs first appear.
  const counts = new Map<string, { count: number; first: number }>();
  for (const [index, key] of keys.entries()) {
    const entry = counts.get(key);
    counts.set(key, { count: (entry?.count ?? 0) + 1, first: entry?.first ?? index });
  }
  let best: number | undefined;
  let bestCount = 0;
  for (const { count, first } of counts.values()) {
    if (count > bestCount) {
      best = first;
      bestCount = count;
    }
  }
  const chosen = best === undefined ? undefined : verticals[best];
  const defaultVertical = pdfArray(
    chosen === undefined ? [pdfInteger(880), pdfInteger(-1000)] : [lockedReal(chosen.vy, fractionDigits), lockedReal(chosen.w1, fractionDigits)],
  );
  const defaultKey = best === undefined ? undefined : keys[best];
  const items: Array<PdfDirectObject> = [];
  let runStart = -1;
  for (let index = 0; index <= verticals.length; index++) {
    const listed = index < verticals.length && keys[index] !== defaultKey;
    if (listed && runStart < 0) {
      runStart = index;
    }
    if (!listed && runStart >= 0) {
      const values: Array<ReadonlyArray<PdfDirectObject>> = [];
      const tokens: Array<string> = [];
      for (let cid = runStart; cid < index; cid++) {
        const { w1, vy } = verticals[cid] ?? { w1: 0, vy: 0 };
        const vx = (writtenWidths[cid] ?? 0) / 2;
        values.push([lockedReal(w1, fractionDigits), lockedReal(vx, halfDigits), lockedReal(vy, fractionDigits)]);
        tokens.push(`${formatNumber(w1, fractionDigits)} ${formatNumber(vx, halfDigits)} ${formatNumber(vy, fractionDigits)}`);
      }
      writeRun(runStart + 1, values, tokens, items);
      runStart = -1;
    }
  }
  return { defaultVertical, verticals: items };
};
