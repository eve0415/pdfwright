import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { ContentSource, MarkedContent } from './contentEvents.ts';
import type { ColorSpaceUse, ColourUse, GraphicsState } from './graphicsState.ts';

import { dottedReferenceKey, latin1 } from '../object/objectValues.ts';

/** The bounds of a form memo: the entries it holds, the characters of its keys and of the descriptions keys share, counted together, and the bytes of the long resource names it holds for the reads of content still running. */
export interface FormMemoLimits {
  readonly entries: number;
  readonly characters: number;
  readonly nameBytes: number;
}

/** The bounds of the memo of one page interpretation: 4,096 entries, 1,048,576 characters (UTF-16 code units) and 1,048,576 bytes of long names. */
export const FORM_MEMO_LIMITS: FormMemoLimits = Object.freeze({ entries: 4096, characters: 1_048_576, nameBytes: 1_048_576 });

// A description longer than this is not kept, and what it describes is known by identity instead, which misses where the value is equal.
const MAX_DESCRIPTION = 1024;
// Colours of more components are known by identity, and names of more bytes by a number for their bytes within one read of content; describing them could cost more than the operation that made them.
const MAX_COMPONENTS = 32;
const MAX_NAME = 64;

/**
 * What a key, a description or a long name the memo keeps is counted at under a held-bytes ledger, beside two bytes for each of its UTF-16 code units: 144, above the 113.1 bytes an entry and its record held beside a key's text, and the 90.4 bytes a description and the number of the colour use it describes held beyond two bytes a code unit, at most, for 4,096 to 20,000 entries on Node 26, measured as heap used plus ArrayBuffers after a forced collection, which leaves room for a string's own header.
 */
export const FORM_MEMO_ENTRY_HELD_BYTES = 144;

const entryHeldBytes = (length: number): number => FORM_MEMO_ENTRY_HELD_BYTES + 2 * length;

/** The long names met in one read of content, by their bytes as Latin-1 text, and the bytes they hold. */
interface ReadNames {
  readonly representatives: Map<string, Uint8Array>;
  bytes: number;
  // What is taken through the memo's `held` for them.
  held: number;
}

/** What the first run of a form counted for the tiling cells and glyph procedures it is drawn in, which a skipped draw counts again, and the fewest sources of a paint event it made, undefined where it made none. */
export interface FormRun {
  readonly paints: number;
  readonly visible: number;
  readonly seen: number;
  readonly shallowest: number | undefined;
}

/** Everything a form's paints can depend on at one draw, apart from the transformation matrix and the clip. */
export interface FormDraw {
  /** The form's object number and generation. */
  readonly reference: string;
  /** The document's object revision read before the draw. */
  readonly revision: number;
  readonly depth: number;
  /** The streams being drawn, as `FormMemo.active` numbers them. */
  readonly active: number;
  readonly sources: ReadonlyArray<ContentSource>;
  readonly colour: ColourUse;
  readonly resourceChain: ReadonlyArray<PdfDictionaryEntries | undefined>;
  readonly inherited: PdfDictionaryEntries | undefined;
  readonly hidden: boolean | 'contested';
  readonly markedContent: ReadonlyArray<MarkedContent>;
  readonly state: GraphicsState;
}

// A number as text that tells -0 and NaN from 0.
const num = (value: number): string => (Object.is(value, -0) ? '-0' : String(value));

// Text that cannot run into the text after it.
const text = (value: string): string => `${String(value.length)}:${value}`;

const reference = (value: PdfReference | undefined): string => (value === undefined ? 'u' : dottedReferenceKey(value));

const flag = (value: boolean): string => (value ? '1' : '0');

// A source as text, or undefined for a glyph whose font key and name together pass MAX_DESCRIPTION characters, which is not described, so that describing a source costs a bounded amount.
const describeSource = (source: ContentSource): string | undefined => {
  switch (source.kind) {
    case 'page': {
      return 'p';
    }
    case 'form': {
      return `f${reference(source.reference)}`;
    }
    case 'tiling-pattern': {
      return `t${reference(source.reference)},${flag(source.coloured)}`;
    }
    case 'type3-glyph': {
      if (source.font.length + source.glyphName.length > MAX_DESCRIPTION) {
        return undefined;
      }
      return `g${reference(source.reference)},${text(source.font)},${text(source.glyphName)},${source.described ?? 'u'}`;
    }
    case 'annotation': {
      return `a${String(source.index)},${flag(source.printable)}`;
    }
    case 'soft-mask': {
      return `m${reference(source.group)}`;
    }
  }
};

type StateField = ((state: GraphicsState, memo: FormMemo) => string) | undefined;

// Each parameter of the graphics state a form starts in, as the key writes it; a parameter added to GraphicsState fails to type-check here until it is given a description or left out with a reason.
const STATE = {
  // Positions only: a paint reports the transformation matrix, which a skipped draw does not report. A draw under a matrix that is not finite or in a tiling cell a paint under one draws, and a run that made a paint under one, are neither keyed nor kept.
  ctm: undefined,
  // Read only for covered rectangles, which no handler of a memoised interpretation receives; a paint that the clip hides is reported all the same.
  clip: undefined,
  fill: (state, memo) => String(memo.colour(state.fill)),
  stroke: (state, memo) => String(memo.colour(state.stroke)),
  // A font by the identity its cache gives it. A dropped font read again shares it while the cache keeps its record and the object revision is the same; a selection whose model was let go is known by a new object from then on, since the font it reads again can differ after an edit.
  font: (state, memo) => String(memo.identity(state.font?.selection.drawnAs)),
  fontSize: state => num(state.fontSize),
  characterSpacing: state => num(state.characterSpacing),
  wordSpacing: state => num(state.wordSpacing),
  horizontalScaling: state => num(state.horizontalScaling),
  leading: state => num(state.leading),
  renderMode: state => num(state.renderMode),
  rise: state => num(state.rise),
  fillAlpha: state => num(state.fillAlpha),
  strokeAlpha: state => num(state.strokeAlpha),
  blendMode: state => text(state.blendMode),
  // Paints read only whether a soft mask or a transfer function is set; a soft mask's own group is drawn where gs sets it.
  softMask: state => flag(state.softMask !== undefined),
  strokeOverprint: state => flag(state.strokeOverprint),
  fillOverprint: state => flag(state.fillOverprint),
  overprintMode: state => num(state.overprintMode),
  transfer: state => flag(state.transfer !== undefined),
  // Kept only for a draw handler, which a memoised interpretation refuses.
  line: undefined,
  drawClip: undefined,
  // Its plateGroup is kept only for a cover handler, which a memoised interpretation refuses.
  group: ({ group }) => `${num(group.alpha)},${text(group.blendMode)},${flag(group.softMasked)},${flag(group.transfer !== undefined)}`,
} as const satisfies { readonly [Field in keyof GraphicsState]-?: StateField };

const STATE_FIELDS: ReadonlyArray<(state: GraphicsState, memo: FormMemo) => string> = Object.values<StateField>(STATE).filter(field => field !== undefined);

/**
 * The draws of forms a page interpretation has run, by the inputs that decide what a form paints, so that a later draw with equal inputs can be skipped.
 * A key compares colours, the streams a draw is in and the streams being drawn by value, resource dictionaries by identity, which an object parsed again makes a miss rather than a wrong hit, and fonts by the identity their cache gives them. A new identity after an edit or a forgotten record makes a miss.
 * It holds at most `limits.entries` entries and `limits.characters` characters of keys and of the descriptions they share; past either, a draw is not stored, and a description is not kept but replaced by the identity of what it describes.
 * Beside them it shares resource names of more than 64 bytes within each read of content, keeping up to `limits.nameBytes` bytes of distinct names in reads still running.
 * Given `held`, it takes FORM_MEMO_ENTRY_HELD_BYTES and two bytes for each UTF-16 code unit of each key, description and long name before keeping it, gives back a read's names when the read ends, and gives back the rest at `releaseHeld` (CWE-770); the numbers it gives objects, held weakly, are not counted.
 */
export class FormMemo {
  private readonly limits: FormMemoLimits;
  private readonly held: HeldCount | undefined;
  // What is taken through `held` for the keys and descriptions kept, released at `releaseHeld`; a read's names are taken with its table.
  private heldBytes = 0;
  private characters = 0;
  private built = 0;
  private next = 1;
  private readonly runs = new Map<string, FormRun>();
  private readonly interned = new Map<string, number>();
  private readonly identities = new WeakMap<WeakKey, number>();
  private readonly values = new WeakMap<WeakKey, number>();
  // A name's representative stays available through its array after the read's table is dropped.
  private readonly nameRepresentatives = new WeakMap<Uint8Array, Uint8Array>();
  private readonly readNames = new Map<number, ReadNames>();
  private nameBytes = 0;

  constructor(limits: FormMemoLimits = FORM_MEMO_LIMITS, held?: HeldCount) {
    this.limits = limits;
    this.held = held;
  }

  /** Gives back what the memo took through `held`, when the interpretation ends. */
  releaseHeld(): void {
    let bytes = this.heldBytes;
    for (const read of this.readNames.values()) {
      bytes += read.held;
      read.held = 0;
    }
    this.held?.release(bytes);
    this.heldBytes = 0;
  }

  // Takes what keeping a key or description of `length` code units is counted at, before it is kept.
  private hold(length: number): void {
    if (this.held !== undefined) {
      const bytes = entryHeldBytes(length);
      this.held.reserve(bytes);
      this.heldBytes += bytes;
    }
  }

  /** The number of entries stored. */
  get size(): number {
    return this.runs.size;
  }

  /** The characters of the descriptions it has built, kept or not: the work of describing what keys compare by value. */
  get described(): number {
    return this.built;
  }

  /** A number for an object, the same for the same object and never given to another value; 0 for undefined. */
  identity(value: WeakKey | undefined): number {
    if (value === undefined) {
      return 0;
    }
    let id = this.identities.get(value);
    if (id === undefined) {
      id = this.next++;
      this.identities.set(value, id);
    }
    return id;
  }

  /** Records the first array of a long ColorSpace resource name in its read, or the name's own array if keeping its bytes would pass the bound. */
  noteName(name: Uint8Array, read: number): void {
    if (name.length <= MAX_NAME || this.nameRepresentatives.has(name)) {
      return;
    }
    let names = this.readNames.get(read);
    const spelling = latin1(name);
    const representative = names?.representatives.get(spelling);
    if (representative === undefined && this.nameBytes + name.length <= this.limits.nameBytes) {
      const held = this.held === undefined ? 0 : entryHeldBytes(spelling.length);
      this.held?.reserve(held);
      if (names === undefined) {
        names = { representatives: new Map(), bytes: 0, held: 0 };
        this.readNames.set(read, names);
      }
      names.held += held;
      names.representatives.set(spelling, name);
      names.bytes += name.length;
      this.nameBytes += name.length;
    }
    this.nameRepresentatives.set(name, representative ?? name);
  }

  /** Drops the long-name tables of the `count` reads numbered from `first`. */
  endReads(first: number, count: number): void {
    for (let read = first; read < first + count; read++) {
      const names = this.readNames.get(read);
      if (names !== undefined) {
        this.nameBytes -= names.bytes;
        this.held?.release(names.held);
        this.readNames.delete(read);
      }
    }
  }

  // The number of a description, the same for equal descriptions while they fit the bounds; past them, `otherwise`.
  private intern(description: string, otherwise: () => number): number {
    this.built += description.length;
    const known = this.interned.get(description);
    if (known !== undefined) {
      return known;
    }
    if (description.length > MAX_DESCRIPTION || this.characters + description.length > this.limits.characters) {
      return otherwise();
    }
    this.hold(description.length);
    const id = this.next++;
    this.interned.set(description, id);
    this.characters += description.length;
    return id;
  }

  /** A number for a colour use, equal for uses whose space, resource name, components, pattern and indirect object are equal: a space and a pattern by identity, and a resource name of more than 64 bytes by its bytes within the read of content that parsed it. */
  colour(use: ColorSpaceUse): number {
    const known = this.values.get(use);
    if (known !== undefined) {
      return known;
    }
    let id: number;
    if (use.components.length > MAX_COMPONENTS) {
      id = this.identity(use);
    } else {
      const { space, resourceName } = use;
      const spaceText = space?.kind === 'name' && space.bytes.length <= MAX_NAME ? `n${text(latin1(space.bytes))}` : `o${String(this.identity(space))}`;
      let nameText = 'u';
      if (resourceName !== undefined) {
        nameText =
          resourceName.length <= MAX_NAME
            ? `n${text(latin1(resourceName))}`
            : `o${String(this.identity(this.nameRepresentatives.get(resourceName) ?? resourceName))}`;
      }
      const components = use.components.map(value => num(value)).join(',');
      const indirect = use.reference === undefined ? 'u' : `${reference(use.reference)}@${use.revision === undefined ? 'u' : num(use.revision)}`;
      id = this.intern(`c${spaceText}|${nameText}|${components}|${String(this.identity(use.pattern))}|${indirect}`, () => this.identity(use));
    }
    this.values.set(use, id);
    return id;
  }

  /** A number for the streams an event is in, equal for arrays of equal sources. */
  sources(sources: ReadonlyArray<ContentSource>): number {
    const known = this.values.get(sources);
    if (known !== undefined) {
      return known;
    }
    const described: Array<string> = [];
    for (const source of sources) {
      const description = describeSource(source);
      if (description === undefined) {
        break;
      }
      described.push(description);
    }
    const id = described.length < sources.length ? this.identity(sources) : this.intern(`s${described.join('/')}`, () => this.identity(sources));
    this.values.set(sources, id);
    return id;
  }

  /** Numbers `child`, which is `parent` and one source more, from the number of `parent`, so that a stream nested deep is numbered at the cost of one source. */
  extend(parent: ReadonlyArray<ContentSource>, child: ReadonlyArray<ContentSource>): void {
    const last = child.at(-1);
    if (last === undefined || this.values.has(child)) {
      return;
    }
    const description = describeSource(last);
    this.values.set(
      child,
      description === undefined ? this.identity(child) : this.intern(`e${String(this.sources(parent))}/${description}`, () => this.identity(child)),
    );
  }

  /** The number of the streams being drawn when the stream `key` is entered inside those numbered `previous`. */
  active(previous: number, key: string): number {
    return this.intern(`a${String(previous)}/${key}`, () => this.next++);
  }

  /** The key of a draw, at most a few hundred characters. */
  key(draw: FormDraw): string {
    const top = draw.markedContent.at(-1);
    const parts = [
      draw.reference,
      num(draw.revision),
      num(draw.depth),
      String(draw.active),
      String(this.sources(draw.sources)),
      draw.colour,
      String(this.identity(draw.resourceChain)),
      String(this.identity(draw.inherited)),
      String(draw.hidden),
      num(draw.markedContent.length),
      flag(top?.hiddenFrom !== undefined),
      flag(top?.agreedFrom !== undefined),
    ];
    for (const field of STATE_FIELDS) {
      parts.push(field(draw.state, this));
    }
    return parts.join('|');
  }

  /** What the first run stored under `key` counted, or undefined for a key not stored. */
  get(key: string): FormRun | undefined {
    return this.runs.get(key);
  }

  /** Stores what a first run counted under its key: `stored`, `known` for a key already stored, which is left as it is, or `full` when storing it would pass the bounds. */
  store(key: string, run: FormRun): 'stored' | 'known' | 'full' {
    if (this.runs.has(key)) {
      return 'known';
    }
    if (this.runs.size >= this.limits.entries || this.characters + key.length > this.limits.characters) {
      return 'full';
    }
    this.hold(key.length);
    this.runs.set(key, run);
    this.characters += key.length;
    return 'stored';
  }
}
