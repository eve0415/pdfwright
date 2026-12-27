/** How far the ink of a glyph reaches from the baseline in most Latin typefaces. */
export interface InkReach {
  /** Whether it goes below the baseline. */
  readonly descends: boolean;
  /** How high it rises, in ems. */
  readonly height: number;
}

// How far the ink of a character reaches: whether it goes below the baseline, and whether it rises to about the height of the capitals or of the small letters without an ascender.
interface CharacterReach {
  readonly descends: boolean;
  readonly small: boolean;
}

// An f descends in many italics.
const REACHES: ReadonlyArray<readonly [string, CharacterReach]> = [
  ['ABCDEFGHIKLMNOPRSTUVWXYZ0123456789bdhiklt!?%&#"\'', { descends: false, small: false }],
  ['acemnorsuvwxz.:-–—', { descends: false, small: true }],
  ['JQfj()[]/@$', { descends: true, small: false }],
  ['gpqy,;', { descends: true, small: true }],
];
const REACH_OF: ReadonlyMap<string, CharacterReach> = new Map(
  REACHES.flatMap(([characters, reach]) => Array.from(characters, character => [character, reach] as const)),
);

// The longest text whose characters are looked up, that of a ligature such as ffi; a longer one is no single glyph's shape.
const MAX_LIGATURE = 3;

const characterReach = (text: string): CharacterReach | undefined => {
  if (text === '' || text.length > MAX_LIGATURE) {
    return undefined;
  }
  let found: CharacterReach | undefined;
  for (const character of text) {
    const reach = REACH_OF.get(character);
    if (reach === undefined) {
      return undefined;
    }
    found = found === undefined ? reach : { descends: found.descends || reach.descends, small: found.small && reach.small };
  }
  return found;
};

// The height of capitals, in ems, where the font gives none or one too low to be true: a little under the 0.72 em of Helvetica's and over the 0.56 em of Courier's.
const CAPITALS = 0.65;
const LEAST_CAPITALS = 0.3;
// The height of small letters without an ascender, as a share of that of the capitals, which is 0.68 for Times, 0.73 for Helvetica and 0.76 for Courier.
const SMALL_LETTERS = 0.7;

/** How far the ink of a glyph that stands for `text` reaches, measured by the font's CapHeight in glyph space (ISO 32000-1:2008, Table 122); undefined for text that says nothing of it, such as that of a script other than Latin. */
export const inkReach = (text: string, capHeight: number | undefined): InkReach | undefined => {
  const reach = characterReach(text);
  if (reach === undefined) {
    return undefined;
  }
  const capitals = capHeight !== undefined && capHeight / 1000 >= LEAST_CAPITALS ? capHeight / 1000 : CAPITALS;
  return { descends: reach.descends, height: reach.small ? SMALL_LETTERS * capitals : capitals };
};
