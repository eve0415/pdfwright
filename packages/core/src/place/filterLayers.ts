import type { OperandStorage } from '../content/operands.ts';
import type { ResourceCategory } from '../document/resourceSharing.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { ByteView } from '../object/spanView.ts';
import type { MemoryStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { SpannedContentOperation } from '../parse/contentOperations.ts';
import type { LexContext } from '../parse/lexer.ts';
import type { AlternateImage, FilteredContent, FormScope, FormVariant, LayerFilter, LayerPlan } from './layerPlan.ts';
import type { UsedNames } from './resourceNames.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { isRegular, isWhitespace } from '../bytes/characterClass.ts';
import { forEachNameUse } from '../content/nameUses.ts';
import { checkOperands, isTextRenderingMode, TEXT_SHOWING } from '../content/operands.ts';
import { allocate } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { decodedBytesOrError } from '../filter/readStream.ts';
import { nameIs } from '../object/nameBytes.ts';
import { numberOf, presentValue, referenceKey, referenceLabel } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteAt, byteView, writeByteRange } from '../object/spanView.ts';
import { isSourceStreamBytes } from '../object/streamBytes.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { pollStop } from '../operation/operation.ts';
import { MAX_CONTENT_DEPTH, MAX_STATE_DEPTH, PATH_CONSTRUCTION, readTransientContent, STOP_POLL_OPERATIONS } from '../parse/contentOperations.ts';
import { DEFAULT_MAX_TOKEN_BYTES, lexerForView } from '../parse/lexer.ts';

import { ownResources, tooManyBytes, tooManyOperations } from './layerPlan.ts';
import { addName, categoryKey } from './resourceNames.ts';

const SUBTYPE = pdfName('Subtype').bytes;
const FONT = pdfName('Font').bytes;
const RESOURCES = pdfName('Resources').bytes;
const OPTIONAL_CONTENT = pdfName('OC').bytes;
const ALTERNATES = pdfName('Alternates').bytes;
const IMAGE = pdfName('Image').bytes;

// 8.5.3, Table 60: path-painting operators that paint; n ends the path without painting.
const PAINTING = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);

// Operators that end a run of hidden shows sharing one render-mode wrapper: those that set or save the render mode or the font, bound a text object, or draw a form, which inherits the render mode.
const ENDS_HIDDEN_RUN = new Set(['Tr', 'Tf', 'gs', 'q', 'Q', 'BT', 'ET', 'Do']);

// 9.3.6, Table 106: render modes that paint glyphs without adding them to the clipping path, and those that paint them and add them to it.
const PAINTING_MODES: ReadonlySet<number> = new Set([0, 1, 2]);
const PAINTING_CLIPPING_MODES: ReadonlySet<number> = new Set([4, 5, 6]);

// What hidden text needs to know of the font in force: a Type 3 font, whose glyph procedures (9.6.5) the renderer runs in every render mode but 3 without adding to the clipping path, one that cannot be resolved, which the renderer neither shows nor clips with, or another font.
type FontClass = 'type3' | 'unresolved' | 'other';

// The render mode in force, the bytes its Tr operand was written with, and the class of the font in force, with whether each is still the one a form inherited from its caller; text state is part of the graphics state q saves (8.4.1, Table 52).
interface TextState {
  readonly mode: number;
  readonly spelling: string;
  readonly font: FontClass;
  readonly inheritedMode: boolean;
  readonly inheritedFont: boolean;
}

// A page's content starts in render mode 0 with no font selected (9.3.1, Table 105).
const INITIAL_TEXT: TextState = { mode: 0, spelling: '0', font: 'unresolved', inheritedMode: false, inheritedFont: false };

/**
 * The render mode a hidden show is written in, so that it paints nothing while it still advances the text position and still adds to the clipping path, as hidden text does (ISO 32000-1:2008, 8.11.3.1, 9.3.6, Table 106); undefined when the show already paints nothing.
 * Mode 7 adds glyphs to the clipping path as modes 4 to 6 do, and mode 3 neither paints nor clips. A Type 3 font, and a font that cannot be resolved, take 3 in every mode but 3, since the renderer runs Type 3 glyph procedures in every other mode and adds nothing of them to the clipping path.
 */
const hiddenMode = ({ mode, font }: TextState): 3 | 7 | undefined => {
  if (mode === 3) {
    return undefined;
  }
  if (font !== 'other' || PAINTING_MODES.has(mode)) {
    return 3;
  }
  return PAINTING_CLIPPING_MODES.has(mode) ? 7 : undefined;
};

// Reads the spelling of a Tr operand; the operations' reader has already lexed the same bytes, so nothing is reported.
const SPELLING: LexContext = {
  maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
  maxObjectBytes: Number.POSITIVE_INFINITY,
  keywordSpelling: true,
  warn: (): void => {
    // The operations' reader has read these bytes already.
  },
};

// The bytes of the last number between `start` and `end`, which is the operand of a Tr operation the operand check accepted.
const numberSpelling = (bytes: ByteView, start: number, end: number): string => {
  const lexer = lexerForView(bytes, 0, start, true, SPELLING);
  let spelling = '';
  for (let token = lexer.next(); token.kind !== 'eof' && token.end < end; token = lexer.next()) {
    if (token.kind === 'integer' || token.kind === 'real') {
      spelling = '';
      for (let position = token.start; position < token.end; position++) {
        spelling += String.fromCharCode(byteAt(bytes, position) ?? 0);
      }
    }
  }
  return spelling;
};

// The wrapper of a run of hidden shows: the mode they are written in, and the index in the edits of the restore after the last of them.
interface HiddenRun {
  readonly mode: 3 | 7;
  readonly restore: number;
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  // Whether the white space after `end` goes too, so that a removed operation leaves no gap behind.
  readonly through: boolean;
}

// A marked-content sequence that is not optional content, whose operators are never removed (14.6).
interface Sequence {
  readonly start: number;
  closed: boolean;
}

// An operator that stays when the q…Q group holding it is removed: BX or EX, or a marked-content operator whose partner is outside the group.
interface Survivor {
  readonly start: number;
  readonly end: number;
  readonly kind: 'compatibility' | 'open' | 'close';
  readonly sequence: Sequence | undefined;
}

interface Group {
  readonly start: number;
  // The number of edits made before the group opened, all of which lie before it.
  readonly mark: number;
  // The wrapper bytes charged before the group opened, so that removing the group refunds those charged inside it.
  readonly charged: number;
  readonly inText: boolean;
  readonly text: TextState;
  // Whether the group keeps something, or must stay for another reason, so that it is not removed.
  kept: boolean;
  survivors: Array<Survivor>;
}

interface Marked {
  // Whether the sequence is BDC with the tag OC, whose operators are removed.
  readonly oc: boolean;
  // Whether optional content hides what this sequence holds: its own group or an enclosing one hides it.
  readonly hidden: boolean;
  // Whether this sequence or an enclosing one names optional content that has an effect, visible or hidden.
  readonly layered: boolean;
  readonly sequence: Sequence | undefined;
}

// Runs of construction operators of the path being built, as start and end offsets.
interface Path {
  readonly spans: Array<number>;
  // Set when q or Q falls inside the path object, which malformed content can hold: its construction stays, and a hidden paint ends it with n.
  pinned: boolean;
}

const tooDeep = (maxNesting: number): ResourceLimitError => {
  const limit = Math.min(maxNesting, MAX_CONTENT_DEPTH);
  return new ResourceLimitError(maxNesting <= MAX_CONTENT_DEPTH ? 'max-nesting' : 'content-stream-depth', `content streams nest deeper than ${String(limit)}`);
};

const tooManySequences = (): ResourceLimitError =>
  new ResourceLimitError('marked-content-depth', `marked content nests deeper than ${String(MAX_STATE_DEPTH)}`);

// A resource name operations of a stream look up, and whether it is absent from the resources the stream reads, which is the same at every use.
interface NameUse {
  readonly category: ResourceCategory;
  readonly name: string;
  readonly absent: boolean;
}

interface KeptNames {
  readonly names: UsedNames;
  readonly absent: boolean;
}

// Adds the names a stream keeps to those of the resource dictionary it reads; a form with Resources of its own that names a resource absent from them leaves every category of them whole but Properties.
const recordNames = (plan: LayerPlan, resources: PdfDictionaryEntries | undefined, { names, absent }: KeptNames, own: boolean): void => {
  if (resources === undefined) {
    return;
  }
  let used = plan.used.get(resources);
  if (used === undefined) {
    used = new Map();
    plan.used.set(resources, used);
  }
  for (const [category, set] of names) {
    for (const name of set) {
      addName(used, category, name);
    }
  }
  if (own && absent) {
    plan.unresolved.add(resources);
  }
};

// What a stream starts with: the page's resources, which a form without Resources reads, the text state, and the marked content open where it is drawn, which a form inherits as the interpreter's forms do, with the number of sequences open.
interface StreamStart {
  readonly page: PdfDictionaryEntries | undefined;
  readonly text: TextState;
  readonly base: Marked | undefined;
  readonly markedBase: number;
}

class Filter {
  private readonly context: LayerFilter;
  private readonly resources: PdfDictionaryEntries | undefined;
  private readonly start: StreamStart;
  readonly edits: Array<Edit> = [];
  readonly names: Map<string, FormVariant | AlternateImage> = new Map();
  private readonly groups: Array<Group> = [];
  private readonly marked: Array<Marked> = [];
  private path: Path | undefined;
  private clip = false;
  private inText = false;
  private text: TextState;
  private run: HiddenRun | undefined;
  // Whether a hidden show, or a form drawn, read the render mode or the font the stream inherited.
  readsMode = false;
  readsFont = false;
  // Whether the stream draws anything: a kept paint, show, image or form that draws.
  drew = false;
  // How many forms deep the stream's forms go, and the most marked-content sequences it holds open at once.
  height = 0;
  markedPeak = 0;
  // The bytes the render-mode wrappers among the edits add, charged to the budget.
  private charged = 0;
  private readonly categories = new Map<ResourceCategory, PdfDictionaryEntries | undefined>();
  // Every resource name an operation looks up, in the order of the operations: the offset the operation starts at and the index of the name in `nameUses`, each name listed once by its category and name, so that a use costs two numbers.
  private readonly nameIds = new Map<string, number>();
  private readonly nameUses: Array<NameUse> = [];
  private useStarts = new Float64Array(16);
  private useIds = new Uint32Array(16);
  private useCount = 0;
  private operationStart = 0;
  private readonly useName = (category: ResourceCategory, name: Uint8Array): void => {
    this.use(this.operationStart, category, name);
  };
  private readonly storage: OperandStorage = { kind: 'known', values: [], surplus: 0 };
  private readonly bytes: ByteView;
  private readonly joinPathSpans: boolean;

  constructor(context: LayerFilter, resources: PdfDictionaryEntries | undefined, bytes: ByteView, start: StreamStart, joinPathSpans: boolean) {
    this.context = context;
    this.resources = resources;
    this.bytes = bytes;
    this.joinPathSpans = joinPathSpans;
    this.start = start;
    this.text = start.text;
  }

  // The innermost marked-content sequence open, in this stream or where it is drawn.
  private top(): Marked | undefined {
    return this.marked.at(-1) ?? this.start.base;
  }

  private remove(start: number, end: number): void {
    this.edits.push({ start, end, text: '', through: true });
  }

  // Whether optional content hides what is drawn now: an enclosing sequence's group hides it, or, with `drop`, no enclosing sequence names optional content that has an effect.
  private hidden(): boolean {
    const top = this.top();
    if (top?.hidden === true) {
      return true;
    }
    return this.context.unlayered === 'drop' && top?.layered !== true;
  }

  private keep(): void {
    const group = this.groups.at(-1);
    if (group !== undefined && !group.kept) {
      group.kept = true;
      group.survivors = [];
    }
  }

  private survive(survivor: Survivor): void {
    const group = this.groups.at(-1);
    if (group !== undefined && !group.kept) {
      group.survivors.push(survivor);
    }
  }

  private deref(value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.context.document.objects.deref(value);
    } catch (error: unknown) {
      // An object that cannot be read is no resource, as the interpreter reads it.
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
  }

  private named(category: ResourceCategory): PdfDictionaryEntries | undefined {
    if (!this.categories.has(category)) {
      const object = this.deref(this.resources?.get(categoryKey(category)));
      this.categories.set(category, object?.kind === 'dictionary' ? object.entries : undefined);
    }
    return this.categories.get(category);
  }

  // 7.8.3: the value a resource name stands for, unresolved, or undefined when it is absent, null or cannot be read, as the interpreter's resource lookup gives it.
  private resource(entries: PdfDictionaryEntries | undefined, name: Uint8Array): PdfDirectObject | undefined {
    const value = entries?.get(name);
    return presentValue(this.deref(value)) === undefined ? undefined : value;
  }

  private propertyList(name: Uint8Array): PdfDirectObject | undefined {
    return this.resource(this.named('Properties'), name);
  }

  private xObject(name: Uint8Array): PdfDirectObject | undefined {
    return this.resource(this.named('XObject'), name);
  }

  // 9.6.5, Table 112: a font dictionary whose Subtype is Type3 is a Type 3 font; a value that is not a dictionary is no font.
  private fontClass(value: PdfDirectObject | undefined): FontClass {
    const font = this.deref(value);
    if (font?.kind !== 'dictionary') {
      return 'unresolved';
    }
    const subtype = this.deref(font.entries.get(SUBTYPE));
    return subtype?.kind === 'name' && nameIs(subtype.bytes, 'Type3') ? 'type3' : 'other';
  }

  // 9.3.1, Table 105: Tf selects the entry of the Font resources it names.
  private selectFont(name: Uint8Array): void {
    this.text = { ...this.text, font: this.fontClass(this.resource(this.named('Font'), name)), inheritedFont: false };
  }

  // 8.4.5, Table 58: a graphics state parameter dictionary's Font entry is an array [font size]; one of another form leaves the font in force, as the interpreter reads it.
  private selectStateFont(name: Uint8Array): void {
    const parameters = this.deref(this.resource(this.named('ExtGState'), name));
    const entry = parameters?.kind === 'dictionary' ? this.deref(parameters.entries.get(FONT)) : undefined;
    const [font, size] = entry?.kind === 'array' ? entry.items : [];
    if (font !== undefined && numberOf(this.deref(size)) !== undefined) {
      this.text = { ...this.text, font: this.fontClass(font), inheritedFont: false };
    }
  }

  // 9.4.3, Table 109: a hidden show stays, since it still moves the text position and, for ", sets the word and character spacing, but is written in a render mode that paints nothing (8.11.3.1). Consecutive hidden shows share one wrapper, which restores the Tr operand in force as it was written; the bytes a wrapper adds count against maxContentBytes, since a Tr operand can be long.
  private show(start: number, end: number): void {
    const hidden = this.hidden();
    // Text kept in any mode, invisible text included, is kept content of its group, and so is a show outside a text object, hidden or not, since the text matrix it moves outlives Q (8.4.1, Table 52, 9.4.2).
    if (!hidden || !this.inText) {
      this.keep();
    }
    if (!hidden) {
      this.drew = true;
      this.run = undefined;
      return;
    }
    this.readText();
    const mode = hiddenMode(this.text);
    if (mode === undefined) {
      this.run = undefined;
      return;
    }
    const restore: Edit = { start: end, end, text: `${this.text.spelling} Tr`, through: false };
    if (this.run?.mode === mode) {
      this.edits[this.run.restore] = restore;
      return;
    }
    const open: Edit = { start, end: start, text: `${String(mode)} Tr `, through: false };
    // Each of the two may also take a space that keeps it apart from the byte before it.
    this.charge(open.text.length + restore.text.length + 2);
    this.edits.push(open);
    this.run = { mode, restore: this.edits.length };
    this.edits.push(restore);
  }

  // Records what of the inherited text state a hidden show reads: the render mode whenever it is inherited, since it decides the wrapper and its restore, and an inherited font when the mode in force leaves the wrapper to the font or is inherited too, since another caller's mode can leave it to the font and a form's entry records what it reads once.
  private readText(): void {
    const { inheritedMode, inheritedFont } = this.text;
    if (inheritedMode) {
      this.readsMode = true;
    }
    if (inheritedFont && (inheritedMode || hiddenMode({ ...this.text, font: 'other' }) !== hiddenMode({ ...this.text, font: 'type3' }))) {
      this.readsFont = true;
    }
  }

  // Charges bytes an edit adds to the output against maxContentBytes. Inside a group that may still be removed, which refunds the charge, the limit is checked once that is decided or the stream ends.
  private charge(bytes: number): void {
    const { budget } = this.context;
    this.charged += bytes;
    budget.contentBytes += bytes;
    if (budget.contentBytes > budget.maxContentBytes && !this.groups.some(group => !group.kept && !group.inText)) {
      throw tooManyBytes(budget.maxContentBytes);
    }
  }

  // The resource names the operations the edits leave in place look up, by category, and whether one of them is absent from the resources. An edit that removes or rewrites an operation covers its first byte; one that only inserts bytes covers none.
  kept(): KeptNames {
    const names: UsedNames = new Map();
    let absent = false;
    let index = 0;
    let reach = 0;
    for (let at = 0; at < this.useCount; at++) {
      const start = this.useStarts[at] ?? 0;
      for (let edit = this.edits[index]; edit !== undefined && edit.start <= start; edit = this.edits[++index]) {
        reach = Math.max(reach, edit.end);
      }
      const use = this.nameUses[this.useIds[at] ?? 0];
      if (reach <= start && use !== undefined) {
        addName(names, use.category, use.name);
        absent ||= use.absent;
      }
    }
    return { names, absent };
  }

  // Records that the operation starting at `start` looks up `name` of `category`.
  private use(start: number, category: ResourceCategory, name: Uint8Array): void {
    const nameKey = this.context.plan.nameKeys.keyOf(name);
    const key = `${category} ${nameKey}`;
    let id = this.nameIds.get(key);
    if (id === undefined) {
      id = this.nameUses.length;
      this.nameIds.set(key, id);
      this.nameUses.push({ category, name: nameKey, absent: this.resource(this.named(category), name) === undefined });
    }
    if (this.useCount === this.useStarts.length) {
      const starts = allocate(Float64Array, this.useCount * 2, 'the offsets of the operations that look up resource names');
      starts.set(this.useStarts);
      this.useStarts = starts;
      const ids = allocate(Uint32Array, this.useCount * 2, 'the resource names those operations look up');
      ids.set(this.useIds);
      this.useIds = ids;
    }
    this.useStarts[this.useCount] = start;
    this.useIds[this.useCount] = id;
    this.useCount++;
  }

  step(operation: SpannedContentOperation<MemoryStreamBytes>): void {
    const { operator, start, end } = operation;
    const checked = checkOperands(operator, operation.operands, this.storage);
    // An operator the interpreter ignores, unknown or with operands it cannot take, has no effect and is copied.
    if (checked.kind !== 'known') {
      return;
    }
    const { values } = checked;
    this.operationStart = start;
    forEachNameUse(operator, values, operation.inlineImage, this.useName);
    if (ENDS_HIDDEN_RUN.has(operator)) {
      this.run = undefined;
    }
    if (operator === 'Tr') {
      const mode = numberOf(values[0]) ?? 0;
      // The interpreter ignores a Tr of any other number, which is copied and leaves the mode in force.
      if (isTextRenderingMode(mode)) {
        this.text = { ...this.text, mode, spelling: numberSpelling(this.bytes, start, end), inheritedMode: false };
      }
    } else if (operator === 'Tf') {
      const [name] = values;
      if (name?.kind === 'name') {
        this.selectFont(name.bytes);
      }
    } else if (operator === 'gs') {
      const [name] = values;
      if (name?.kind === 'name') {
        this.selectStateFont(name.bytes);
      }
    }
    if (operator === 'q') {
      this.save(start);
    } else if (operator === 'Q') {
      this.restore(end);
    } else if (operator === 'BT') {
      this.inText = true;
    } else if (operator === 'ET') {
      this.inText = false;
    } else if (operator === 'BX' || operator === 'EX') {
      // 8.11.3.1 applies its rule to "operators that set state that is not strictly graphics state; for example, BX and EX".
      this.survive({ start, end, kind: 'compatibility', sequence: undefined });
    } else if (operator === 'BMC' || operator === 'BDC') {
      this.begin(operation, values);
    } else if (operator === 'EMC') {
      this.endSequence(start, end);
    } else if (PATH_CONSTRUCTION.has(operator)) {
      this.construct(start, end);
    } else if (operator === 'W' || operator === 'W*') {
      this.clip = true;
    } else if (PAINTING.has(operator) || operator === 'n') {
      this.paint(operator, start, end);
    } else if (operator === 'sh' || (operator === 'BI' && operation.inlineImage !== undefined)) {
      this.draw(start, end);
    } else if (operator === 'Do') {
      const [name] = values;
      if (name?.kind === 'name') {
        this.drawXObject(name.bytes, start, end);
      }
    } else if (TEXT_SHOWING.has(operator)) {
      this.show(start, end);
    }
  }

  // 8.11.3.1: a hidden shading or image paints nothing and sets no state, so it is removed. An XObject that is neither a form nor an image draws nothing, as the interpreter reads it, and is copied where it is visible.
  private draw(start: number, end: number, draws = true): void {
    if (this.hidden()) {
      this.remove(start, end);
    } else {
      this.keep();
      this.drew ||= draws;
    }
  }

  // 8.11.3.3: a form's or image's visibility is that of its own OC entry along with the visibility where Do draws it, and 8.11.3.1 lets a form or image its entry hides be skipped entirely, so a Do in hidden content, or of an XObject whose entry hides it, is removed; a contested reading is hidden, as the renderer hides it. An image drawn is kept, and with `drop` only where optional content, its own entry included, has an effect. A form is drawn as the variant filtered under the scope that draws it, renamed, or removed when the variant keeps nothing.
  private drawXObject(name: Uint8Array, start: number, end: number): void {
    const value = this.xObject(name);
    const object = this.deref(value);
    const subtype = object?.kind === 'stream' ? this.deref(object.dictionary.get(SUBTYPE)) : undefined;
    // Table 95 and Table 89: a form's Subtype is Form and an image's Image.
    const kind = subtype?.kind !== 'name' ? undefined : nameIs(subtype.bytes, 'Form') ? 'form' : nameIs(subtype.bytes, 'Image') ? 'image' : undefined;
    // 7.3.8.1: a stream is an indirect object, so a resource that resolves to one is a reference.
    if (object?.kind !== 'stream' || value?.kind !== 'reference' || kind === undefined) {
      this.draw(start, end, false);
      return;
    }
    const entry = object.dictionary.get(OPTIONAL_CONTENT);
    const top = this.top();
    const { visibility } = this.context.optionalContent.membership(entry);
    if (top?.hidden === true || visibility === 'hidden') {
      const alternate = top?.hidden !== true && kind === 'image' ? this.visibleAlternate(object.dictionary) : undefined;
      if (alternate === undefined) {
        this.remove(start, end);
      } else {
        this.rename(alternate, start, end);
      }
      return;
    }
    const layered = top?.layered === true || visibility === 'visible';
    const unlayered = this.context.unlayered === 'drop' && !layered;
    if (kind === 'image') {
      if (unlayered) {
        this.remove(start, end);
        return;
      }
      this.keep();
      this.drew = true;
      if (entry !== undefined || object.dictionary.has(ALTERNATES)) {
        this.context.plan.images.set(referenceKey(value), value);
      }
      return;
    }
    const variant = this.formVariant(value, object, this.context.unlayered === 'drop' && layered ? 'in-kept-layer' : 'unlayered', start);
    if (variant.content === undefined) {
      this.remove(start, end);
      return;
    }
    this.rename(variant, start, end);
  }

  // Draws `drawn` in place of the XObject the Do between `start` and `end` names.
  private rename(drawn: FormVariant | AlternateImage, start: number, end: number): void {
    const text = `/${this.nameFor(drawn)} Do`;
    this.keep();
    this.drew = true;
    this.edits.push({ start, end, text, through: false });
    // The name may also take a space that keeps it apart from the byte before it.
    this.charge(text.length + 1);
  }

  // 8.9.5.4: where a base image's own OC entry hides it, the first of its alternates whose OC entry says it is visible is shown in its place, and an alternate without an OC entry never is. The alternate's image is an image XObject, which an OC entry of its own can hide as well (8.11.3.3).
  private visibleAlternate(base: PdfDictionaryEntries): AlternateImage | undefined {
    const { optionalContent, plan } = this.context;
    const alternates = this.deref(base.get(ALTERNATES));
    if (alternates?.kind !== 'array') {
      return undefined;
    }
    for (const item of alternates.items) {
      chargeItems(1);
      const alternate = this.deref(item);
      if (alternate?.kind !== 'dictionary' || optionalContent.membership(alternate.entries.get(OPTIONAL_CONTENT)).visibility !== 'visible') {
        continue;
      }
      const value = alternate.entries.get(IMAGE);
      const image = this.deref(value);
      const subtype = image?.kind === 'stream' ? this.deref(image.dictionary.get(SUBTYPE)) : undefined;
      if (value?.kind !== 'reference' || image?.kind !== 'stream' || subtype?.kind !== 'name' || !nameIs(subtype.bytes, 'Image')) {
        return undefined;
      }
      const entry = image.dictionary.get(OPTIONAL_CONTENT);
      if (optionalContent.membership(entry).visibility === 'hidden') {
        return undefined;
      }
      const key = referenceKey(value);
      if (entry !== undefined || image.dictionary.has(ALTERNATES)) {
        plan.images.set(key, value);
      }
      const known = plan.alternates.get(key) ?? { image: value };
      plan.alternates.set(key, known);
      return known;
    }
    return undefined;
  }

  // The name the variant or alternate image is drawn by in this stream's XObject resources, made once for each XObject dictionary as one its entries do not use, as colour conversion names its form copies.
  private nameFor(variant: FormVariant | AlternateImage): string {
    const { plan } = this.context;
    const xObjects = this.named('XObject');
    const value = this.resources?.get(categoryKey('XObject'));
    const holder = value?.kind === 'reference' ? referenceKey(value) : xObjects;
    let names = plan.names.get(holder);
    if (names === undefined) {
      names = { byVariant: new Map(), next: 0 };
      plan.names.set(holder, names);
    }
    let name = names.byVariant.get(variant);
    if (name === undefined) {
      do {
        chargeItems(1);
        name = `PWLAYER${String(names.next++)}`;
      } while (xObjects?.has(pdfName(name).bytes) === true);
      names.byVariant.set(variant, name);
    }
    this.names.set(name, variant);
    return name;
  }

  // The variant of a form for the scope and the text state it is drawn in: one made by an earlier draw in a state that agrees in what the form reads, whose counts are counted again, or one filtered now. A form drawn while it is filtered throws ParseError `content-cycle`, and nesting past the interpreter's limits throws its ResourceLimitError.
  private formVariant(reference: PdfReference, stream: PdfStream, scope: FormScope, offset: number): FormVariant {
    const { plan, budget, document } = this.context;
    const key = referenceKey(reference);
    if (plan.active.has(key)) {
      throw new ParseError(`the form ${referenceLabel(reference)} draws itself`, offset, 'content-cycle');
    }
    const markedBase = this.start.markedBase + this.marked.length;
    const { mode } = this.text;
    const type3 = this.text.font !== 'other';
    const entryKey = `${key} ${scope}`;
    const entry = plan.entries.get(entryKey);
    const variantKey = (readsMode: boolean, readsFont: boolean): string => `${readsMode ? String(mode) : '-'} ${readsFont ? String(type3) : '-'}`;
    let variant = entry?.variants.get(variantKey(entry.readsMode, entry.readsFont));
    if (variant === undefined) {
      if (plan.depth >= Math.min(document.maxNesting, MAX_CONTENT_DEPTH)) {
        throw tooDeep(document.maxNesting);
      }
      const decoded = decodedBytesOrError(document, stream);
      if (decoded instanceof Error) {
        throw decoded;
      }
      const value = stream.dictionary.get(RESOURCES);
      const own = ownResources(plan, value, this.deref(value));
      const owned = own !== undefined;
      const resources = own ?? this.start.page;
      const before = { operations: budget.operations, contentBytes: budget.contentBytes };
      const base: Marked = { oc: false, hidden: false, layered: scope === 'in-kept-layer', sequence: undefined };
      const text: TextState = { mode, spelling: String(mode), font: type3 ? 'type3' : 'other', inheritedMode: true, inheritedFont: true };
      plan.active.add(key);
      plan.depth++;
      let filtered: ReturnType<typeof filterStream>;
      try {
        filtered = filterStream(decoded, resources, this.context, { page: this.start.page, text, base, markedBase });
      } finally {
        plan.active.delete(key);
        plan.depth--;
      }
      const { content, filtering } = filtered;
      if (filtering.drew) {
        recordNames(plan, resources, filtering.kept(), owned);
      }
      variant = {
        form: reference,
        scope,
        renderMode: filtering.readsMode ? mode : undefined,
        type3: filtering.readsFont ? type3 : undefined,
        resources,
        content: filtering.drew ? content : undefined,
        operations: budget.operations - before.operations,
        contentBytes: budget.contentBytes - before.contentBytes,
        height: filtering.height,
        marked: filtering.markedPeak,
      };
      const variants = entry?.variants ?? new Map<string, FormVariant>();
      if (entry === undefined) {
        plan.entries.set(entryKey, { readsMode: filtering.readsMode, readsFont: filtering.readsFont, variants });
      }
      variants.set(variantKey(filtering.readsMode, filtering.readsFont), variant);
      plan.variants.push(variant);
    } else {
      // A draw of a variant made before counts what its pass counted, and is checked against the nesting limits as that pass was.
      if (plan.depth + variant.height >= Math.min(document.maxNesting, MAX_CONTENT_DEPTH)) {
        throw tooDeep(document.maxNesting);
      }
      if (markedBase + variant.marked > MAX_STATE_DEPTH) {
        throw tooManySequences();
      }
      const counted = budget.operations;
      budget.operations += variant.operations;
      if (budget.operations > budget.maxOperations) {
        throw tooManyOperations(budget.maxOperations);
      }
      // A draw that counts past a multiple of STOP_POLL_OPERATIONS asks the stop check, as the operations it counts again would.
      if (Math.floor(counted / STOP_POLL_OPERATIONS) !== Math.floor(budget.operations / STOP_POLL_OPERATIONS)) {
        pollStop();
      }
      budget.contentBytes += variant.contentBytes;
      if (budget.contentBytes > budget.maxContentBytes) {
        throw tooManyBytes(budget.maxContentBytes);
      }
    }
    // What the variant reads of the text state it inherits is read of this stream's where this stream's own is inherited too.
    this.readsMode ||= variant.renderMode !== undefined && this.text.inheritedMode;
    this.readsFont ||= variant.type3 !== undefined && this.text.inheritedFont;
    this.height = Math.max(this.height, variant.height + 1);
    this.markedPeak = Math.max(this.markedPeak, this.marked.length + variant.marked);
    return variant;
  }

  // A removal already skips the whitespace after it, so consecutive construction operators separated only by whitespace can share one span.
  private construct(start: number, end: number): void {
    const path = (this.path ??= { spans: [], pinned: false });
    if (path.pinned) {
      return;
    }
    const { spans } = path;
    const last = spans.length - 1;
    const previous = spans[last];
    // Examining a short gap saves recording the common case. Paged input is read only by the existing lexing and writing passes.
    if (this.joinPathSpans && previous !== undefined && start - previous <= 64) {
      let cursor = previous;
      while (cursor < start && isWhitespace(byteAt(this.bytes, cursor) ?? 0)) {
        cursor++;
      }
      if (cursor === start) {
        spans[last] = end;
        return;
      }
    }
    spans.push(start, end);
  }

  // 8.5.3 and 8.5.4: a hidden path paints nothing, and a pending W or W* still clips, so with a clip its painting operator becomes n; without one the path object is removed, since the current point does not outlive it (8.5.2). Visibility is decided at the painting operator, as the interpreter decides it.
  private paint(operator: string, start: number, end: number): void {
    const { path, clip } = this;
    this.path = undefined;
    this.clip = false;
    if (!this.hidden()) {
      if (operator !== 'n') {
        this.keep();
        this.drew = true;
      }
      return;
    }
    if (clip || path?.pinned === true) {
      if (operator !== 'n') {
        this.edits.push({ start, end, text: 'n', through: false });
      }
      return;
    }
    const spans = path?.spans ?? [];
    for (let index = 0; index < spans.length; index += 2) {
      this.remove(spans[index] ?? 0, spans[index + 1] ?? 0);
    }
    this.remove(start, end);
  }

  private pinPath(): boolean {
    if (this.path === undefined) {
      return false;
    }
    this.path.pinned = true;
    this.path.spans.length = 0;
    return true;
  }

  private save(start: number): void {
    if (this.groups.length >= MAX_STATE_DEPTH) {
      throw new ResourceLimitError('graphics-state-depth', `graphics states nest deeper than ${String(MAX_STATE_DEPTH)}`);
    }
    // 8.5.4: a pending W or W* is not part of the graphics state q saves, so the paint that uses it can fall on either side of the group, which therefore stays.
    const pinned = this.pinPath() || this.clip;
    this.groups.push({ start, mark: this.edits.length, charged: this.charged, inText: this.inText, text: this.text, kept: pinned, survivors: [] });
  }

  // 8.4.2: Q restores all of the graphics state q saved, so a group that keeps nothing is removed whole, except the operators that set state that is not graphics state (8.11.3.1, 14.6). A group opened or closed inside a text object stays, since the text matrices are not saved (8.4.2, 9.4.2), and so does one a path object or a pending clip crosses. An unbalanced Q, which renderers ignore, is copied.
  private restore(end: number): void {
    const group = this.groups.pop();
    if (group === undefined) {
      return;
    }
    this.text = group.text;
    if (this.pinPath() || this.clip) {
      group.kept = true;
    }
    const parent = this.groups.at(-1);
    if (group.kept || group.inText || this.inText) {
      if (parent !== undefined && !parent.kept) {
        parent.kept = true;
        parent.survivors = [];
      }
      return;
    }
    this.edits.length = group.mark;
    // The wrappers inside the group are discarded with it, so their bytes are never written.
    this.context.budget.contentBytes -= this.charged - group.charged;
    this.charged = group.charged;
    let cursor = group.start;
    const survivors: Array<Survivor> = [];
    for (const survivor of group.survivors) {
      const stays =
        survivor.kind === 'compatibility' ||
        (survivor.kind === 'open' && survivor.sequence?.closed === false) ||
        (survivor.kind === 'close' && (survivor.sequence?.start ?? 0) < group.start);
      if (stays) {
        if (survivor.start > cursor) {
          this.edits.push({ start: cursor, end: survivor.start, text: '', through: false });
        }
        cursor = survivor.end;
        survivors.push(survivor);
      }
    }
    this.remove(cursor, end);
    if (parent !== undefined && !parent.kept) {
      // A loop rather than a spread, which can pass more arguments than an engine takes.
      for (const survivor of survivors) {
        parent.survivors.push(survivor);
      }
    }
  }

  // 14.6, Table 320, and 8.11.3.2: BDC with the tag OC begins optional content only when its property list is a name the Properties resources define; its operators are removed whether named or written in place, and other marked content is copied.
  private begin(operation: SpannedContentOperation<MemoryStreamBytes>, values: ReadonlyArray<PdfDirectObject>): void {
    const { operator, start, end } = operation;
    if (this.start.markedBase + this.marked.length >= MAX_STATE_DEPTH) {
      throw tooManySequences();
    }
    this.markedPeak = Math.max(this.markedPeak, this.marked.length + 1);
    const [tag, list] = values;
    const parent = this.top();
    const oc = operator === 'BDC' && tag?.kind === 'name' && nameIs(tag.bytes, 'OC');
    if (oc) {
      const named = list?.kind === 'name' ? this.propertyList(list.bytes) : undefined;
      const visibility = named === undefined ? 'none' : this.context.optionalContent.membership(named).visibility;
      this.marked.push({
        oc: true,
        // A contested reading is hidden, as the renderer hides it.
        hidden: parent?.hidden === true || visibility === 'hidden',
        layered: parent?.layered === true || visibility !== 'none',
        sequence: undefined,
      });
      this.remove(start, end);
      return;
    }
    const sequence: Sequence = { start, closed: false };
    this.marked.push({ oc: false, hidden: parent?.hidden === true, layered: parent?.layered === true, sequence });
    this.survive({ start, end, kind: 'open', sequence });
  }

  // An EMC with no sequence open in this stream would end a sequence of the stream drawing it, as renderers read it, so it is removed; so is the EMC of optional content.
  private endSequence(start: number, end: number): void {
    const open = this.marked.pop();
    if (open?.sequence === undefined) {
      this.remove(start, end);
      return;
    }
    open.sequence.closed = true;
    this.survive({ start, end, kind: 'close', sequence: open.sequence });
  }
}

const writeEdited = (bytes: ReturnType<typeof byteView>, length: number, edits: ReadonlyArray<Edit>): Uint8Array<ArrayBuffer> => {
  const writer = new ByteWriter();
  let cursor = 0;
  // The bytes are read forward only. A space keeps two regular characters that a removal brings together from joining into one token (7.2.2).
  const write = (from: number, to: number): void => {
    if (from >= to) {
      return;
    }
    const last = writer.last;
    if (last !== undefined && isRegular(last) && isRegular(byteAt(bytes, from) ?? 0)) {
      writer.writeByte(0x20);
    }
    writeByteRange(writer, bytes, from, to);
  };
  for (const edit of edits) {
    write(cursor, edit.start);
    if (edit.text !== '') {
      const last = writer.last;
      if (last !== undefined && isRegular(last)) {
        writer.writeByte(0x20);
      }
      writer.writeAscii(edit.text);
    }
    cursor = Math.max(cursor, edit.end);
    while (edit.through && cursor < length && isWhitespace(byteAt(bytes, cursor) ?? 0)) {
      cursor++;
    }
  }
  write(cursor, length);
  const result = writer.toUint8Array();
  writer.release();
  return result;
};

// Filters one decoded content stream from `start`, counting against the filter's budget.
const filterStream = (
  content: StreamBytes,
  resources: PdfDictionaryEntries | undefined,
  filter: LayerFilter,
  start: StreamStart,
): { readonly content: FilteredContent; readonly filtering: Filter } => {
  const { budget } = filter;
  budget.contentBytes += content.byteLength;
  if (budget.contentBytes > budget.maxContentBytes) {
    throw tooManyBytes(budget.maxContentBytes);
  }
  const bytes = byteView(content);
  const filtering = new Filter(filter, resources, bytes, start, !isSourceStreamBytes(content));
  for (const operation of readTransientContent([content], filter.document.maxNesting)) {
    if (++budget.operations > budget.maxOperations) {
      throw tooManyOperations(budget.maxOperations);
    }
    if (budget.operations % STOP_POLL_OPERATIONS === 0) {
      pollStop();
    }
    filtering.step(operation);
  }
  if (budget.contentBytes > budget.maxContentBytes) {
    throw tooManyBytes(budget.maxContentBytes);
  }
  // Writing and resource pruning both walk the same edits in byte order.
  filtering.edits.sort((left, right) => left.start - right.start || left.end - right.end);
  return { content: { bytes: writeEdited(bytes, content.byteLength, filtering.edits), names: filtering.names }, filtering };
};

/**
 * Writes what one decoded content stream of a page draws under the visibility `filter.optionalContent` gives and nothing else, copying every kept operation byte for byte (ISO 32000-1:2008, 8.11.3.1).
 * Graphics state operators stay wherever they are. A hidden path object loses its construction and painting operators, or, with a pending clip, its painting operator becomes n (8.5.4). Hidden shadings, inline images and image XObjects are removed. Marked content with the tag OC is removed with its EMC, other marked content stays (14.6), and an EMC with no sequence open in the stream is removed. A q…Q group that keeps nothing is removed whole (8.4.2), unless it opens or closes inside a text object.
 * A hidden text show stays, so that it still moves the text position and `"` still sets the spacing (9.4.3, Table 109), and is wrapped as `<k> Tr <show> <restore> Tr`, `<restore>` being the Tr operand in force as written and consecutive hidden shows sharing one wrapper: `k` is 3 in modes 0 to 2 and 7 in modes 4 to 6, so that hidden clipping text still clips, and 3 in every mode for a Type 3 font or a font that cannot be resolved; a show in mode 3, or in mode 7 in another font, is not wrapped (9.3.6, Table 106). The stream starts in mode 0 with no font, and Tf or a graphics state's Font entry selects one (8.4.5, Table 58). A kept show, in any mode, is kept content of its group, and a hidden one is only outside a text object, where the text matrix it moves outlives Q.
 * A Do in hidden content, or of a form or image whose own OC entry hides it, is removed (8.11.3.1, 8.11.3.3), but for an image with a visible alternate image, whose first such alternate it draws under a new name (8.9.5.4); an image drawn is kept, and recorded in `filter.plan.images` when it has an OC entry or alternate images. A form drawn is filtered by the same rules under the state it starts with (8.10.1): the marked content open where it is drawn, which gives its scope, in a group the selection keeps or outside any optional content, and the render mode and font in force. Each form has one variant for each scope and, where a hidden show reads them before the form sets its own, each inherited render mode and Type 3-ness of the inherited font; a hidden show restores the inherited mode as the variant records it, since q and Q cannot stand in for the restore inside a text object (8.2, Figure 9). The Do is renamed to a name of `PWLAYER` and a number that the resource dictionary the stream reads does not use, listed in the result's `names`, or removed when the variant keeps nothing. Variants are recorded in `filter.plan.variants`. A form drawn while it is filtered throws ParseError `content-cycle`, and a form whose data cannot be decoded throws the ParseError or UnsupportedFeatureError of its decoding. Soft-mask groups, tiling-pattern cells, shading patterns and Type 3 glyph procedures are not filtered; `layerResources` checks them.
 * The resource names the operations the result keeps look up are recorded in `filter.plan.used`, against the resource dictionary they are looked up in, for `layerResources` to prune the copied resources to.
 * Content that cannot be read, such as an unterminated string, throws the ParseError of the content reader rather than being cut short (ISO 32000-1:2008, 7.8.2).
 * A q…Q group holding whole text objects and no kept content is removed whole, so the text matrix they leave does not reach a later show outside any text object, which content conforming to 9.4.1 does not have.
 * The operations and decoded bytes read, and the bytes the render-mode wrappers and renamed Do operators add, count against `filter.budget`, a form's at every draw, a variant drawn again counting what its first pass counted: past its maxOperations throws ResourceLimitError `max-operations`, past its maxContentBytes `max-content-bytes`, graphics states or marked content nested deeper than 64 `graphics-state-depth` or `marked-content-depth`, the marked content of a form counting with that open where it is drawn, and forms nested deeper than the document's maxNesting or 64, as the interpreter limits them, `max-nesting` or `content-stream-depth`.
 */
export const filterLayers = (content: StreamBytes, resources: PdfDictionaryEntries | undefined, filter: LayerFilter): FilteredContent => {
  const { content: filtered, filtering } = filterStream(content, resources, filter, {
    page: resources,
    text: INITIAL_TEXT,
    base: undefined,
    markedBase: 0,
  });
  recordNames(filter.plan, resources, filtering.kept(), false);
  return filtered;
};
