import type { HeldCount } from '../../error/heldCount.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { ColourMode, NamedColorants, RenderSpace } from './renderSpace.ts';
import type { Converter } from './rowConverter.ts';

import { HeldMirror } from '../../error/heldCount.ts';
import { scaledBound, scaledCount } from '../keptStateScale.ts';

// The resolved spaces one resolver keeps, those of both modes and those remembered as refused counted together, and the bytes their conversions are counted as holding in all, before it drops them all, at the default keptStateScaleBytes; each scales with it.
// A space is counted in one place, when it is kept: as what its parts name, and at least as what building it read.
// Its parts name each ICC profile at PROFILE_FACTOR times its buffer, shared by profile stream among kept spaces and counted once; each function object a tint transform builds, each byte of a calculator program and each object the transform reads, counted as the content interpreter's tint transforms count them (`countedObject`, `evaluationCost`), the values once for each function object that reads them, since each copies the arrays it names, with the decoded bytes of its streams, an unfiltered stream at its own length; the Indexed lookups, copied to the bytes their entries use, and palettes; and what its base or alternate holds, which is counted again for that space when it is kept too.
// What building it read is each object read, the space itself unless it is a name, counted in the same way, once for each nested part that reads it, and the decoded bytes of each stream, so that a buffer no part names is counted all the same, apart from the entries of a DeviceN space left out in part that `omitColorants` reads, which nothing kept holds.
// The output intent, which lives as long as the resolver, and the ColorSpace dictionary of the resources are not counted against a space, and the resources a space is kept under are held weakly.
// An array that several kept spaces read is counted for each of them, so such spaces may drop one another.
const KEPT_SPACES = 256;
const KEPT_SPACE_BYTES = 16 * 1024 * 1024;

// An ICC conversion by the reference of its profile stream and its Range, with the bytes its parsed profile holds and the decoded bytes of the stream it was parsed from, which a space that finds it kept counts as one that decodes it does.
interface SharedProfile {
  readonly key: string;
  readonly converter: Converter;
  readonly bytes: number;
  readonly decoded: number;
}

// ICC conversions a space adds to those the kept spaces share, and the bytes they hold.
interface ProfilesToKeep {
  readonly profiles: ReadonlyArray<SharedProfile>;
  readonly bytes: number;
}

// The resolved form of a space: `bytes` counts against KEPT_SPACE_BYTES what its conversion holds, as its parts name it and, for a kept space, at least what building it read, apart from the ICC conversions in `profiles`, which the resolver shares once the space is kept and counts once however many kept spaces hold them. `bytes` is what a resolver that kept nothing would count, which every decision is made from; `kept`, where it differs, is what the resolver's own kept spaces count for it, which leaves out of what a kept space read the decoded bytes of a profile they already held, and is what the kept spaces' count and when they are dropped follow.
export interface Resolved {
  readonly space: RenderSpace;
  readonly converter: Converter | undefined;
  readonly bytes: number;
  readonly kept?: number;
  readonly profiles: ReadonlyArray<SharedProfile>;
}

// What the resolver's kept spaces count for `resolved` (Resolved `kept`).
export const keptBytesOf = (resolved: Resolved): number => resolved.kept ?? resolved.bytes;

// The kept spaces as a resolver that keeps nothing would hold them while it builds the space being built: the bytes they count, how many they are and the keys of the ICC profiles they share. Every decision building a space makes from the kept spaces is made from these, so that it is the decision a resolver that kept nothing before would make; what the resolver really keeps only saves it work.
interface AloneKept {
  readonly counted: number;
  readonly spaces: number;
  readonly profiles: ReadonlySet<string>;
}

const NOTHING_KEPT: AloneKept = { counted: 0, spaces: 0, profiles: new Set() };

// Thrown while a space is built, once what it has read or built counts more than KEPT_SPACE_BYTES, so that the innermost space being built is refused before it reads or builds more.
export class PastSpaceBytesError extends Error {}

// A space kept, or remembered as refused, with what building it where it is met would do beside giving it: the levels its build nested below the space, so that it is checked against MAX_SPACE_DEPTH as that build would check it, and the kept spaces a resolver that kept nothing would hold once it had built it (AloneKept).
export interface KeptSpace {
  readonly resolved: Resolved;
  readonly height: number;
  readonly alone: AloneKept;
}

// A space remembered as refused: what building it where it is met would do beside refusing it, as KeptSpace records it.
interface RefusedSpace extends Omit<KeptSpace, 'resolved'> {
  readonly namesOmitted: boolean;
  at: string | undefined;
}

// The spaces kept under one resources dictionary, or under none, by family name or space object; the spaces refused, with the levels their builds nested, since a refused space counts nothing, so that it holds nothing it was refused for: by their object, held weakly, and by the indirect object they were read from, if any, as `keyOf` spells it, so that a space the document parses again is still found refused; and the space objects and references among both that name, or have a part that names, a colorant `omitColorants` names, the objects held weakly too.
// A space that is not a name is remembered as refused under its object, held weakly, so that nothing is kept alive for a space counted as nothing, and one read through an indirect object also under that reference, so that it is not read again after the document parses the object again: a refusal found under the reference is recorded under the new parsed object too, so that it is found by object alone, as an image's or a shading's ColorSpace is, and one found under its object is recorded under the reference when it is first given.
// A kept space, kept under its object, is kept again under a new object each time the document parses it again, taking another of the KEPT_SPACES, so that a page whose spaces are parsed again at each paint drops its kept spaces and refusals once they are all taken; this holds for a space whose own object alone counts more than KEPT_SPACE_BYTES too, since a space is counted only once the key it is kept under is found.
interface KeptSpaces {
  readonly spaces: Map<PdfObject | string, KeptSpace>;
  readonly refused: WeakMap<PdfObject, RefusedSpace>;
  readonly refusedAt: Map<string, RefusedSpace>;
  readonly named: WeakSet<PdfObject>;
  readonly namedAt: Set<string>;
}

const keptSpaces = (): KeptSpaces => ({ spaces: new Map(), refused: new WeakMap(), refusedAt: new Map(), named: new WeakSet(), namedAt: new Set() });
const keptByMode = (): Record<ColourMode, WeakMap<PdfDictionaryEntries, KeptSpaces>> => ({ page: new WeakMap(), 'device-luminosity': new WeakMap() });
const keptWithoutResourcesByMode = (): Record<ColourMode, KeptSpaces> => ({ page: keptSpaces(), 'device-luminosity': keptSpaces() });
// The spaces kept under `resources` in `byResources`, added when there are none yet.
const keptUnder = (byResources: WeakMap<PdfDictionaryEntries, KeptSpaces>, resources: PdfDictionaryEntries): KeptSpaces => {
  let kept = byResources.get(resources);
  if (kept === undefined) {
    kept = keptSpaces();
    byResources.set(resources, kept);
  }
  return kept;
};

export const UNREADABLE: Resolved = { space: { kind: 'unreadable' }, converter: undefined, bytes: 0, profiles: [] };
// Finds a kept space or refusal, linking its parsed object and reference when both are known.
// Each refusal takes one kept place and holds at most one reference key, since only the original indirect object can be parsed again, and the weak object keys last only while their parsed objects are held elsewhere.
const foundIn = (kept: KeptSpaces | undefined, key: PdfObject | string, at: string | undefined): KeptSpace | undefined => {
  if (kept === undefined || typeof key === 'string') {
    return kept?.spaces.get(key);
  }
  const refused = (at === undefined ? undefined : kept.refusedAt.get(at)) ?? kept.refused.get(key);
  if (refused === undefined) {
    return kept.spaces.get(key);
  }
  kept.refused.set(key, refused);
  if (refused.namesOmitted) {
    kept.named.add(key);
  }
  if (at !== undefined && refused.at === undefined) {
    refused.at = at;
    kept.refusedAt.set(at, refused);
    if (refused.namesOmitted) {
      kept.namedAt.add(at);
    }
  }
  return { resolved: UNREADABLE, height: refused.height, alone: refused.alone };
};

// Where a space resolved now is kept, as the resolver gives it: the mode, its NamedColorants, and whether it or a part of it names a colorant `omitColorants` names.
export interface Placement {
  readonly mode: ColourMode;
  readonly colorants: NamedColorants;
  readonly namesOmitted: boolean;
}

// A space found kept, or remembered as refused, if any, and whether finding it found that it names a colorant `omitColorants` names.
interface KnownSpace {
  readonly found: KeptSpace | undefined;
  readonly namesOmitted: boolean;
}

// The colour resolver's two books of the spaces it keeps, at KEPT_SPACE_BYTES and KEPT_SPACES scaled by `keptStateScaleBytes`: the spaces it really keeps, with the ICC conversions they share, what they count and how often they were dropped, and beside them the book of a resolver that kept nothing (AloneKept), from which every decision building a space is made, so that what the resolver keeps changes only the work it does and what that work charges.
export class KeptSpaceLedger {
  readonly maxBytes: number;
  private readonly maxSpaces: number;
  // The kept spaces of each mode by the resources they were resolved with, held weakly so that the resolver keeps no resources dictionary alive, and those resolved with none; the modes share one count and one bound.
  private kept = keptByMode();
  private keptWithoutResources = keptWithoutResourcesByMode();
  // The kept spaces resolved with NamedColorants `drawn` that name a colorant `omitColorants` names, or have a part that does, by mode and resources as the others are, and counted with them.
  private keptDrawn = keptByMode();
  private keptDrawnWithoutResources = keptWithoutResourcesByMode();
  private keptSpaces = 0;
  private countedBytes = 0;
  // How many times the kept spaces have been dropped, so that a space being kept can tell whether they were dropped since its build began.
  private dropCount = 0;
  // The ICC conversions the kept spaces hold, by the reference of their profile stream and their Range, so that spaces naming one stream, or one space parsed again, parse it once; dropped with the kept spaces, whose bytes count their profiles.
  private iccKept = new Map<string, SharedProfile>();
  // The kept spaces a resolver that kept nothing would hold while it builds the kept space being built, if any.
  private alone: AloneKept = NOTHING_KEPT;
  // What the real book has taken through `held`, moved to what it counts; the book of a resolver that kept nothing takes nothing, so that no decision building a space depends on it.
  private readonly held: HeldMirror;

  constructor(keptStateScaleBytes: number, held: HeldCount | undefined) {
    this.maxBytes = scaledBound(KEPT_SPACE_BYTES, keptStateScaleBytes);
    this.maxSpaces = scaledCount(KEPT_SPACES, keptStateScaleBytes);
    this.held = new HeldMirror(held);
  }

  // Gives back what the kept spaces took through `held`.
  releaseHeld(): void {
    this.held.to(0);
  }

  // The bytes the kept spaces count, at most `maxBytes`.
  get counted(): number {
    return this.countedBytes;
  }

  // How many times the kept spaces have been dropped.
  get drops(): number {
    return this.dropCount;
  }

  // The ICC conversion the kept spaces hold under `key`, if any.
  profile(key: string): SharedProfile | undefined {
    return this.iccKept.get(key);
  }

  // Begins the book of a resolver that kept nothing for a kept space being built: that resolver would begin each kept space with nothing kept, since a kept space reads at most one other kept space, an Indexed base, a Pattern space's underlying space or an alternate, and reads it before anything that could keep a space, so that what it keeps around a space being built is what building that one space keeps.
  startAlone(): void {
    this.alone = NOTHING_KEPT;
  }

  // Leaves the book of a resolver that kept nothing as building a space found kept would leave it.
  resumeAlone(alone: AloneKept): void {
    this.alone = alone;
  }

  // Drops every kept space and the profiles they hold.
  drop(): void {
    this.kept = keptByMode();
    this.keptWithoutResources = keptWithoutResourcesByMode();
    this.keptDrawn = keptByMode();
    this.keptDrawnWithoutResources = keptWithoutResourcesByMode();
    this.iccKept = new Map();
    this.keptSpaces = 0;
    this.countedBytes = 0;
    this.held.to(0);
    this.dropCount++;
  }

  // Refuses the space being built once `running`, a part of what it will count, passes KEPT_SPACE_BYTES, and drops the kept spaces once they and `running` together would, so that the kept spaces and the space being built never count more than KEPT_SPACE_BYTES together; that drop compares `running` less `held`, what of it the kept spaces count otherwise (Resolved `kept`), the decoded bytes of a profile they already hold among them, so that a space reading what is kept does not drop it. The kept spaces of a resolver that kept nothing are dropped as theirs would be, for all of `running`.
  check(running: number, held = 0): void {
    if (running > this.maxBytes) {
      throw new PastSpaceBytesError();
    }
    if (this.countedBytes > 0 && this.countedBytes + running - held > this.maxBytes) {
      this.drop();
    }
    if (this.alone.counted > 0 && this.alone.counted + running > this.maxBytes) {
      this.alone = NOTHING_KEPT;
    }
  }

  // The bytes the ICC profiles of `resolved` that the kept spaces of a resolver that kept nothing would not hold yet count, each profile once.
  aloneAdded(resolved: Resolved): number {
    const added = new Map(resolved.profiles.filter(profile => !this.alone.profiles.has(profile.key)).map(profile => [profile.key, profile.bytes]));
    return [...added.values()].reduce((sum, bytes) => sum + bytes, 0);
  }

  // Keeps `resolved` under `key`, dropping every kept space first when either bound would be passed, and gives what it is kept as; undefined, keeping nothing, when it alone, with the profiles it would keep, counts more than KEPT_SPACE_BYTES, which the caller refuses. `height` is the levels its build nested below it, and `dropped` whether the kept spaces were dropped since its build began. The book of a resolver that kept nothing keeps it in the same way.
  keep(
    key: PdfObject | string,
    resources: PdfDictionaryEntries | undefined,
    resolved: Resolved,
    height: number,
    dropped: boolean,
    placement: Placement,
  ): Resolved | undefined {
    // What the space would count kept alone, every profile it names among it.
    const alone = resolved.bytes + [...new Map(resolved.profiles.map(profile => [profile.key, profile.bytes])).values()].reduce((sum, bytes) => sum + bytes, 0);
    if (alone > this.maxBytes) {
      return undefined;
    }
    if (this.alone.spaces >= this.maxSpaces || this.alone.counted + resolved.bytes + this.aloneAdded(resolved) > this.maxBytes) {
      this.alone = NOTHING_KEPT;
    }
    // The profiles' keys are shared with the kept spaces before it where the space adds none, as a space that names no profile does.
    const { profiles } = this.alone;
    this.alone = {
      counted: this.alone.counted + resolved.bytes + this.aloneAdded(resolved),
      spaces: this.alone.spaces + 1,
      profiles: resolved.profiles.every(profile => profiles.has(profile.key))
        ? profiles
        : new Set([...profiles, ...resolved.profiles.map(profile => profile.key)]),
    };
    // Its `kept` figure leaves out what the kept spaces held while it was built; once they have been dropped since its build began, they no longer hold what it left out, so it counts what it counts alone, beside the profiles they do not hold.
    let fresh = this.freshProfiles(resolved);
    let counts = dropped ? resolved.bytes : keptBytesOf(resolved);
    if (this.keptSpaces >= this.maxSpaces || this.countedBytes + counts + fresh.bytes > this.maxBytes) {
      this.drop();
      // With nothing kept, every profile it names is fresh and it counts what it counts alone, which is within KEPT_SPACE_BYTES.
      fresh = this.freshProfiles(resolved);
      counts = resolved.bytes;
    }
    // It is kept with what the kept spaces count for it as its `kept` figure, so that a space built over it later, which finds it kept, counts that figure, which is what it counts alone where the kept spaces were dropped since its build began.
    this.held.to(this.countedBytes + counts + fresh.bytes);
    const held = counts === keptBytesOf(resolved) ? resolved : { ...resolved, kept: counts };
    this.keptFor(key, undefined, resources, placement).spaces.set(key, { resolved: held, height, alone: this.alone });
    for (const profile of fresh.profiles) {
      this.iccKept.set(profile.key, profile);
    }
    this.keptSpaces++;
    this.countedBytes += counts + fresh.bytes;
    return held;
  }

  // Remembers the space under `key` as refused, dropping every kept space first when KEPT_SPACES would be passed, so that it is not read again while it stays kept: a name in the kept spaces, holding nothing, and a space object among the refused, held weakly, so that the resolver does not keep alive what the space was refused for, and also under `at`, the reference it was read through, if any, so that it is found refused both when met again without that reference and after the document parses it again; `height` is the levels its build nested below it. Each counts as a kept space toward KEPT_SPACES, so that at most that many are remembered, and at least the one just refused. A resolver that kept nothing would remember it in the same way.
  keepRefused(key: PdfObject | string, at: string | undefined, resources: PdfDictionaryEntries | undefined, height: number, placement: Placement): void {
    const before = this.alone.spaces >= this.maxSpaces ? NOTHING_KEPT : this.alone;
    this.alone = { ...before, spaces: before.spaces + 1 };
    if (this.keptSpaces >= this.maxSpaces) {
      this.drop();
    }
    const kept = this.keptFor(key, at, resources, placement);
    if (typeof key === 'string') {
      kept.spaces.set(key, { resolved: UNREADABLE, height, alone: this.alone });
    } else {
      const refused: RefusedSpace = { height, alone: this.alone, at, namesOmitted: placement.namesOmitted };
      kept.refused.set(key, refused);
      if (at !== undefined) {
        kept.refusedAt.set(at, refused);
      }
    }
    this.keptSpaces++;
  }

  // The space kept, or remembered as refused, under `key`, or under `at`, the reference it was read from, and `resources` in the placement's mode, with whether it names a colorant `omitColorants` names: for a space resolved with NamedColorants `drawn`, one kept apart for that, else one kept for both unless it names such a colorant.
  known(key: PdfObject | string, at: string | undefined, resources: PdfDictionaryEntries | undefined, placement: Placement): KnownSpace {
    const { mode } = placement;
    const shared = resources === undefined ? this.keptWithoutResources[mode] : this.kept[mode].get(resources);
    const named = typeof key !== 'string' && (shared?.named.has(key) === true || (at !== undefined && shared?.namedAt.has(at) === true));
    if (placement.colorants === 'drawn') {
      const drawn = resources === undefined ? this.keptDrawnWithoutResources[mode] : this.keptDrawn[mode].get(resources);
      const found = foundIn(drawn, key, at);
      if (found !== undefined) {
        return { found, namesOmitted: true };
      }
      if (named) {
        return { found: undefined, namesOmitted: false };
      }
    }
    const found = foundIn(shared, key, at);
    return { found, namesOmitted: found !== undefined && named };
  }

  // The kept spaces under `resources` in the placement's mode that a space being kept under `key`, or remembered as refused under `at`, joins: those kept apart for NamedColorants `drawn` when it names a colorant `omitColorants` names, else those kept for both, where it is marked, under `at` if given, when it names one.
  private keptFor(key: PdfObject | string, at: string | undefined, resources: PdfDictionaryEntries | undefined, placement: Placement): KeptSpaces {
    const { mode, namesOmitted } = placement;
    const apart = placement.colorants === 'drawn' && namesOmitted;
    const kept =
      resources === undefined
        ? (apart ? this.keptDrawnWithoutResources : this.keptWithoutResources)[mode]
        : keptUnder((apart ? this.keptDrawn : this.kept)[mode], resources);
    if (namesOmitted && typeof key !== 'string') {
      kept.named.add(key);
      if (at !== undefined) {
        kept.namedAt.add(at);
      }
    }
    return kept;
  }

  // The ICC conversions of a space that no kept space holds yet, each once, and the bytes they hold.
  freshProfiles(resolved: Resolved): ProfilesToKeep {
    const fresh = new Map<string, SharedProfile>();
    for (const profile of resolved.profiles) {
      if (!this.iccKept.has(profile.key)) {
        fresh.set(profile.key, profile);
      }
    }
    const profiles = [...fresh.values()];
    return { profiles, bytes: profiles.reduce((sum, profile) => sum + profile.bytes, 0) };
  }
}
