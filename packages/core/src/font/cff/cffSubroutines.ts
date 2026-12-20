import type { CffIndex, CffLayout } from './cffTable.ts';
import type { CharstringOwner, CharstringVisitor } from './charstring.ts';

import { allocateBytes } from '../../error/allocation.ts';

import { fdIndexOf, objectAt } from './cffTable.ts';
import { CharstringRefusalError, subroutineBias, walkGlyph } from './charstring.ts';

/**
 * The subroutines a subset keeps and how its charstrings call them: the global subroutines and the subroutines of each local Subr INDEX kept, by source index in their new order, and each kept charstring with its calls renumbered.
 * `renumbered` is false when the subset keeps every subroutine under its own number, and `steps` counts the steps the walks that planned it took, a walk that stopped included.
 */
export interface SubroutinePlan {
  readonly renumbered: boolean;
  readonly steps: number;
  readonly globals: ReadonlyArray<number>;
  readonly locals: ReadonlyMap<CffIndex, ReadonlyArray<number>>;
  readonly charstring: (owner: CharstringOwner) => Uint8Array;
}

/** A call the walks saw: where its operand's bytes are, which INDEX it calls, and the subroutine. */
interface Site {
  readonly operand: readonly [number, number];
  readonly kind: 'local' | 'global';
  readonly index: number;
}

const ownerKey = (owner: CharstringOwner): string =>
  owner.kind === 'local' ? `l${String(owner.subrs.start)}:${String(owner.index)}` : `${owner.kind === 'glyph' ? 'g' : 's'}${String(owner.index)}`;

// Adobe Technical Note #5177, 3.2: an integer in the shortest of the forms 32 to 246, 247 to 254 with a second byte, and 28 with two more.
const type2Integer = (value: number): Array<number> => {
  if (value >= -107 && value <= 107) {
    return [value + 139];
  }
  if (value >= 108 && value <= 1131) {
    return [247 + ((value - 108) >> 8), (value - 108) & 0xff];
  }
  if (value >= -1131 && value <= -108) {
    return [251 + ((-value - 108) >> 8), (-value - 108) & 0xff];
  }
  return [28, (value >> 8) & 0xff, value & 0xff];
};

const rangeOf = (table: Uint8Array, layout: CffLayout, owner: CharstringOwner): readonly [number, number] =>
  objectAt(table, owner.kind === 'glyph' ? layout.charStrings : owner.kind === 'global' ? layout.globalSubrs : owner.subrs, owner.index);

// A copy of table[start, end) that owns its memory, clamped as subarray clamps.
const copyRange = (table: Uint8Array, start: number, end: number): Uint8Array => {
  const range = table.subarray(start, end);
  const copy = allocateBytes(range.length, 'a charstring');
  copy.set(range);
  return copy;
};

const localsOf = (table: Uint8Array, layout: CffLayout, glyph: number): CffIndex | undefined =>
  layout.fontDicts[fdIndexOf(table, layout, glyph)]?.privateDict.subrs;

const numbering = (kept: ReadonlyArray<number>): ReadonlyMap<number, number> => new Map(kept.map((index, number) => [index, number] as const));

const all = (count: number): Array<number> => Array.from({ length: count }, (_, index) => index);

/** The steps walkGlyph took walking a glyph, and whether it walked it to its end rather than refusing it. */
interface PlanningWalk {
  readonly steps: number;
  readonly ended: boolean;
}

// The walk of the glyph, reporting to `visitor`, within `budget` steps.
const walkSteps = (table: Uint8Array, layout: CffLayout, glyph: number, visitor: CharstringVisitor, budget: number): PlanningWalk => {
  try {
    return { steps: walkGlyph(table, layout, glyph, visitor, budget).steps, ended: true };
  } catch (error) {
    if (error instanceof CharstringRefusalError) {
      return { steps: error.steps, ended: false };
    }
    throw error;
  }
};

// An INDEX's object data, which starts the byte after its base (Adobe Technical Note #5176, 5); a count-0 INDEX has none.
const indexBytes = (index: CffIndex): number => index.end - index.base - 1;

/**
 * The bytes the walks of a subset of `glyphs`, .notdef included, can reach: the charstring of each distinct glyph, the data of the Global Subr INDEX and the data of each distinct local Subr INDEX of the Font DICTs those glyphs select.
 * The work is one lookup per glyph.
 */
export const reachableCharstringBytes = (table: Uint8Array, layout: CffLayout, glyphs: ReadonlyArray<number>): number => {
  const locals = new Set<CffIndex>();
  let bytes = indexBytes(layout.globalSubrs);
  for (const glyph of new Set([0, ...glyphs])) {
    const [start, end] = objectAt(table, layout.charStrings, glyph);
    bytes += end - start;
    const subrs = localsOf(table, layout, glyph);
    if (subrs !== undefined && !locals.has(subrs)) {
      locals.add(subrs);
      bytes += indexBytes(subrs);
    }
  }
  return bytes;
};

/**
 * The steps planSubroutines may take walking the glyphs of one subset, the subroutines they call included: 4,096 plus 64 for each byte they can reach (reachableCharstringBytes), the rule charstringStepLimit applies to one glyph's own bytes, so the budget is never smaller than the limit of any one glyph it walks.
 * The bytes are those of every subroutine of the Global Subr INDEX and of the local Subr INDEXes of the Font DICTs the glyphs select, whether or not a glyph calls it, so a font that holds subroutine data no glyph calls raises the budget. Planning one subset therefore takes at most the smaller of twice the sum of its glyphs' charstringStepLimit and this budget, plus the steps of the one count that passes it, at most MAX_CHARSTRING_ARGUMENTS, since a subroutine call counts its arguments at once.
 * Real fonts stay far under it: walking every glyph of Noto Sans CJK JP Regular takes 17,110,195 steps over 15,124,410 such bytes, 1.1 per byte, the most of the Noto CJK, URW base35, Loma and Unifont faces is 2.3 per byte for all of NimbusMonoPS-Regular's glyphs, and no subset of those faces can take more than 5.7 per byte.
 */
export const subsetStepBudget = (bytes: number): number => 4096 + 64 * bytes;

/**
 * Plans the subroutines of a subset of `glyphs` (Adobe Technical Note #5177, 2.3 and 4.7) by walking each distinct glyph, .notdef included, with walkGlyph: only the global subroutines and the local subroutines of each Subr INDEX that the walks reach are kept, numbered in source order, and each call's operand is rewritten for the new number and the bias of the new count.
 * A global subroutine's call of a local one names a subroutine of the Subr INDEX of the glyph's Font DICT, so where glyphs whose Font DICTs have different local Subr INDEXes reach one global subroutine that calls local ones, each of those INDEXes is kept whole under its own numbers and that subroutine's local calls are left as they are.
 * Every subroutine is kept under its own number when a renumbered program could not be written exactly: when a call's subroutine number is not the integer written just before it in the same charstring, which a number written in the 16.16 fixed form is not, when one charstring is walked with hint masks of different lengths at one offset, so that its bytes parse differently from different callers, or when a rewritten charstring would be longer than 65,535 bytes.
 * So is it when walkGlyph refuses any of the glyphs, for whatever reason, as a reader that draws what the font has can still draw a program that holds it whole; each walk costs at most charstringStepLimit steps, past which it is refused, and a glyph walked again without reuse at most twice that. A name-keyed font's glyphs reach a plan only after content has shown them, which refuses a glyph whose walk stops (fontObjects).
 * So is it, for a font keyed either way, when the walks together would take more than `budget` steps, by default subsetStepBudget of the bytes they can reach: the walk that would pass it stops at the count of steps that does, so planning takes at most MAX_CHARSTRING_ARGUMENTS steps more, and nothing is refused for it.
 */
export const planSubroutines = (
  table: Uint8Array,
  layout: CffLayout,
  glyphs: ReadonlyArray<number>,
  budget: number = subsetStepBudget(reachableCharstringBytes(table, layout, glyphs)),
): SubroutinePlan => {
  const distinct = [...new Set([0, ...glyphs])];
  let remaining = budget;
  let taken = 0;
  const sites = new Map<string, Map<number, Site>>();
  const masks = new Map<string, number>();
  const globals = new Set<number>();
  const locals = new Map<CffIndex, Set<number>>();
  // The local Subr INDEXes each global subroutine called local subroutines under.
  const globalLocals = new Map<number, Set<CffIndex>>();
  let exact = true;
  for (const glyph of distinct) {
    const subrs = localsOf(table, layout, glyph);
    const walk = walkSteps(
      table,
      layout,
      glyph,
      {
        skipBounds: true,
        mask: (_, owner, at, bytes) => {
          const key = `${ownerKey(owner)}@${String(at)}`;
          if ((masks.get(key) ?? bytes.length) !== bytes.length) {
            exact = false;
          }
          masks.set(key, bytes.length);
        },
        call: ({ owner, at, operand, kind, index }) => {
          if (operand === undefined) {
            exact = false;
            return;
          }
          const key = ownerKey(owner);
          const owned = sites.get(key) ?? new Map<number, Site>();
          sites.set(key, owned);
          // One parse of a charstring, which equal hint mask lengths make sure of, puts its calls and their operands at the same offsets.
          owned.set(at, { operand, kind, index });
          if (kind === 'global') {
            globals.add(index);
          } else if (subrs !== undefined) {
            const reached = locals.get(subrs) ?? new Set<number>();
            reached.add(index);
            locals.set(subrs, reached);
            if (owner.kind === 'global') {
              const under = globalLocals.get(owner.index) ?? new Set<CffIndex>();
              under.add(subrs);
              globalLocals.set(owner.index, under);
            }
          }
        },
      },
      remaining,
    );
    taken += walk.steps;
    if (!walk.ended) {
      return { ...wholePlan(table, layout, distinct), steps: taken };
    }
    remaining -= walk.steps;
  }
  const whole = new Set<CffIndex>();
  for (const under of globalLocals.values()) {
    if (under.size > 1) {
      for (const subrs of under) {
        whole.add(subrs);
      }
    }
  }
  const keptGlobals = [...globals].toSorted((left, right) => left - right);
  const keptLocals = new Map(
    [...locals].map(([subrs, reached]) => [subrs, whole.has(subrs) ? all(subrs.count) : [...reached].toSorted((left, right) => left - right)] as const),
  );
  const globalNumbers = numbering(keptGlobals);
  const localNumbers = new Map([...keptLocals].map(([subrs, kept]) => [subrs, numbering(kept)] as const));
  // The local Subr INDEX a charstring's local calls name, or undefined where they are left as they are.
  const localIndexOf = (owner: CharstringOwner): CffIndex | undefined => {
    if (owner.kind === 'local') {
      return owner.subrs;
    }
    if (owner.kind === 'glyph') {
      return localsOf(table, layout, owner.index);
    }
    const under = globalLocals.get(owner.index);
    return under?.size === 1 ? [...under][0] : undefined;
  };
  const rewrite = (owner: CharstringOwner): Uint8Array => {
    const [start, end] = rangeOf(table, layout, owner);
    const owned = sites.get(ownerKey(owner));
    if (owned === undefined) {
      return copyRange(table, start, end);
    }
    const subrs = localIndexOf(owner);
    const parts: Array<Uint8Array> = [];
    let copied = start;
    for (const [at, site] of [...owned].toSorted(([left], [right]) => left - right)) {
      const global = site.kind === 'global';
      const number = (global ? globalNumbers : subrs === undefined ? undefined : localNumbers.get(subrs))?.get(site.index);
      if (number !== undefined) {
        const count = global ? keptGlobals.length : (keptLocals.get(subrs ?? layout.globalSubrs)?.length ?? 0);
        parts.push(table.subarray(copied, site.operand[0]), Uint8Array.from(type2Integer(number - subroutineBias(count))));
        copied = at;
      }
    }
    parts.push(table.subarray(copied, end));
    const bytes = allocateBytes(
      parts.reduce((sum, part) => sum + part.length, 0),
      'a renumbered charstring',
    );
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return bytes;
  };
  const cache = new Map<string, Uint8Array>();
  const charstring = (owner: CharstringOwner): Uint8Array => {
    const key = ownerKey(owner);
    let bytes = cache.get(key);
    if (bytes === undefined) {
      bytes = rewrite(owner);
      cache.set(key, bytes);
    }
    return bytes;
  };
  // The walks' callbacks clear the flag, which narrowing does not follow.
  const isExact = (): boolean => exact;
  if (isExact()) {
    const owners: Array<CharstringOwner> = [
      ...distinct.map(index => ({ kind: 'glyph', index }) as const),
      ...keptGlobals.map(index => ({ kind: 'global', index }) as const),
      ...[...keptLocals].flatMap(([subrs, kept]) => kept.map(index => ({ kind: 'local', subrs, index }) as const)),
    ];
    if (owners.every(owner => charstring(owner).length <= 65_535)) {
      return { renumbered: true, steps: taken, globals: keptGlobals, locals: keptLocals, charstring };
    }
  }
  return { ...wholePlan(table, layout, distinct), steps: taken };
};

/** Every global subroutine and every subroutine of the local Subr INDEX of each Font DICT the glyphs select, under their own numbers, with every charstring as the font has it, planned without a walk. */
export const wholePlan = (table: Uint8Array, layout: CffLayout, glyphs: ReadonlyArray<number>): SubroutinePlan => {
  const used = new Set<CffIndex>();
  for (const glyph of new Set([0, ...glyphs])) {
    const subrs = localsOf(table, layout, glyph);
    if (subrs !== undefined && subrs.count > 0) {
      used.add(subrs);
    }
  }
  return {
    renumbered: false,
    steps: 0,
    globals: all(layout.globalSubrs.count),
    locals: new Map([...used].map(subrs => [subrs, all(subrs.count)] as const)),
    charstring: owner => copyRange(table, ...rangeOf(table, layout, owner)),
  };
};
