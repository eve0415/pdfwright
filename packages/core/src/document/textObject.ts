import type { EncodedGlyphRun, GlyphCluster } from '../font/embed/glyphRun.ts';
import type { PreparedText } from '../font/embed/textRun.ts';
import type { MissingGlyph } from '../font/fontFile/horizontalRun.ts';
import type { TextOptions } from '../font/fontFile/textOptions.ts';
import type { ContentNumber, PaintOptions } from './contentBuilder.ts';
import type { DrawGlyphsOptions } from './drawGlyphs.ts';
import type { PdfFont } from './fontRecord.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { shownValue } from '../error/shownValue.ts';
import { ValidationError } from '../error/validationError.ts';
import { isVariationSelector } from '../font/fontFile/openTypeInternals.ts';
import { shouldPlaceMarks } from '../font/fontFile/textOptions.ts';
import { add, pt } from '../length/length.ts';

import { actualTextStart, glyphCommands } from './drawGlyphs.ts';

/** Paint, mark placement and missing-glyph options for `show`. */
export interface ShowTextOptions extends PaintOptions, TextOptions {
  /**
   * What `show` does with a character the font maps to no glyph. `throw`, the default, throws MissingGlyphError before anything is written or recorded.
   * `notdef` draws the font's glyph 0 (.notdef) in its place with the advance `textWidth` measures for it, under a code whose ToUnicode text is the character, so `extractText` returns it with `notdef: true` and reason `notdef`, and `matchText` reports the glyph as `missing-glyph`; an unpaired surrogate is drawn the same way with U+FFFD as its text. An unmapped character with the Default_Ignorable_Code_Point property, such as U+200B, U+200D, U+2060 or U+FEFF, is drawn as nothing, as `textWidth` gives it no advance (UAX #44, 5.3, Table 9); `splitByFont` still reports it as covered by no font, and extraction does not return it, except inside a cluster that `show` writes with ActualText, whose text keeps it. With a vertical handle, .notdef is drawn upright, since it has no vertical alternate.
   * `show` does not report what it replaced: `splitByFont` or `font.hasGlyph` finds such characters beforehand. PDF/A-2 forbids a text-showing operator that references .notdef (ISO 19005-2:2011, 6.2.11.8, as veraPDF rule 6.2.11.8-1 states it); PDF/X-4 (ISO 15930-7) does not.
   * Any other value throws InvalidArgumentError with reason `text-missing-glyph`.
   */
  readonly missingGlyph?: 'throw' | 'notdef';
}

/**
 * Writes the operators of one text object, between the BT and ET that `content.text` writes (ISO 32000-1:2008, 9.4).
 * Text is filled with the current nonstroking colour in text rendering mode 0. In `show`, each advancing glyph adds its measured width and the character spacing, scaled by the horizontal scaling.
 */
export interface TextBuilder {
  /**
   * Draws already-shaped clusters of an embedded font in logical source order, including right-to-left runs. The caller supplies original glyph IDs, including 0 for .notdef, and X/Y advances and offsets in font units, with positive Y upward.
   * Does no shaping, GSUB/GPOS reading, bidirectional reordering, line breaking or fallback; keep reordered glyphs in one cluster.
   * Selects the font and size with Tf and sets character spacing and rise to 0, horizontal scaling to 100 and rendering mode to 0; options.matrix starts the run independently of earlier text positioning and defaults to identity.
   * Writes Tm and Tj per glyph (ISO 32000-1:2008, 9.4.2–9.4.4), ending with both the pen and line origin at the sum of advances; offsets do not move the pen, and subsequent show or move starts there.
   * The matrix and size are rounded to the content's fractionDigits before computing positions, then each position is rounded independently. All glyph measurements, matrix components and emitted positions must be finite with magnitude at most 2,147,483,647, and size must be positive at that precision.
   * One-glyph clusters use ToUnicode (9.10.3); multi-glyph clusters use one ActualText span (14.9.4), requiring PDF 1.4, with no individual Unicode mappings; extractText exposes the source through its actualText spans once per cluster.
   * Fixed limits: 65,535 glyphs and 1 MiB of source UTF-16 bytes per call, 256 UTF-16 code units per cluster, and 65,535 distinct glyph-and-text pairs (65,534 for a font with CFF outlines) and 1 MiB of retained UTF-16 mapping bytes per embedded font, shared with show; a CFF font's program also holds at most its `CFF ` table's length in charstrings, one for each pair. Excess throws ResourceLimitError with reason glyph-run-glyphs, glyph-run-text, glyph-cluster-text, font-character-codes, font-unicode-bytes or font-program-bytes respectively. A glyph of a name-keyed CFF font, or its .notdef, whose charstring ends with the seac form of endchar or calls a subroutine by a computed number throws UnsupportedFeatureError reason font-cff-seac when a call first draws it, and one whose walk stops before its end throws ParseError reason font-invalid or, past its step budget, ResourceLimitError reason font-charstring-steps, as embedFont describes.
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
   * Shows text with the same advances and canonical composition as `textWidth`.
   * With marks: 'place' (the default), uncomposed attached nonspacing and enclosing marks are centred on the base's ink with zero advance and no character spacing. Kana voicing marks use the font's offset from the base origin and shift left by any amount their ink extends past the base's advance. Zero-advance voicing marks start at the end of the base's advance before that adjustment. Above and Below marks stack with a gap of 1/16 em when the glyphs have bounds. When the base has no bounds, the first mark with bounds on each side keeps its nominal vertical position and anchors that side. A TrueType glyph's bounds are those its `glyf` header states, and a CFF glyph's those of the curves and lines its charstring draws; a CFF glyph whose charstring embedFont's walk stops in has none, nor does one whose ink is wider or taller than 16 ems or has an edge more than 16 ems from the glyph origin. Plain-text extraction may insert a space before a positioned cluster that follows another glyph on its line.
   * With marks: 'leave', these marks draw after the base at their nominal advances, preserving the source text without the space introduced by positioning. An invalid marks value throws InvalidArgumentError with reason text-marks.
   * NFC is confined to clusters with attached nonspacing or enclosing marks and code points assigned by Unicode 16.0. It preserves singleton mappings and explicit variation sequences. A variation selector with nothing before it is dropped.
   * Uses two-byte codes in strings of at most 32,767 bytes (Annex C, Table C.1) with Tj and TJ (9.4.3). Uses ActualText for clusters with positioned marks or multiple glyphs after composition, and ToUnicode for other glyphs.
   * A combining cluster over 256 UTF-16 code units throws ResourceLimitError with reason glyph-cluster-text. Unmapped characters, including default-ignorable characters and unpaired surrogates, throw MissingGlyphError before `show` writes text or records glyphs, unless missingGlyph is 'notdef'.
   * Reads no GSUB, GPOS or GDEF and applies no kerning or ligatures. Use `drawGlyphs` for fully shaped text.
   * White paint that overprint mode 1 would leave invisible throws ValidationError reason `invisible-overprint`, as `fill` does, unless acknowledged.
   */
  show: (text: string, options?: ShowTextOptions) => void;
  /** Sets the character spacing with Tc (9.3.2), in unscaled text space units. */
  characterSpacing: (spacing: ContentNumber) => void;
  /** Sets the horizontal scaling with Tz (9.3.4), in percent of the normal width. */
  horizontalScaling: (percent: ContentNumber) => void;
  /** Sets the text rise with Ts (9.3.7), in unscaled text space units. */
  rise: (rise: ContentNumber) => void;
}

/** The written text state values (ISO 32000-1:2008, 9.3, Table 104), or 'inherited' when a form or append starts with unknown values. */
export interface TextStateKnowledge {
  characterSpacing: string;
  horizontalScaling: string;
  rise: string;
  renderMode: string;
}

/** What a text object needs from the content builder that opens it. */
export interface TextObjectContext {
  readonly push: (command: string) => void;
  readonly number: (value: ContentNumber) => string;
  /** The current text state knowledge, which the text object updates. */
  readonly state: () => TextStateKnowledge;
  readonly registerFont: (font: PdfFont) => string;
  readonly prepareText: (font: PdfFont, text: string, placeMarks: boolean, missingGlyph: MissingGlyph) => PreparedText;
  readonly prepareGlyphs: (font: PdfFont, clusters: ReadonlyArray<GlyphCluster>) => EncodedGlyphRun;
  /** Throws for a fill that is invisible white, and otherwise returns what records any requirement on inherited state, to call once the paint is written. */
  readonly checkFill: (options: PaintOptions | undefined) => () => void;
}

const missingGlyphMode = (value: unknown): MissingGlyph => {
  if (value === undefined || value === 'throw') {
    return 'throw';
  }
  if (value === 'notdef') {
    return 'notdef';
  }
  throw new InvalidArgumentError(`missingGlyph ${shownValue(value)} is neither 'throw' nor 'notdef'`, 'text-missing-glyph');
};

// ISO 32000-1:2008, Annex C, Table C.1 limits a string to 32,767 bytes, which holds 16,383 two-byte codes.
const MAX_STRING_CODES = 16_383;
const hasShowableText = (text: string): boolean => {
  for (const character of text) {
    if (!isVariationSelector(character.codePointAt(0) ?? 0)) {
      return true;
    }
  }
  return false;
};

// The initial value of each parameter (Table 104 and 9.3.6), written in the order the setters list them.
const RESETS = [
  ['characterSpacing', '0', 'Tc'],
  ['horizontalScaling', '100', 'Tz'],
  ['rise', '0', 'Ts'],
  ['renderMode', '0', 'Tr'],
] as const;

const hexBytes = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return text;
};

const showCommands = (run: PreparedText, spacing: string, rise: string, size: number, number: TextObjectContext['number']): Array<string> => {
  const commands: Array<string> = [];
  const showCodes = (from: number, to: number): void => {
    for (let start = from; start < to; start += MAX_STRING_CODES) {
      commands.push(`<${hexBytes(run.codes.subarray(2 * start, 2 * Math.min(start + MAX_STRING_CODES, to)))}> Tj\n`);
    }
  };
  let next = 0;
  for (const span of run.spans) {
    showCodes(next, span.start);
    commands.push(actualTextStart(span.text));
    if (span.marks.length > 0) {
      if (spacing !== '0') {
        commands.push('0 Tc\n');
      }
      let currentRise = rise;
      // ISO 32000-1:2008, 9.4.3–9.4.4: TJ moves the pen in thousandths of an em and Ts shifts the ink without moving the pen or line matrix.
      // Each mark starts and ends at the base's origin.
      for (const [index, mark] of span.marks.entries()) {
        const raised = mark.y === 0 ? rise : number(Number(rise) + (mark.y / 1000) * size);
        if (raised !== currentRise) {
          commands.push(`${raised} Ts\n`);
          currentRise = raised;
        }
        const back = number(-mark.x);
        const correction = number(add(pt(-Number(back)), pt(Number(number(mark.width)))));
        const start = 2 * (span.start + index + 1);
        commands.push(`[${back} <${hexBytes(run.codes.subarray(start, start + 2))}> ${correction}] TJ\n`);
      }
      if (currentRise !== rise) {
        commands.push(`${rise} Ts\n`);
      }
      if (spacing !== '0') {
        commands.push(`${spacing} Tc\n`);
      }
      showCodes(span.start, span.start + 1);
    }
    showCodes(span.marks.length === 0 ? span.start : span.start + span.marks.length + 1, span.end);
    commands.push('EMC\n');
    next = span.end;
  }
  showCodes(next, run.codes.length / 2);
  return commands;
};

/** Writes BT, runs `draw` with a text builder that is usable only while it runs, and writes ET. */
export const writeTextObject = (context: TextObjectContext, draw: (text: TextBuilder) => void): void => {
  const { push, number } = context;
  let open = true;
  let font: PdfFont | undefined;
  let fontSize = 0;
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
      const written = number(value);
      push(`${written} ${name}\n`);
      context.state()[key] = written;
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
      fontSize = Number(commands.size);
      const state = context.state();
      for (const [key, value] of RESETS) {
        state[key] = value;
      }
    },
    font: (selected: PdfFont, size: ContentNumber): void => {
      live();
      const name = context.registerFont(selected);
      const written = number(size);
      push(`/${name} ${written} Tf\n`);
      font = selected;
      fontSize = Number(written);
    },
    matrix: (...matrix: [ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber, ContentNumber]): void => {
      live();
      operator('Tm', matrix);
    },
    move: (tx: ContentNumber, ty: ContentNumber): void => {
      live();
      operator('Td', [tx, ty]);
    },
    show: (text: string, options?: ShowTextOptions): void => {
      live();
      const placeMarks = shouldPlaceMarks(options?.marks);
      const missingGlyph = missingGlyphMode(options?.missingGlyph);
      if (font === undefined) {
        throw new ValidationError('a text object shows text only after font sets one in it', 'text-object');
      }
      // A string of variation selectors alone shows nothing (show drops a selector with nothing before it), so it is not checked as paint.
      if (!hasShowableText(text)) {
        return;
      }
      // prepareText records nothing until commit, and text whose characters all draw nothing, such as unmapped default-ignorables under missingGlyph notdef, yields no codes and is not checked as paint.
      const run = context.prepareText(font, text, placeMarks, missingGlyph);
      if (run.codes.length === 0) {
        return;
      }
      // Rendering mode 0 fills the glyphs (9.3.6, Table 106), so text is checked as a fill is, before anything is recorded, and the check is recorded only for text that paints.
      const record = context.checkFill(options);
      const state = context.state();
      const commands = showCommands(
        run,
        state.characterSpacing === 'inherited' ? '0' : state.characterSpacing,
        state.rise === 'inherited' ? '0' : state.rise,
        fontSize,
        number,
      );
      run.commit();
      record();
      for (const [key, value, operator] of RESETS) {
        if (state[key] === 'inherited') {
          push(`${value} ${operator}\n`);
          state[key] = value;
        }
      }
      for (const command of commands) {
        push(command);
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
