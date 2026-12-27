import type { RefusedConstruct } from './pageItems.ts';
import type { PaintClip, PaintTransparencyGroup } from '@pdfwright/core/inspect';

import { hasSegment } from '../geometry/pathGeometry.ts';
import { PAGE_NESTING } from '../page/pageNesting.ts';

import { glyphRefusal, glyphsHaveSegment } from './convertText.ts';

/** What a paint is drawn in, outermost first: a clip node, or a transparency group that composites its paints otherwise than drawing them on their own would. */
export type Container = PaintClip | PaintTransparencyGroup;

/** The clip and the transparency groups that paints share, one object for each pair, whose containers are known once every paint of the groups is read. */
export interface Surroundings {
  readonly clip: PaintClip | undefined;
  readonly groups: ReadonlyArray<PaintTransparencyGroup>;
}

/** The containers around the paints of one clip and one draw of the transparency groups, with the levels they spend. */
export interface Chain {
  readonly containers: ReadonlyArray<Container>;
  readonly levels: number;
}

// A clip chain resolved: its clips enclose no area, a node of it cannot be written, or it holds `count` nodes, counted up to DEEP.
type ClipOutcome = 'empty' | { readonly construct: RefusedConstruct } | { readonly count: number };

// The fewest clip nodes no placement can write: with the path and the placement's own clipping group, they pass the page's levels.
const DEEP = PAGE_NESTING.levels - PAGE_NESTING.path - PAGE_NESTING.clipGroup + 1;

const extend = (outcome: ClipOutcome, node: PaintClip): ClipOutcome => {
  // A text clip whose glyphs cannot all be read has an area that cannot be known, so it is refused before it can be found empty.
  const glyphs = node.kind === 'glyphs' ? glyphRefusal(node.glyphs) : undefined;
  if (
    outcome === 'empty' ||
    (node.path !== undefined && !hasSegment(node.path)) ||
    (node.kind === 'glyphs' && glyphs === undefined && node.glyphs !== undefined && !glyphsHaveSegment(node.glyphs))
  ) {
    return 'empty';
  }
  if ('construct' in outcome) {
    return outcome;
  }
  if (glyphs !== undefined) {
    return { construct: glyphs };
  }
  if (node.kind === 'glyphs') {
    return { count: Math.min(outcome.count + 1, DEEP) };
  }
  if (node.kind === 'pattern-fill' || node.kind === 'pattern-stroke') {
    return { construct: 'tiling-pattern' };
  }
  if (node.path === undefined) {
    return { construct: 'geometry-not-finite' };
  }
  return { count: Math.min(outcome.count + 1, DEEP) };
};

/** The containers of a clip chain fewer than DEEP nodes long and of the transparency groups around a paint, outermost first. A group is kept at an alpha below 1, in a blend mode other than Normal, and where it is one of `backdrops`, the isolated groups whose empty backdrop shows in what they hold. */
export const containersOf = ({ clip, groups }: Surroundings, backdrops: ReadonlySet<PaintTransparencyGroup>): Chain => {
  const nodes: Array<PaintClip> = [];
  for (let node = clip; node !== undefined; node = node.parent) {
    nodes.push(node);
  }
  nodes.reverse();
  const containers: Array<Container> = [];
  let taken = 0;
  let drawn = 0;
  for (const group of groups) {
    if (group.alpha < 1 || group.blendMode !== 'Normal' || backdrops.has(group)) {
      const at = group.clip === undefined ? taken : nodes.indexOf(group.clip, taken) + 1;
      // A group whose clip is not around the paint, as no walk gives it, goes where the last one went.
      const end = at === 0 && group.clip !== undefined ? taken : at;
      containers.push(...nodes.slice(taken, end), group);
      taken = end;
      drawn++;
    }
  }
  containers.push(...nodes.slice(taken));
  return { containers, levels: nodes.length * PAGE_NESTING.clipGroup + drawn * PAGE_NESTING.group };
};

/** The clip chains of a page's paints. Each clip node and each pair of a clip and a draw of the transparency groups is resolved once, since the walk shares them between paints. */
export class ClipChains {
  private readonly clips = new WeakMap<PaintClip, ClipOutcome>();
  private readonly surroundings = new WeakMap<PaintClip, WeakMap<ReadonlyArray<PaintTransparencyGroup>, Surroundings>>();
  private readonly unclipped = new WeakMap<ReadonlyArray<PaintTransparencyGroup>, Surroundings>();

  // The outcome of a clip chain, resolved from the outermost node not yet resolved inwards and kept for every node on the way: a clip enclosing no area hides everything under it wherever it is, and otherwise the outermost node that cannot be written decides the construct.
  private clip(clip: PaintClip): ClipOutcome {
    const pending: Array<PaintClip> = [];
    let outcome: ClipOutcome = { count: 0 };
    for (let node: PaintClip | undefined = clip; node !== undefined; node = node.parent) {
      const known = this.clips.get(node);
      if (known !== undefined) {
        outcome = known;
        break;
      }
      pending.push(node);
    }
    for (const node of pending.toReversed()) {
      outcome = extend(outcome, node);
      this.clips.set(node, outcome);
    }
    return outcome;
  }

  /** A paint's clip chain and transparency groups, or `deep` for a clip chain of DEEP nodes or more. */
  chain(
    clip: PaintClip | undefined,
    groups: ReadonlyArray<PaintTransparencyGroup>,
  ): Surroundings | { readonly construct: RefusedConstruct } | 'empty' | 'deep' {
    const outcome = clip === undefined ? { count: 0 } : this.clip(clip);
    if (outcome === 'empty' || 'construct' in outcome) {
      return outcome;
    }
    if (outcome.count >= DEEP) {
      return 'deep';
    }
    let byGroups = clip === undefined ? this.unclipped : this.surroundings.get(clip);
    if (byGroups === undefined) {
      byGroups = new WeakMap();
      if (clip !== undefined) {
        this.surroundings.set(clip, byGroups);
      }
    }
    const known = byGroups.get(groups);
    if (known !== undefined) {
      return known;
    }
    const surroundings = { clip, groups };
    byGroups.set(groups, surroundings);
    return surroundings;
  }
}
