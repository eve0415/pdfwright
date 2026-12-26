// Writes minimal TrueType programs whose glyphs are rectangles of known metrics, so that tests can embed fonts without third-party font data.

/**
 * One glyph: its advance width, its rectangle in font units (none for an empty glyph), and its vertical advance and top side bearing.
 * A glyph with `components` is a composite glyph whose header carries `box` (zeros without one), and a glyph with `data` is written as those bytes, so that a test can describe damaged glyph data; neither is checked against the font.
 */
export interface SyntheticGlyph {
  readonly advance: number;
  readonly box?: readonly [number, number, number, number];
  readonly vertical?: { readonly advance: number; readonly topSideBearing: number };
  readonly components?: ReadonlyArray<SyntheticComponent>;
  /** Contours of on-curve (true) and off-curve (false) points in font units, written in place of the rectangle with short vectors, same-value flags and repeated flags wherever they apply; `box` then only sets the header and the metrics. */
  readonly contours?: ReadonlyArray<ReadonlyArray<readonly [number, number, boolean]>>;
  /** Instructions after the last component record, written with the WE_HAVE_INSTRUCTIONS flag. */
  readonly instructions?: ReadonlyArray<number>;
  readonly data?: ReadonlyArray<number>;
}

/** A component record of a composite glyph: the glyph it places, its offset, whether the offset is written as words, and the transform it carries. */
export interface SyntheticComponent {
  readonly glyph: number;
  readonly offset?: readonly [number, number];
  readonly words?: boolean;
  readonly transform?: 'none' | 'scale' | 'xy-scale' | 'two-by-two';
  /** The transform's values as F2DOT14 numbers in place of 1 and 0: one for `scale`, x and y for `xy-scale`, and xscale, scale01, scale10 and yscale for `two-by-two`. */
  readonly values?: ReadonlyArray<number>;
  /** Point numbers in place of an offset: the point of the glyph assembled so far, then the point of the component, that the component is moved to make coincide (ARGS_ARE_XY_VALUES clear). */
  readonly points?: readonly [number, number];
  /** Further flags set on the record, such as SCALED_COMPONENT_OFFSET (0x0800). */
  readonly flags?: number;
}

/** A `cmap` subtable: its platform and encoding identifiers, its format, and the codes it maps with the glyph each selects. */
export interface SyntheticCmapSubtable {
  readonly platform: number;
  readonly encoding: number;
  readonly format: 0 | 4 | 6 | 12;
  readonly mappings: ReadonlyArray<readonly [number, number]>;
}

/** A variation selector and the sequences it forms: base characters that keep their default glyph, and base characters with a glyph of their own. */
export interface SyntheticVariations {
  readonly selector: number;
  readonly defaults: ReadonlyArray<number>;
  readonly glyphs: ReadonlyArray<readonly [number, number]>;
}

export interface SyntheticFontOptions {
  /** The PostScript name, written to the name table. */
  readonly name: string;
  /** The glyphs by index; glyph 0 is .notdef. */
  readonly glyphs: ReadonlyArray<SyntheticGlyph>;
  /** Unicode code points and the glyph index each maps to. */
  readonly characters: ReadonlyArray<readonly [number, number]>;
  readonly variations?: ReadonlyArray<SyntheticVariations>;
  readonly unitsPerEm?: number;
  readonly ascender?: number;
  readonly descender?: number;
  /** The hhea lineGap; 0 by default. */
  readonly lineGap?: number;
  /** The hhea numberOfHMetrics; every glyph by default. The glyphs past it must share the advance of the last long metric, which they take from it. */
  readonly longMetrics?: number;
  /** The family name (name ID 1); the PostScript name by default. */
  readonly familyName?: string;
  readonly os2?: SyntheticOs2;
  /** The post table's italic angle and pitch; with `names`, a version 2.0 table naming each glyph by its index in the Macintosh standard order or by a string of its own. */
  readonly post?: { readonly italicAngle?: number; readonly fixedPitch?: boolean; readonly names?: ReadonlyArray<string | number> };
  /** The cmap subtables in place of the (3, 1) format 4 subtable, and the (3, 10) format 12 subtable, written from `characters`. */
  readonly cmapSubtables?: ReadonlyArray<SyntheticCmapSubtable>;
  /** The bytes of a GSUB table, such as `syntheticGsub` writes; none by default. */
  readonly gsub?: ReadonlyArray<number>;
  /** Tables left out of the program. */
  readonly omit?: ReadonlyArray<string>;
  /** Further tables written as given, such as the hinting tables `cvt `, `fpgm` and `prep`. */
  readonly extraTables?: ReadonlyArray<readonly [string, ReadonlyArray<number>]>;
  /** Writes `loca` with Offset16 values (indexToLocFormat 0) instead of Offset32; every glyph's data is then padded to an even length. */
  readonly shortLoca?: boolean;
}

/** Fields of the OS/2 table; each defaults to the value written when the option is absent. */
export interface SyntheticOs2 {
  /** 0 to 5, which sets the table's length: 78 bytes for version 0, 86 for 1, 96 for 2 to 4 and 100 for 5. */
  readonly version?: number;
  /** The table is cut to this many bytes, as a legacy version 0 table that stops at usLastCharIndex (68 bytes) is. */
  readonly length?: number;
  readonly weightClass?: number;
  readonly fsType?: number;
  readonly fsSelection?: number;
  readonly typoAscender?: number;
  readonly typoDescender?: number;
  readonly typoLineGap?: number;
  readonly winAscent?: number;
  readonly winDescent?: number;
  readonly xHeight?: number;
  readonly capHeight?: number;
}

// A field of `width` bytes holds an integer that fits it as either a signed or an unsigned value; anything else would wrap silently.
export const bytesOf = (value: number, width: number): Array<number> => {
  const values = 2 ** (8 * width);
  if (!Number.isInteger(value) || value < -(values / 2) || value >= values) {
    throw new RangeError(`${String(value)} does not fit a ${String(width)}-byte field`);
  }
  const unsigned = value < 0 ? value + values : value;
  return Array.from({ length: width }, (_, index) => Math.floor(unsigned / 2 ** (8 * (width - 1 - index))) % 256);
};

export const u16 = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(value => bytesOf(value, 2));
export const i16 = (...values: ReadonlyArray<number>): Array<number> =>
  values.flatMap(value => {
    if (value > 32_767) {
      throw new RangeError(`${String(value)} does not fit an int16 field`);
    }
    return bytesOf(value, 2);
  });
const u24 = (value: number): Array<number> => bytesOf(value, 3);
export const u32 = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(value => bytesOf(value, 4));
// Table tags and Macintosh-platform names are written one byte per character, so only printable ASCII is accepted.
export const tag = (text: string): Array<number> =>
  Array.from(text, character => {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint > 0x7e) {
      throw new RangeError(`${JSON.stringify(text)} is not printable ASCII`);
    }
    return codePoint;
  });

const padded = (data: ReadonlyArray<number>): Array<number> => [...data, ...Array.from({ length: (4 - (data.length % 4)) % 4 }, () => 0)];

// OpenType font file, Calculating Checksums: a table checksum is the sum of the table as big-endian uint32 values, padded with zeros to a multiple of four bytes, modulo 2^32.
const checksum = (data: ReadonlyArray<number>): number => {
  const words = padded(data);
  let sum = 0;
  for (let index = 0; index < words.length; index += 4) {
    sum = (sum + (words[index] ?? 0) * 16_777_216 + (words[index + 1] ?? 0) * 65_536 + (words[index + 2] ?? 0) * 256 + (words[index + 3] ?? 0)) % 4_294_967_296;
  }
  return sum;
};

// A rectangle as one clockwise contour of four on-curve points, coordinates as int16 deltas (flag 0x01, no short vectors).
const glyphData = (box: SyntheticGlyph['box']): Array<number> => {
  if (box === undefined) {
    return [];
  }
  const [xMin, yMin, xMax, yMax] = box;
  const xs = [xMin, 0, xMax - xMin, 0];
  const ys = [yMin, yMax - yMin, 0, yMin - yMax];
  return padded([...u16(1), ...i16(xMin, yMin, xMax, yMax), ...u16(3, 0), 1, 1, 1, 1, ...i16(...xs), ...i16(...ys)]);
};

// OpenType glyf, simple glyph description: endPtsOfContours, no instructions, then flags ON_CURVE_POINT (0x01), X_SHORT_VECTOR (0x02), Y_SHORT_VECTOR (0x04), REPEAT_FLAG (0x08) and X_IS_SAME_OR_POSITIVE_X_SHORT_VECTOR (0x10) and Y_IS_SAME_OR_POSITIVE_Y_SHORT_VECTOR (0x20), with deltas written as bytes where they fit, left out where zero, and repeated flags folded.
const contourData = (glyph: SyntheticGlyph, contours: ReadonlyArray<ReadonlyArray<readonly [number, number, boolean]>>): Array<number> => {
  const [xMin, yMin, xMax, yMax] = glyph.box ?? [0, 0, 0, 0];
  const points = contours.flat();
  const ends: Array<number> = [];
  let count = 0;
  for (const contour of contours) {
    count += contour.length;
    ends.push(count - 1);
  }
  const flags: Array<number> = [];
  const xs: Array<number> = [];
  const ys: Array<number> = [];
  let [x, y] = [0, 0];
  for (const [px, py, on] of points) {
    const [dx, dy] = [px - x, py - y];
    [x, y] = [px, py];
    let flag = on ? 0x01 : 0;
    const axis = (delta: number, short: number, same: number, out: Array<number>): void => {
      if (delta === 0) {
        flag |= same;
      } else if (Math.abs(delta) <= 255) {
        flag |= short | (delta > 0 ? same : 0);
        out.push(Math.abs(delta));
      } else {
        out.push(...i16(delta));
      }
    };
    axis(dx, 0x02, 0x10, xs);
    axis(dy, 0x04, 0x20, ys);
    flags.push(flag);
  }
  const packed: Array<number> = [];
  for (let index = 0; index < flags.length;) {
    const flag = flags[index] ?? 0;
    let run = 1;
    while (index + run < flags.length && flags[index + run] === flag && run < 256) {
      run++;
    }
    packed.push(...(run > 1 ? [flag | 0x08, run - 1] : [flag]));
    index += run;
  }
  return padded([...i16(contours.length, xMin, yMin, xMax, yMax), ...u16(...ends), ...u16(0), ...packed, ...xs, ...ys]);
};

// OpenType glyf, composite glyph description: flags ARG_1_AND_2_ARE_WORDS (0x0001), ARGS_ARE_XY_VALUES (0x0002), WE_HAVE_A_SCALE (0x0008), MORE_COMPONENTS (0x0020), WE_HAVE_AN_X_AND_Y_SCALE (0x0040), WE_HAVE_A_TWO_BY_TWO (0x0080) and WE_HAVE_INSTRUCTIONS (0x0100), then glyphIndex, the arguments and the transform in F2DOT14 values of 1.
const compositeData = (glyph: SyntheticGlyph, components: ReadonlyArray<SyntheticComponent>): Array<number> => {
  const [xMin, yMin, xMax, yMax] = glyph.box ?? [0, 0, 0, 0];
  const records = components.flatMap((component, index) => {
    const [dx, dy] = component.offset ?? [0, 0];
    const words = component.words === true;
    const transform = component.transform ?? 'none';
    const last = index === components.length - 1;
    const flags =
      (component.points === undefined ? 0x2 : 0) |
      (component.flags ?? 0) |
      (words ? 0x1 : 0) |
      { none: 0, scale: 0x8, 'xy-scale': 0x40, 'two-by-two': 0x80 }[transform] |
      (last ? 0 : 0x20) |
      (last && glyph.instructions !== undefined ? 0x1_00 : 0);
    const one = 0x40_00;
    const scale =
      component.values?.map(value => Math.round(value * one)) ?? { none: [], scale: [one], 'xy-scale': [one, one], 'two-by-two': [one, 0, 0, one] }[transform];
    const [first, second] = component.points ?? [dx, dy];
    return [
      ...u16(flags, component.glyph),
      ...(words ? i16(first, second) : [first < 0 ? first + 256 : first, second < 0 ? second + 256 : second]),
      ...i16(...scale),
    ];
  });
  const instructions = glyph.instructions === undefined ? [] : [...u16(glyph.instructions.length), ...glyph.instructions];
  return padded([...i16(-1, xMin, yMin, xMax, yMax), ...records, ...instructions]);
};

interface CompositeLimits {
  readonly points: number;
  readonly contours: number;
  readonly components: number;
  readonly depth: number;
  readonly instructions: number;
}

interface Measure {
  readonly points: number;
  readonly contours: number;
  readonly depth: number;
}

// The OpenType maxp limits for composite glyphs: the points and contours a composite places in all, its component records, its nesting and the instructions after its records. A component that is not a glyph of the font, or that closes a cycle, counts as nothing, so that fixtures can describe damaged fonts; nesting is followed at most 64 levels.
const compositeLimits = (glyphs: ReadonlyArray<SyntheticGlyph>): CompositeLimits => {
  const measures = new Map<number, Measure>();
  const measure = (index: number, level: number): Measure => {
    const glyph = glyphs[index];
    const known = measures.get(index);
    if (known !== undefined) {
      return known;
    }
    if (glyph === undefined || level > 64) {
      return { points: 0, contours: 0, depth: 0 };
    }
    if (glyph.components === undefined) {
      if (glyph.contours !== undefined && glyph.data === undefined) {
        return { points: glyph.contours.flat().length, contours: glyph.contours.length, depth: 0 };
      }
      return glyph.box === undefined || glyph.data !== undefined ? { points: 0, contours: 0, depth: 0 } : { points: 4, contours: 1, depth: 0 };
    }
    // A placeholder while the glyph's components are measured makes a cycle count as nothing.
    measures.set(index, { points: 0, contours: 0, depth: 0 });
    const parts = glyph.components.map(component => measure(component.glyph, level + 1));
    const result = {
      points: parts.reduce((sum, part) => sum + part.points, 0),
      contours: parts.reduce((sum, part) => sum + part.contours, 0),
      depth: 1 + Math.max(0, ...parts.map(part => part.depth)),
    };
    measures.set(index, result);
    return result;
  };
  const composites = glyphs.flatMap((glyph, index) => (glyph.components === undefined ? [] : [{ glyph, measured: measure(index, 0) }]));
  return {
    points: Math.max(0, ...composites.map(({ measured }) => measured.points)),
    contours: Math.max(0, ...composites.map(({ measured }) => measured.contours)),
    components: Math.max(0, ...composites.map(({ glyph }) => glyph.components?.length ?? 0)),
    depth: Math.max(0, ...composites.map(({ measured }) => measured.depth)),
    instructions: Math.max(0, ...composites.map(({ glyph }) => glyph.instructions?.length ?? 0)),
  };
};

const outlineOf = (glyph: SyntheticGlyph, shortLoca: boolean): Array<number> => {
  if (glyph.data !== undefined) {
    return shortLoca && glyph.data.length % 2 !== 0 ? [...glyph.data, 0] : [...glyph.data];
  }
  if (glyph.contours !== undefined) {
    return contourData(glyph, glyph.contours);
  }
  return glyph.components === undefined ? glyphData(glyph.box) : compositeData(glyph, glyph.components);
};

const extent = (glyphs: ReadonlyArray<SyntheticGlyph>, index: 0 | 1 | 2 | 3, pick: (...values: Array<number>) => number): number => {
  const values = glyphs.flatMap(glyph => (glyph.box === undefined ? [] : [glyph.box[index]]));
  return values.length === 0 ? 0 : pick(...values);
};

const format4 = (characters: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const bmp = characters.filter(([codePoint]) => codePoint <= 0xff_fe).toSorted(([left], [right]) => left - right);
  // One segment per character, with the delta that maps it to its glyph, and the terminal 0xFFFF segment.
  const segments = [...bmp.map(([codePoint, glyph]) => [codePoint, (glyph - codePoint + 65_536) % 65_536] as const), [0xff_ff, 1] as const];
  const count = segments.length;
  const exponent = 31 - Math.clz32(count);
  const power = 2 ** exponent;
  const body = [
    ...u16(...segments.map(([codePoint]) => codePoint)),
    ...u16(0),
    ...u16(...segments.map(([codePoint]) => codePoint)),
    ...u16(...segments.map(([, delta]) => delta)),
    ...u16(...segments.map(() => 0)),
  ];
  return [...u16(4, 14 + body.length, 0, 2 * count, 2 * power, exponent, 2 * count - 2 * power), ...body];
};

const format12 = (characters: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const sorted = characters.toSorted(([left], [right]) => left - right);
  return [...u16(12, 0), ...u32(16 + 12 * sorted.length, 0, sorted.length), ...sorted.flatMap(([codePoint, glyph]) => u32(codePoint, codePoint, glyph))];
};

const format14 = (variations: ReadonlyArray<SyntheticVariations>): Array<number> => {
  const header = 10 + 11 * variations.length;
  const records: Array<number> = [];
  const tables: Array<number> = [];
  // OpenType cmap format 14 requires the VariationSelector records sorted by increasing varSelector.
  for (const { selector, defaults, glyphs } of variations.toSorted((left, right) => left.selector - right.selector)) {
    const defaultOffset = header + tables.length;
    tables.push(...u32(defaults.length));
    for (const codePoint of defaults.toSorted((left, right) => left - right)) {
      tables.push(...u24(codePoint), 0);
    }
    const glyphOffset = header + tables.length;
    tables.push(...u32(glyphs.length));
    for (const [codePoint, glyph] of glyphs.toSorted(([left], [right]) => left - right)) {
      tables.push(...u24(codePoint), ...u16(glyph));
    }
    records.push(...u24(selector), ...u32(defaultOffset, glyphOffset));
  }
  return [...u16(14), ...u32(header + tables.length, variations.length), ...records, ...tables];
};

// OpenType cmap format 0: a glyph index byte for each of the codes 0 to 255.
const format0 = (mappings: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const glyphs = Array.from({ length: 256 }, () => 0);
  for (const [code, glyph] of mappings) {
    glyphs[code] = glyph;
  }
  return [...u16(0, 6 + 256, 0), ...glyphs.flatMap(glyph => bytesOf(glyph, 1))];
};

// OpenType cmap format 6: a glyph index for each code from the first to the last code mapped.
const format6 = (mappings: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const codes = mappings.map(([code]) => code);
  const first = Math.min(...codes);
  const glyphs = Array.from({ length: Math.max(...codes) - first + 1 }, () => 0);
  for (const [code, glyph] of mappings) {
    glyphs[code - first] = glyph;
  }
  return [...u16(6, 10 + 2 * glyphs.length, 0, first, glyphs.length), ...u16(...glyphs)];
};

const subtableOf = ({ format, mappings }: SyntheticCmapSubtable): Array<number> =>
  format === 0 ? format0(mappings) : format === 6 ? format6(mappings) : format === 12 ? format12(mappings) : format4(mappings);

const cmapTable = (options: SyntheticFontOptions): Array<number> => {
  const subtables: Array<readonly [number, number, Array<number>]> =
    options.cmapSubtables === undefined
      ? [[3, 1, format4(options.characters)]]
      : options.cmapSubtables.map(subtable => [subtable.platform, subtable.encoding, subtableOf(subtable)] as const);
  if (options.cmapSubtables === undefined && options.characters.some(([codePoint]) => codePoint > 0xff_ff)) {
    subtables.push([3, 10, format12(options.characters)]);
  }
  if (options.variations !== undefined) {
    subtables.push([0, 5, format14(options.variations)]);
  }
  subtables.sort(([leftPlatform, leftEncoding], [rightPlatform, rightEncoding]) => leftPlatform - rightPlatform || leftEncoding - rightEncoding);
  let offset = 4 + 8 * subtables.length;
  const records: Array<number> = [];
  const bodies: Array<number> = [];
  for (const [platform, encoding, body] of subtables) {
    records.push(...u16(platform, encoding), ...u32(offset));
    bodies.push(...body);
    offset += body.length;
  }
  return [...u16(0, subtables.length), ...records, ...bodies];
};

// OpenType name: records for the Macintosh (1, 0, English) and Windows (3, 1, en-US) platforms: family, subfamily, unique identifier, full name and PostScript name.
const nameTable = (name: string, family: string): Array<number> => {
  const values: ReadonlyArray<readonly [number, string]> = [
    [1, family],
    [2, 'Regular'],
    [3, name],
    [4, name],
    [6, name],
  ];
  const records: Array<number> = [];
  const strings: Array<number> = [];
  for (const [platform, encoding, language] of [
    [1, 0, 0],
    [3, 1, 0x4_09],
  ] as const) {
    for (const [id, text] of values) {
      const data = platform === 1 ? tag(text) : Array.from(text, character => u16(character.codePointAt(0) ?? 0)).flat();
      records.push(...u16(platform, encoding, language, id, data.length, strings.length));
      strings.push(...data);
    }
  }
  const count = records.length / 12;
  return [...u16(0, count, 6 + 12 * count), ...records, ...strings];
};

const once = (seen: Set<number>, value: number, what: string): void => {
  if (!Number.isInteger(value) || value < 0 || value > 0x10_ff_ff || seen.has(value)) {
    throw new RangeError(`${what} ${value.toString(16)} is not a code point or is listed twice`);
  }
  seen.add(value);
};

// A metric outside its field, a mapping to a glyph the font lacks, or a character mapped twice would be written as asked and read back as something else.
const checkOptions = (options: SyntheticFontOptions): void => {
  const { unitsPerEm = 1000, ascender = 0, descender = 0 } = options;
  // Only limits narrower than a field's width are checked here: bytesOf refuses a fraction or a value too wide for its field, which covers an odd unitsPerEm, because vhea writes half of it, and an advance above uint16.
  // OpenType head: unitsPerEm is 16 to 16384; usWinDescent in OS/2 is the descender's magnitude as a uint16.
  if (unitsPerEm < 16 || unitsPerEm > 16_384) {
    throw new RangeError(`unitsPerEm ${String(unitsPerEm)} is not from 16 to 16384`);
  }
  if (ascender < 0 || ascender > 32_767 || descender > 0 || descender < -32_767) {
    throw new RangeError('the ascender must be 0 to 32767 and the descender -32767 to 0');
  }
  const glyph = (index: number): void => {
    if (!Number.isInteger(index) || index < 0 || index >= options.glyphs.length) {
      throw new RangeError(`glyph ${String(index)} is not one of the ${String(options.glyphs.length)} glyphs`);
    }
  };
  for (const [index, { advance, box, vertical }] of options.glyphs.entries()) {
    const verticalAdvance = vertical?.advance ?? 0;
    const topSideBearing = vertical?.topSideBearing ?? 0;
    if (advance < 0 || verticalAdvance < 0 || Math.abs(topSideBearing) > 32_767) {
      throw new RangeError(`glyph ${String(index)} has a negative advance or a top side bearing beyond 32767 font units`);
    }
    if (box !== undefined && (box[0] > box[2] || box[1] > box[3])) {
      throw new RangeError(`glyph ${String(index)} has a box whose minimum exceeds its maximum`);
    }
  }
  const { longMetrics = options.glyphs.length } = options;
  if (!Number.isInteger(longMetrics) || longMetrics < 1 || longMetrics > options.glyphs.length) {
    throw new RangeError(`numberOfHMetrics ${String(longMetrics)} is not from 1 to the number of glyphs`);
  }
  const shared = options.glyphs[longMetrics - 1]?.advance;
  if (options.glyphs.slice(longMetrics).some(({ advance }) => advance !== shared)) {
    throw new RangeError('a glyph past numberOfHMetrics has an advance other than the last long metric');
  }
  const characters = new Set<number>();
  for (const [codePoint, index] of options.characters) {
    once(characters, codePoint, 'character');
    glyph(index);
  }
  const selectors = new Set<number>();
  for (const { selector, defaults, glyphs } of options.variations ?? []) {
    once(selectors, selector, 'variation selector');
    const bases = new Set<number>();
    for (const codePoint of defaults) {
      once(bases, codePoint, 'base character');
    }
    for (const [codePoint, index] of glyphs) {
      once(bases, codePoint, 'base character');
      glyph(index);
    }
  }
};

// OpenType OS/2 version 4 by default: average width, weight 400, width class 5, fsType 0 (installable embedding), sub- and superscript metrics, strikeout, family class, PANOSE, Unicode ranges, vendor, fsSelection REGULAR, character range, typographic and Windows metrics, code page ranges (from version 1), x-height, cap height, default and break characters, usMaxContext (from version 2), and the optical point sizes (version 5).
const os2Table = (
  options: SyntheticFontOptions,
  maxAdvance: number,
  firstChar: number,
  lastChar: number,
  ascender: number,
  descender: number,
): Array<number> => {
  const os2 = options.os2 ?? {};
  const version = os2.version ?? 4;
  const table = [
    ...u16(version, Math.round(maxAdvance / 2), os2.weightClass ?? 400, 5, os2.fsType ?? 0, 650, 700, 0, 140, 650, 700, 0, 480, 50, 250, 0),
    ...Array.from({ length: 10 }, () => 0),
    ...u32(1, 0, 0, 0),
    ...tag('NONE'),
    ...u16(os2.fsSelection ?? 0x40, firstChar, lastChar),
    ...i16(os2.typoAscender ?? ascender, os2.typoDescender ?? descender, os2.typoLineGap ?? 0),
    ...u16(os2.winAscent ?? ascender, os2.winDescent ?? -descender),
    ...(version >= 1 ? u32(1, 0) : []),
    ...(version >= 2 ? u16(os2.xHeight ?? 500, os2.capHeight ?? 700, 0, 32, 0) : []),
    ...(version >= 5 ? u16(0, 0) : []),
  ];
  return table.slice(0, os2.length ?? table.length);
};

// The post version 2.0 glyph names: for each glyph a number, its index in the Macintosh standard order, or a string, written after the indexes and named by index 258 on.
const postNames = (names: ReadonlyArray<string | number>): Array<number> => {
  const strings: Array<string> = [];
  const indexes = names.map(name => {
    if (typeof name === 'number') {
      return name;
    }
    strings.push(name);
    return 258 + strings.length - 1;
  });
  return [...u16(names.length, ...indexes), ...strings.flatMap(name => [bytesOf(name.length, 1), ...tag(name)].flat())];
};

/** The union of the declared glyph boxes, with an all-zero box when every glyph is empty. */
export const syntheticFontBox = (glyphs: ReadonlyArray<SyntheticGlyph>): readonly [number, number, number, number] => {
  return [extent(glyphs, 0, Math.min), extent(glyphs, 1, Math.min), extent(glyphs, 2, Math.max), extent(glyphs, 3, Math.max)];
};

type SyntheticTable = readonly [string, Array<number>];

const verticalExtent = (glyph: SyntheticGlyph): number => (glyph.vertical?.topSideBearing ?? 0) + (glyph.box?.[3] ?? 0) - (glyph.box?.[1] ?? 0);

/** The common OpenType tables of a synthetic font, with optional vertical metrics and GSUB table. */
export const syntheticFontTables = (options: SyntheticFontOptions, flavor: 'truetype' | 'cff', vertical = true): ReadonlyArray<SyntheticTable> => {
  checkOptions(options);
  const { glyphs } = options;
  const unitsPerEm = options.unitsPerEm ?? 1000;
  const ascender = options.ascender ?? 800;
  const descender = options.descender ?? -200;
  const [xMin, yMin, xMax, yMax] = syntheticFontBox(glyphs);
  const maxAdvance = Math.max(...glyphs.map(glyph => glyph.advance));
  const shortLoca = options.shortLoca === true;
  const cff = flavor === 'cff';
  const codePoints = options.characters.map(([codePoint]) => codePoint);
  const firstChar = Math.min(0xff_ff, ...codePoints);
  const lastChar = Math.min(0xff_ff, Math.max(0, ...codePoints));
  const verticalAdvance = (glyph: SyntheticGlyph): number => glyph.vertical?.advance ?? unitsPerEm;
  const longMetrics = options.longMetrics ?? glyphs.length;
  const italicAngle = Math.round((options.post?.italicAngle ?? 0) * 65_536);
  const outlines = cff ? glyphs.filter(glyph => glyph.box !== undefined) : [];
  const minRightBearing = outlines.length === 0 ? 0 : Math.min(...outlines.map(({ advance, box }) => advance - (box?.[2] ?? 0)));
  const minTopBearing = outlines.length === 0 ? 0 : Math.min(...outlines.map(glyph => glyph.vertical?.topSideBearing ?? 0));
  const minBottomBearing = outlines.length === 0 ? 0 : Math.min(...outlines.map(glyph => verticalAdvance(glyph) - verticalExtent(glyph)));
  const yMaxExtent = outlines.length === 0 ? 0 : Math.max(...outlines.map(verticalExtent));
  const horizontal: ReadonlyArray<SyntheticTable> = [
    // OpenType head: version, fontRevision, checkSumAdjustment (set below), magicNumber, flags, unitsPerEm, created, modified, bounding box, macStyle, lowestRecPPEM, fontDirectionHint, indexToLocFormat (1 for long offsets, 0 for short offsets or CFF), glyphDataFormat.
    [
      'head',
      [
        ...u32(0x00_01_00_00, 0x00_01_00_00, 0, 0x5f_0f_3c_f5),
        ...u16(cff ? 1 : 3, unitsPerEm),
        ...u32(0, 0, 0, 0),
        ...u16(xMin, yMin, xMax, yMax, 0, 8, 2, cff || shortLoca ? 0 : 1, 0),
      ],
    ],
    // OpenType hhea: version, ascender, descender, lineGap, advanceWidthMax, minLeftSideBearing, minRightSideBearing, xMaxExtent, caret slope and offset, four reserved fields, metricDataFormat, numberOfHMetrics.
    [
      'hhea',
      [...u32(0x00_01_00_00), ...u16(ascender, descender, options.lineGap ?? 0, maxAdvance, xMin, minRightBearing, xMax, 1, 0, 0, 0, 0, 0, 0, 0, longMetrics)],
    ],
    // OpenType hmtx: a longHorMetric (advance and left side bearing) for each of the first numberOfHMetrics glyphs, then a left side bearing for each glyph after them.
    ['hmtx', glyphs.flatMap((glyph, index) => (index < longMetrics ? u16(glyph.advance, glyph.box?.[0] ?? 0) : u16(glyph.box?.[0] ?? 0)))],
    ['cmap', cmapTable(options)],
    // OpenType post version 3.0, or 2.0 with names: italicAngle as a 16.16 fixed-point number, underline position and thickness, isFixedPitch, then for version 2.0 numGlyphs, a name index for each glyph and the Pascal strings of the names past the standard order.
    [
      'post',
      [
        ...u32(options.post?.names === undefined ? 0x00_03_00_00 : 0x00_02_00_00, italicAngle < 0 ? italicAngle + 4_294_967_296 : italicAngle),
        ...u16(-100, 50),
        ...u32(options.post?.fixedPitch === true ? 1 : 0, 0, 0, 0, 0),
        ...(options.post?.names === undefined ? [] : postNames(options.post.names)),
      ],
    ],
    ['name', nameTable(options.name, options.familyName ?? options.name)],
    ['OS/2', os2Table(options, maxAdvance, firstChar, lastChar, ascender, descender)],
  ];
  const verticalTables: ReadonlyArray<SyntheticTable> = vertical
    ? [
        // OpenType vhea version 1.1: vertTypoAscender, vertTypoDescender, vertTypoLineGap, advanceHeightMax, minTopSideBearing, minBottomSideBearing, yMaxExtent, caret slope and offset, four reserved fields, metricDataFormat, numOfLongVerMetrics.
        [
          'vhea',
          [
            ...u32(0x00_01_10_00),
            ...u16(
              cff ? Math.floor(unitsPerEm / 2) : unitsPerEm / 2,
              cff ? -Math.floor(unitsPerEm / 2) : -unitsPerEm / 2,
              0,
              Math.max(...glyphs.map(glyph => verticalAdvance(glyph))),
              minTopBearing,
              minBottomBearing,
              cff ? yMaxExtent : yMax - yMin,
              0,
              1,
              0,
              0,
              0,
              0,
              0,
              0,
              glyphs.length,
            ),
          ],
        ],
        ['vmtx', glyphs.flatMap(glyph => u16(verticalAdvance(glyph), glyph.vertical?.topSideBearing ?? 0))],
      ]
    : [];
  const layout: ReadonlyArray<SyntheticTable> = options.gsub === undefined ? [] : [['GSUB', [...options.gsub]]];
  return [...horizontal, ...verticalTables, ...layout];
};

/** An OpenType table directory and checksummed, four-byte-aligned tables, with the sfnt version for the outline format. */
export const syntheticSfnt = (tables: ReadonlyArray<SyntheticTable>, flavor: 'truetype' | 'cff'): Uint8Array => {
  // OpenType font file, Table Directory.
  const sorted = tables.toSorted(([left], [right]) => (left < right ? -1 : 1));
  const exponent = 31 - Math.clz32(sorted.length);
  const power = 2 ** exponent;
  const header = [...(flavor === 'cff' ? tag('OTTO') : u32(0x00_01_00_00)), ...u16(sorted.length, 16 * power, exponent, 16 * sorted.length - 16 * power)];
  let offset = header.length + 16 * sorted.length;
  const directory: Array<number> = [];
  const bodies: Array<number> = [];
  let headOffset = 0;
  for (const [name, data] of sorted) {
    if (name === 'head') {
      headOffset = offset;
    }
    directory.push(...tag(name), ...u32(checksum(data), offset, data.length));
    const body = padded(data);
    // One element at a time: spreading a large table into push passes more arguments than some engines accept.
    for (const byte of body) {
      bodies.push(byte);
    }
    offset += body.length;
  }
  const font = [...header, ...directory, ...bodies];
  // head.checkSumAdjustment is 0xB1B0AFBA minus the checksum of the whole font computed with the field at 0.
  const adjustment = (0xb1_b0_af_ba - checksum(font) + 4_294_967_296) % 4_294_967_296;
  font.splice(headOffset + 8, 4, ...u32(adjustment));
  return Uint8Array.from(font);
};

/** A TrueType program with the tables head, hhea, maxp, loca, glyf, hmtx, cmap, post (version 3.0), name, OS/2, vhea and vmtx, less any the options omit. */
export const syntheticTrueType = (options: SyntheticFontOptions): Uint8Array => {
  const common = syntheticFontTables(options, 'truetype');
  const { glyphs } = options;
  const limits = compositeLimits(glyphs);
  const shortLoca = options.shortLoca === true;
  const outlines = glyphs.map(glyph => outlineOf(glyph, shortLoca));
  const offsets = [0];
  for (const outline of outlines) {
    offsets.push((offsets.at(-1) ?? 0) + outline.length);
  }
  const all: ReadonlyArray<SyntheticTable> = [
    ...common,
    // OpenType maxp version 1.0: numGlyphs, maxPoints and maxContours of the four-point rectangles, maxCompositePoints and maxCompositeContours, maxZones 2, no twilight points, storage, definitions or stack, maxSizeOfInstructions, maxComponentElements and maxComponentDepth.
    [
      'maxp',
      [
        ...u32(0x00_01_00_00),
        ...u16(glyphs.length, 4, 1, limits.points, limits.contours, 2, 0, 0, 0, 0, 0, limits.instructions, limits.components, limits.depth),
      ],
    ],
    ['loca', shortLoca ? u16(...offsets.map(offset => offset / 2)) : u32(...offsets)],
    ['glyf', outlines.flat()],
    ...(options.extraTables ?? []).map(([name, data]): SyntheticTable => [name, [...data]]),
  ];
  return syntheticSfnt(
    all.filter(([name]) => options.omit?.includes(name) !== true),
    'truetype',
  );
};
