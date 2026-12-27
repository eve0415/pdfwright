// The layout of a composite glyph's component records (OpenType 1.9.1, glyf, Composite Glyph Description): flags and glyphIndex, two arguments, and at most one transform.

/** The flag of arguments written as two words rather than two bytes. */
export const ARGS_ARE_WORDS = 0x00_01;

/** The flag of a transform of one scale. */
export const HAVE_SCALE = 0x00_08;

/** The flag of a record that another follows. */
export const MORE_COMPONENTS = 0x00_20;

/** The flag of a transform of an x and a y scale. */
export const HAVE_XY_SCALE = 0x00_40;

/** The flag of a transform of a 2 × 2 matrix. */
export const HAVE_TWO_BY_TWO = 0x00_80;

/** The bytes of a record's two arguments. */
export const argumentBytes = (flags: number): number => ((flags & ARGS_ARE_WORDS) === 0 ? 2 : 4);

/** The bytes of a record's transform, the flags tested in the order FreeType tests them. */
export const transformBytes = (flags: number): number =>
  (flags & HAVE_SCALE) !== 0 ? 2 : (flags & HAVE_XY_SCALE) !== 0 ? 4 : (flags & HAVE_TWO_BY_TWO) !== 0 ? 8 : 0;
