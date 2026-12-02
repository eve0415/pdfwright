import type { EncodedGlyphRun, GlyphCluster } from '../font/embed/glyphRun.ts';
import type { ContentNumber, PaintOptions } from './contentBuilder.ts';
import type { DrawGlyphsOptions } from './drawGlyphs.ts';
import type { PdfFont } from './fontRecord.ts';

import { ValidationError } from '../error/validationError.ts';
import { isVariationSelector } from '../font/fontFile/trueTypeInternals.ts';

import { glyphCommands } from './drawGlyphs.ts';

/**
 * Writes the operators of one text object, between the BT and ET that `content.text` writes (ISO 32000-1:2008, 9.4).
 * Text is filled with the current nonstroking colour, in text rendering mode 0, and `show` is not kerned: each glyph advances by its width as `textWidth` measures it, plus the character spacing, scaled by the horizontal scaling.
 */
export interface TextBuilder {
  /**
   * Draws already-shaped clusters of an embedded font in logical source order, including right-to-left runs. The caller supplies original glyph IDs, including 0 for .notdef, and X/Y advances and offsets in font units, with positive Y upward.
   * Does no shaping, GSUB/GPOS reading, bidirectional reordering, line breaking or fallback; keep reordered glyphs in one cluster.
   * Selects the font and size with Tf and sets character spacing and rise to 0, horizontal scaling to 100 and rendering mode to 0; options.matrix starts the run independently of earlier text positioning and defaults to identity.
   * Writes Tm and Tj per glyph (ISO 32000-1:2008, 9.4.2–9.4.4), ending with both the pen and line origin at the sum of advances; offsets do not move the pen, and subsequent show or move starts there.
   * The matrix and size are rounded to the content's fractionDigits before computing positions, then each position is rounded independently. All glyph measurements, matrix components and emitted positions must be finite with magnitude at most 2,147,483,647, and size must be positive at that precision.
   * One-glyph clusters use ToUnicode (9.10.3); multi-glyph clusters use one ActualText span (14.9.4), requiring PDF 1.4, with no individual Unicode mappings; extractText exposes the source through its actualText spans once per cluster.
   * Fixed limits: 65,535 glyphs and 1 MiB of source UTF-16 bytes per call, 256 UTF-16 code units per cluster, and 65,535 distinct glyph-and-text pairs and 1 MiB of retained UTF-16 mapping bytes per embedded font, shared with show. Excess throws ResourceLimitError with reason glyph-run-glyphs, glyph-run-text, glyph-cluster-text, font-character-codes or font-unicode-bytes respectively.
   * A font handle from another document throws InvalidArgumentError with reason glyph-font. Other argument errors use glyph-id, glyph-position, glyph-cluster or glyph-source-text. Composite and invisible-overprint checks are the same as show.
   * An empty run changes nothing; failure leaves earlier content, CIDs and text state intact.
   */
  drawGlyphs: (font: PdfFont, clusters: ReadonlyArray<GlyphCluster>, options: DrawGlyphsOptions) => void;
  /** Sets the font and size with Tf (9.3.1); a text object needs this or `drawGlyphs` before its first `show`, even when an earlier text object set one. */
  font: (font: PdfFont, size: ContentNumber) => void;
  /** Sets the text matrix and the text line matrix with Tm (9.4.2). */
  matrix: (...matrix: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber]) => void;
  /** Moves to the start of the next line, offset from the start of the current one, with Td (9.4.2). */
  move: (tx: ContentNumber, ty: ContentNumber) => void;
  /**
   * Shows a string with Tj (9.4.3), as two-byte codes in hexadecimal strings of at most 16,383 codes each (Annex C, Table C.1).
   * Each character, or character and the variation selector after it, is drawn with the glyph `textWidth` measures; a variation selector with nothing before it is dropped. A code point the font does not map, including an unpaired surrogate, throws MissingGlyphError before anything is written or recorded.
   * White paint that overprint mode 1 would leave invisible throws ValidationError reason `invisible-overprint`, as `fill` does, unless acknowledged.
   */
  show: (text: string, options?: PaintOptions) => void;
  /** Sets the character spacing with Tc (9.3.2), in unscaled text space units. */
  characterSpacing: (spacing: ContentNumber) => void;
  /** Sets the horizontal scaling with Tz (9.3.4), in percent of the normal width. */
  horizontalScaling: (percent: ContentNumber) => void;
  /** Sets the text rise with Ts (9.3.7), in unscaled text space units. */
  rise: (rise: ContentNumber) => void;
}

/** The text state parameters content may write (ISO 32000-1:2008, 9.3, Table 104): known once set or at their initial values, or inherited from the content that invokes a form or precedes an append. */
export interface TextStateKnowledge {
  characterSpacing: 'known' | 'inherited';
  horizontalScaling: 'known' | 'inherited';
  rise: 'known' | 'inherited';
  renderMode: 'known' | 'inherited';
}

/** What a text object needs from the content builder that opens it. */
export interface TextObjectContext {
  readonly push: (command: string) => void;
  readonly number: (value: ContentNumber) => string;
  /** The current text state knowledge, which the text object updates. */
  readonly state: () => TextStateKnowledge;
  readonly registerFont: (font: PdfFont) => string;
  readonly encode: (font: PdfFont, text: string) => Uint8Array;
  readonly prepareGlyphs: (font: PdfFont, clusters: ReadonlyArray<GlyphCluster>) => EncodedGlyphRun;
  /** Throws for a fill that is invisible white, and otherwise returns what records any requirement on inherited state, to call once the paint is written. */
  readonly checkFill: (options: PaintOptions | undefined) => () => void;
}

// ISO 32000-1:2008, Annex C, Table C.1 limits a string to 32,767 bytes, which holds 16,383 two-byte codes.
const MAX_STRING_CODES = 16_383;

// The initial value of each parameter (Table 104 and 9.3.6), written in the order the setters list them.
const RESETS = [
  ['characterSpacing', '0 Tc'],
  ['horizontalScaling', '100 Tz'],
  ['rise', '0 Ts'],
  ['renderMode', '0 Tr'],
] as const;

const hexBytes = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return text;
};

/** Writes BT, runs `draw` with a text builder that is usable only while it runs, and writes ET. */
export const writeTextObject = (context: TextObjectContext, draw: (text: TextBuilder) => void): void => {
  const { push, number } = context;
  let open = true;
  let font: PdfFont | undefined;
  const live = (): void => {
    if (!open) {
      throw new ValidationError('a text builder can be used only inside its text callback', 'text-object');
    }
  };
  const operator = (operator: string, operands: ReadonlyArray<ContentNumber>): void => {
    push(`${operands.map(value => number(value)).join(' ')} ${operator}\n`);
  };
  const setting =
    (key: keyof TextStateKnowledge, name: string) =>
    (value: ContentNumber): void => {
      live();
      operator(name, [value]);
      context.state()[key] = 'known';
    };
  const builder: TextBuilder = Object.freeze({
    drawGlyphs: (selected: PdfFont, clusters: ReadonlyArray<GlyphCluster>, options: DrawGlyphsOptions): void => {
      live();
      const run = context.prepareGlyphs(selected, clusters);
      const commands = glyphCommands(run, options, number);
      if (run.clusters.length === 0) {
        return;
      }
      const record = context.checkFill(options);
      const name = context.registerFont(selected);
      run.commit();
      record();
      push(`/${name} ${commands.size} Tf\n0 Tc\n100 Tz\n0 Ts\n0 Tr\n${commands.content}`);
      font = selected;
      const state = context.state();
      for (const [key] of RESETS) {
        state[key] = 'known';
      }
    },
    font: (selected: PdfFont, size: ContentNumber): void => {
      live();
      const name = context.registerFont(selected);
      push(`/${name} ${number(size)} Tf\n`);
      font = selected;
    },
    matrix: (...matrix: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber]): void => {
      live();
      operator('Tm', matrix);
    },
    move: (tx: ContentNumber, ty: ContentNumber): void => {
      live();
      operator('Td', [tx, ty]);
    },
    show: (text: string, options?: PaintOptions): void => {
      live();
      if (font === undefined) {
        throw new ValidationError('a text object shows text only after font sets one in it', 'text-object');
      }
      // A string of variation selectors alone shows nothing (show drops a selector with nothing before it), so it is not checked as paint.
      if (!Array.from(text).some(character => !isVariationSelector(character.codePointAt(0) ?? 0))) {
        return;
      }
      // Rendering mode 0 fills the glyphs (9.3.6, Table 106), so text is checked as a fill is, before anything is recorded, and the check is recorded only for text that paints.
      const record = context.checkFill(options);
      const codes = context.encode(font, text);
      if (codes.length === 0) {
        return;
      }
      record();
      const state = context.state();
      for (const [key, reset] of RESETS) {
        if (state[key] === 'inherited') {
          push(`${reset}\n`);
          state[key] = 'known';
        }
      }
      for (let start = 0; start < codes.length; start += 2 * MAX_STRING_CODES) {
        push(`<${hexBytes(codes.subarray(start, start + 2 * MAX_STRING_CODES))}> Tj\n`);
      }
    },
    characterSpacing: setting('characterSpacing', 'Tc'),
    horizontalScaling: setting('horizontalScaling', 'Tz'),
    rise: setting('rise', 'Ts'),
  });
  push('BT\n');
  try {
    draw(builder);
  } finally {
    open = false;
  }
  push('ET\n');
};
