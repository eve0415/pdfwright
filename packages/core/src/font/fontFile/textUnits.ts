import type { OpenTypeInternals } from './openTypeInternals.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { hasStableNfc, isDefaultIgnorable, markClass, markPattern } from './markProperties.ts';
import { isVariationSelector, openTypeInternalsOf } from './openTypeInternals.ts';

// ISO 32000-1:2008, 9.10.3: a ToUnicode destination holds at most 512 bytes of UTF-16BE.
export const MAX_CLUSTER_CODE_UNITS = 256;

/** Refuses the text of a cluster longer than MAX_CLUSTER_CODE_UNITS with ResourceLimitError reason `glyph-cluster-text`. */
export const checkClusterText = (length: number): void => {
  if (length > MAX_CLUSTER_CODE_UNITS) {
    throw new ResourceLimitError('glyph-cluster-text', `a cluster exceeds ${String(MAX_CLUSTER_CODE_UNITS)} UTF-16 code units`);
  }
};

/** One unit of text: a code point, or a code point and the variation selector after it, with the glyph that shows it, 0 when the font maps nothing to it. */
export interface TextUnit {
  readonly text: string;
  readonly codePoint: number;
  readonly glyph: number;
  /** The UTF-16 offset of the code point in the text. */
  readonly index: number;
}

const isSurrogate = (codePoint: number): boolean => codePoint >= 0xd8_00 && codePoint <= 0xdf_ff;

/** The glyph of a character alone: what the Unicode subtable maps it to, and 0 for an unpaired surrogate, which is never a character. */
export const baseGlyph = (font: OpenTypeFont, codePoint: number): number => (isSurrogate(codePoint) ? 0 : font.glyphId(codePoint));

/**
 * Whether a unit draws nothing and adds no advance: a character with the Default_Ignorable_Code_Point property that the font leaves unmapped, of which UAX #44, 5.3, Table 9 says that such characters "should be ignored in rendering (unless explicitly supported)".
 * A variant the font's format 14 subtable gives the character is its glyph, and so is drawn.
 */
export const isUnmappedIgnorable = (glyph: number, codePoint: number): boolean => glyph === 0 && isDefaultIgnorable(codePoint);

/**
 * The glyph of a character and the variation selector after it, when the font's format 14 subtable lists the sequence (OpenType 1.9.1, cmap, format 14): the variant of a non-default entry, or the character's own glyph for a default one; undefined when the sequence is not listed or the character is an unpaired surrogate.
 * A variant outside the font is ignored, as `textWidth` ignores it.
 */
const sequenceGlyph = (font: OpenTypeFont, internals: OpenTypeInternals, codePoint: number, selector: number): number | undefined => {
  if (isSurrogate(codePoint)) {
    return undefined;
  }
  const variant = internals.cmap.variant(codePoint, selector);
  if (variant === undefined) {
    return undefined;
  }
  return typeof variant === 'number' && variant > 0 && variant < font.glyphCount ? variant : font.glyphId(codePoint);
};

/**
 * The units of a string, segmented as `textWidth` measures it: a variation selector joins the code point before it, and its glyph is the variant the font's format 14 subtable maps the sequence to, if any, else the code point's own; a selector with no code point before it, or after another selector, is dropped.
 * An unpaired surrogate is never a character, so its glyph is 0 whatever the font maps.
 */
export const textUnits = (text: string, font: OpenTypeFont): Array<TextUnit> => {
  const internals = openTypeInternalsOf(font);
  const units: Array<TextUnit> = [];
  // Whether the last unit can still take a selector.
  let open = false;
  let index = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    const at = index;
    index += character.length;
    if (isVariationSelector(codePoint)) {
      const base = units.at(-1);
      if (open && base !== undefined) {
        const glyph = (internals === undefined ? undefined : sequenceGlyph(font, internals, base.codePoint, codePoint)) ?? base.glyph;
        units[units.length - 1] = { ...base, text: base.text + character, glyph };
      }
      open = false;
      continue;
    }
    units.push({ text: character, codePoint, glyph: baseGlyph(font, codePoint), index: at });
    open = true;
  }
  return units;
};

interface SourceUnit {
  readonly text: string;
  readonly codePoint: number;
  readonly index: number;
  readonly selector: number | undefined;
}

interface SourceCluster {
  readonly text: string;
  readonly units: ReadonlyArray<SourceUnit>;
}

interface ClusterGlyph extends TextUnit {
  readonly mark: boolean;
}

export const hasMarkCodePoints = (text: string): boolean => markPattern.test(text);

/** Groups a base and the marks that follow it across default-ignorable characters, keeping each variation selector with its own character. */
export function* sourceClusters(text: string): Generator<SourceCluster> {
  let units: Array<SourceUnit> = [];
  let start = 0;
  let index = 0;
  let hasBase = false;
  let open = false;
  let unitsLength = 0;
  let lookahead = 0;
  let followedByMark = false;
  for (const character of text) {
    const at = index;
    index += character.length;
    const codePoint = character.codePointAt(0) ?? 0;
    if (units.length > 1) {
      checkClusterText(unitsLength);
    }
    if (isVariationSelector(codePoint)) {
      const unit = units.at(-1);
      if (open && unit !== undefined) {
        units[units.length - 1] = { ...unit, text: unit.text + character, selector: codePoint };
        unitsLength += character.length;
      }
      open = false;
      continue;
    }
    const isMark = markClass(codePoint) !== 0;
    const ignorable = isDefaultIgnorable(codePoint);
    if (!isMark && ignorable && hasBase && at >= lookahead) {
      // Skip each intervening ignorable once, even when several precede the next mark.
      lookahead = index;
      for (let next = text.codePointAt(lookahead); next !== undefined; next = text.codePointAt(lookahead)) {
        if (!isDefaultIgnorable(next) || (markClass(next) !== 0 && !isVariationSelector(next))) {
          break;
        }
        lookahead += next > 0xff_ff ? 2 : 1;
      }
      const next = text.codePointAt(lookahead);
      followedByMark = next !== undefined && markClass(next) !== 0;
    }
    if (!hasBase || (!isMark && !(ignorable && followedByMark))) {
      if (at > start) {
        yield { text: text.slice(start, at), units };
      }
      units = [];
      unitsLength = 0;
      start = at;
      hasBase = !isMark && !ignorable;
    }
    units.push({ text: character, codePoint, index: at, selector: undefined });
    unitsLength += character.length;
    open = true;
  }
  if (units.length > 1) {
    checkClusterText(unitsLength);
  }
  if (index > start) {
    yield { text: text.slice(start, index), units };
  }
}

/**
 * Tells whether a group of `sourceClusters` over the whole text starts at a UTF-16 offset, for offsets asked in increasing order: the grouping of `sourceClusters`, read forward once without collecting units, so with no limit on a group's length.
 */
export const sourceClusterStarts = (text: string): ((offset: number) => boolean) => {
  let index = 0;
  let last = -1;
  let starts = false;
  let hasBase = false;
  let lookahead = 0;
  let followedByMark = false;
  return offset => {
    while (index <= offset && index < text.length) {
      const at = index;
      const codePoint = text.codePointAt(at) ?? 0;
      index += codePoint > 0xff_ff ? 2 : 1;
      last = at;
      if (isVariationSelector(codePoint)) {
        starts = false;
        continue;
      }
      const isMark = markClass(codePoint) !== 0;
      const ignorable = isDefaultIgnorable(codePoint);
      if (!isMark && ignorable && hasBase && at >= lookahead) {
        lookahead = index;
        for (let next = text.codePointAt(lookahead); next !== undefined; next = text.codePointAt(lookahead)) {
          if (!isDefaultIgnorable(next) || (markClass(next) !== 0 && !isVariationSelector(next))) {
            break;
          }
          lookahead += next > 0xff_ff ? 2 : 1;
        }
        const next = text.codePointAt(lookahead);
        followedByMark = next !== undefined && markClass(next) !== 0;
      }
      starts = !hasBase || (!isMark && !(ignorable && followedByMark));
      if (starts) {
        hasBase = !isMark && !ignorable;
      }
    }
    return last === offset && starts;
  };
};

interface ClusterMapping {
  readonly glyphs: ReadonlyArray<ClusterGlyph>;
  readonly exact: boolean;
  readonly composed: boolean;
}

const hasAttachedMarks = (units: ReadonlyArray<SourceUnit>): boolean => units.some((unit, index) => index > 0 && markClass(unit.codePoint) > 1);

// UAX #15, sections 1.3 and 5.1: canonical ordering preserves the order of equal combining classes, and an earlier uncomposed mark of the same class blocks composition.
// Match each character's canonical decomposition to its source components in occurrence order, even when NFC reorders marks or absorbs an earlier occurrence.
const composedSourceIndexes = (units: ReadonlyArray<SourceUnit>, normalized: ReadonlyArray<string>): Array<number | undefined> => {
  const sources = new Map<string, Array<number>>();
  for (const unit of units.toReversed()) {
    for (const component of unit.text.normalize('NFD')) {
      const indexes = sources.get(component);
      if (indexes === undefined) {
        sources.set(component, [unit.index]);
      } else {
        indexes.push(unit.index);
      }
    }
  }
  return normalized.map(text => {
    let index: number | undefined;
    for (const component of text.normalize('NFD')) {
      const source = sources.get(component)?.pop();
      index ??= source;
    }
    return index;
  });
};

/** Gives font selection one unit per nominal glyph, or the full cluster when placing attached nonspacing and enclosing marks. */
export function* fontCoverageClusters(text: string, perGlyph: boolean): Generator<SourceCluster> {
  for (const cluster of sourceClusters(text)) {
    const first = cluster.units[0];
    if (first === undefined || cluster.units.length === 1 || (!perGlyph && hasAttachedMarks(cluster.units))) {
      yield cluster;
      continue;
    }
    for (const [index, unit] of cluster.units.entries()) {
      const next = cluster.units[index + 1]?.index ?? first.index + cluster.text.length;
      yield { text: cluster.text.slice(unit.index - first.index, next - first.index), units: [unit] };
    }
  }
}

/** Maps a cluster using NFC composition when its composed glyphs are available, or the original characters and their variants. */
export const mapCluster = (units: ReadonlyArray<SourceUnit>, font: OpenTypeFont, internals: OpenTypeInternals): ClusterMapping => {
  const base = units[0];
  // Unicode Standard Annex #15, sections 1.3 and 5.1: compose a sequence, preserving characters with singleton decompositions and explicit variation sequences.
  // Section 3 guarantees the same NFC across versions once all code points in the sequence have been assigned.
  if (
    base !== undefined &&
    hasAttachedMarks(units) &&
    units.every(unit => unit.selector === undefined && hasStableNfc(unit.codePoint) && unit.text === unit.text.normalize('NFC'))
  ) {
    const normalized = Array.from(
      units
        .map(unit => unit.text)
        .join('')
        .normalize('NFC'),
    );
    if (normalized[0] !== base.text) {
      const indexes = normalized.length === 1 ? [base.index] : composedSourceIndexes(units, normalized);
      const glyphs = normalized.map((text, position): ClusterGlyph => {
        const codePoint = text.codePointAt(0) ?? 0;
        return { text, codePoint, index: indexes[position] ?? base.index, glyph: baseGlyph(font, codePoint), mark: position > 0 && markClass(codePoint) > 1 };
      });
      if (glyphs.every(glyph => glyph.glyph !== 0)) {
        return { glyphs, exact: true, composed: true };
      }
    }
  }
  let exact = true;
  const glyphs = units.map(({ text, codePoint, index, selector }, position): ClusterGlyph => {
    const variant = selector === undefined ? undefined : sequenceGlyph(font, internals, codePoint, selector);
    exact &&= selector === undefined || (variant !== undefined && variant !== 0);
    return { text, codePoint, index, glyph: variant ?? baseGlyph(font, codePoint), mark: position > 0 && markClass(codePoint) > 1 };
  });
  return { glyphs, exact, composed: false };
};
