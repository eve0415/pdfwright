import type { ByteView } from '../../bytes/spanView.ts';
import type { SpannedContentOperation } from '../../content/contentOperations.ts';
import type { InterpretOptions, InterpreterLimits } from '../../content/interpreter.ts';
import type { OperandStorage } from '../../content/operands.ts';
import type { OptionalContent } from '../../content/optionalContent.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { MemoryStreamBytes, StreamBytes } from '../../object/streamBytes.ts';
import type { LexContext } from '../../parse/lexer.ts';
import type { DocumentInternals } from '../documentInternals.ts';

import { ByteWriter } from '../../bytes/byteWriter.ts';
import { byteAt, byteView, writeByteRange } from '../../bytes/spanView.ts';
import { readContentByteSpans } from '../../content/contentOperations.ts';
import { interpreterLimits } from '../../content/interpreter.ts';
import { checkOperands } from '../../content/operands.ts';
import { unreadable } from '../../content/unreadable.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { numberOf } from '../../font/fontValues.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { isRegular, isWhitespace } from '../../parse/characterClass.ts';
import { DEFAULT_MAX_TOKEN_BYTES, lexerForView } from '../../parse/lexer.ts';
import { pollStop } from '../operation.ts';

/** The operations and decoded content bytes a layer filter may read, with the bytes its render-mode wrappers add, as `renderPage`'s `maxOperations` and `maxContentBytes` bound what it interprets, with what the filter has read so far; one budget is shared by every stream a placement filters. */
export interface LayerFilterBudget extends InterpreterLimits {
  operations: number;
  contentBytes: number;
}

/** What a layer filter reads its content with: the source's objects, the optional content reader that decides visibility, what happens to content outside any optional content, and the budget it counts against. */
export interface LayerFilter {
  readonly document: Pick<DocumentInternals, 'objects' | 'maxNesting'>;
  readonly optionalContent: OptionalContent;
  /** `keep` copies content whose visibility is `none` throughout; `drop` treats it as hidden. */
  readonly unlayered: 'keep' | 'drop';
  readonly budget: LayerFilterBudget;
}

/** A budget with nothing read yet, with the limits and defaults of the content interpreter; a limit that is not a non-negative safe integer throws InvalidArgumentError naming `caller`. */
export const layerFilterBudget = (caller: string, options: Pick<InterpretOptions, 'maxContentBytes' | 'maxOperations'>): LayerFilterBudget => ({
  ...interpreterLimits(caller, options),
  operations: 0,
  contentBytes: 0,
});

// The interpreter's limits on saved graphics states and open marked-content sequences.
const MAX_STATE_DEPTH = 64;

// A caller's shouldStop is asked after this many operations, as the interpreter asks it.
const STOP_POLL_OPERATIONS = 256;

const PROPERTIES = pdfName('Properties').bytes;
const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const FONT = pdfName('Font').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;

// ISO 32000-1:2008, 8.5.2, Table 59: path construction operators.
const CONSTRUCTION = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);

// 8.5.3, Table 60: path-painting operators that paint; n ends the path without painting.
const PAINTING = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);

// 9.4.3, Table 109: text-showing operators.
const SHOWING = new Set(['Tj', 'TJ', "'", '"']);

// Operators that end a run of hidden shows sharing one render-mode wrapper: those that set or save the render mode or the font, bound a text object, or draw a form, which inherits the render mode.
const ENDS_HIDDEN_RUN = new Set(['Tr', 'Tf', 'gs', 'q', 'Q', 'BT', 'ET', 'Do']);

// 9.3.6, Table 106: render modes that paint glyphs without adding them to the clipping path, and those that paint them and add them to it.
const PAINTING_MODES: ReadonlySet<number> = new Set([0, 1, 2]);
const PAINTING_CLIPPING_MODES: ReadonlySet<number> = new Set([4, 5, 6]);

// What hidden text needs to know of the font in force: a Type 3 font, whose glyph procedures (9.6.5) the renderer runs in every render mode but 3 without adding to the clipping path, one that cannot be resolved, which the renderer neither shows nor clips with, or another font.
type FontClass = 'type3' | 'unresolved' | 'other';

// The render mode in force, the bytes its Tr operand was written with, and the class of the font in force; text state is part of the graphics state q saves (8.4.1, Table 52).
interface TextState {
  readonly mode: number;
  readonly spelling: string;
  readonly font: FontClass;
}

// Content starts in render mode 0 with no font selected (9.3.1, Table 105).
const INITIAL_TEXT: TextState = { mode: 0, spelling: '0', font: 'unresolved' };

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

// The construction operators of the path being built, as start and end offsets.
interface Path {
  readonly spans: Array<number>;
  // Set when q or Q falls inside the path object, which malformed content can hold: its construction stays, and a hidden paint ends it with n.
  pinned: boolean;
}

const tooManyOperations = (limit: number): ResourceLimitError =>
  new ResourceLimitError('max-operations', `the filtered content has more than maxOperations (${String(limit)}) content operations`);

const tooManyBytes = (limit: number): ResourceLimitError =>
  new ResourceLimitError('max-content-bytes', `the filtered content is more than maxContentBytes (${String(limit)} bytes)`);

class Filter {
  private readonly context: LayerFilter;
  private readonly resources: PdfDictionaryEntries | undefined;
  readonly edits: Array<Edit> = [];
  private readonly groups: Array<Group> = [];
  private readonly marked: Array<Marked> = [];
  private path: Path | undefined;
  private clip = false;
  private inText = false;
  private text: TextState = INITIAL_TEXT;
  private run: HiddenRun | undefined;
  // The bytes the render-mode wrappers among the edits add, charged to the budget.
  private charged = 0;
  private properties: PdfDictionaryEntries | undefined | null = null;
  private xObjects: PdfDictionaryEntries | undefined | null = null;
  private fonts: PdfDictionaryEntries | undefined | null = null;
  private states: PdfDictionaryEntries | undefined | null = null;
  private readonly storage: OperandStorage = { kind: 'known', values: [], surplus: 0 };
  private readonly bytes: ByteView;

  constructor(context: LayerFilter, resources: PdfDictionaryEntries | undefined, bytes: ByteView) {
    this.context = context;
    this.resources = resources;
    this.bytes = bytes;
  }

  private remove(start: number, end: number): void {
    this.edits.push({ start, end, text: '', through: true });
  }

  // Whether optional content hides what is drawn now: an enclosing sequence's group hides it, or, with `drop`, no enclosing sequence names optional content that has an effect.
  private hidden(): boolean {
    const top = this.marked.at(-1);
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

  private category(name: Uint8Array): PdfDictionaryEntries | undefined {
    const object = this.deref(this.resources?.get(name));
    return object?.kind === 'dictionary' ? object.entries : undefined;
  }

  // 7.8.3: the value a resource name stands for, unresolved, or undefined when it is absent, null or cannot be read, as the interpreter's resource lookup gives it.
  private resource(entries: PdfDictionaryEntries | undefined, name: Uint8Array): PdfDirectObject | undefined {
    const value = entries?.get(name);
    const resolved = this.deref(value);
    return resolved === undefined || resolved.kind === 'null' ? undefined : value;
  }

  private propertyList(name: Uint8Array): PdfDirectObject | undefined {
    if (this.properties === null) {
      this.properties = this.category(PROPERTIES);
    }
    return this.resource(this.properties, name);
  }

  // Table 95: a form XObject's Subtype is Form; any other XObject draws as an image or not at all.
  private isForm(name: Uint8Array): boolean {
    if (this.xObjects === null) {
      this.xObjects = this.category(XOBJECT);
    }
    const object = this.deref(this.resource(this.xObjects, name));
    if (object?.kind !== 'stream') {
      return false;
    }
    const subtype = this.deref(object.dictionary.get(SUBTYPE));
    return subtype?.kind === 'name' && nameIs(subtype.bytes, 'Form');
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
    if (this.fonts === null) {
      this.fonts = this.category(FONT);
    }
    this.text = { ...this.text, font: this.fontClass(this.resource(this.fonts, name)) };
  }

  // 8.4.5, Table 58: a graphics state parameter dictionary's Font entry is an array [font size]; one of another form leaves the font in force, as the interpreter reads it.
  private selectStateFont(name: Uint8Array): void {
    if (this.states === null) {
      this.states = this.category(EXT_G_STATE);
    }
    const parameters = this.deref(this.resource(this.states, name));
    const entry = parameters?.kind === 'dictionary' ? this.deref(parameters.entries.get(FONT)) : undefined;
    const [font, size] = entry?.kind === 'array' ? entry.items : [];
    if (font !== undefined && numberOf(this.deref(size)) !== undefined) {
      this.text = { ...this.text, font: this.fontClass(font) };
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
      this.run = undefined;
      return;
    }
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
    const { budget } = this.context;
    // Each of the two may also take a space that keeps it apart from the byte before it.
    const bytes = open.text.length + restore.text.length + 2;
    this.charged += bytes;
    budget.contentBytes += bytes;
    // Inside a group that may still be removed, which refunds the charge, the limit is checked once that is decided or the stream ends.
    if (budget.contentBytes > budget.maxContentBytes && !this.groups.some(group => !group.kept && !group.inText)) {
      throw tooManyBytes(budget.maxContentBytes);
    }
    this.edits.push(open);
    this.run = { mode, restore: this.edits.length };
    this.edits.push(restore);
  }

  step(operation: SpannedContentOperation<MemoryStreamBytes>): void {
    const { operator, start, end } = operation;
    const checked = checkOperands(operator, operation.operands, this.storage);
    // An operator the interpreter ignores, unknown or with operands it cannot take, has no effect and is copied.
    if (checked.kind !== 'known') {
      return;
    }
    const { values } = checked;
    if (ENDS_HIDDEN_RUN.has(operator)) {
      this.run = undefined;
    }
    if (operator === 'Tr') {
      // The interpreter takes any number as the render mode; one outside Table 106 paints and clips nothing, except in a Type 3 font.
      this.text = { ...this.text, mode: numberOf(values[0]) ?? 0, spelling: numberSpelling(this.bytes, start, end) };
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
    } else if (CONSTRUCTION.has(operator)) {
      this.path ??= { spans: [], pinned: false };
      this.path.spans.push(start, end);
    } else if (operator === 'W' || operator === 'W*') {
      this.clip = true;
    } else if (PAINTING.has(operator) || operator === 'n') {
      this.paint(operator, start, end);
    } else if (operator === 'sh' || (operator === 'BI' && operation.inlineImage !== undefined)) {
      this.draw(start, end);
    } else if (operator === 'Do') {
      const [name] = values;
      if (name?.kind === 'name' && this.isForm(name.bytes)) {
        // Forms are drawn as they are until they are filtered under the scope that draws them.
        this.keep();
      } else {
        this.draw(start, end);
      }
    } else if (SHOWING.has(operator)) {
      this.show(start, end);
    }
  }

  // 8.11.3.1: a hidden shading or image paints nothing and sets no state, so it is removed.
  private draw(start: number, end: number): void {
    if (this.hidden()) {
      this.remove(start, end);
    } else {
      this.keep();
    }
  }

  // 8.5.3 and 8.5.4: a hidden path paints nothing, and a pending W or W* still clips, so with a clip its painting operator becomes n; without one the path object is removed, since the current point does not outlive it (8.5.2). Visibility is decided at the painting operator, as the interpreter decides it.
  private paint(operator: string, start: number, end: number): void {
    const { path, clip } = this;
    this.path = undefined;
    this.clip = false;
    if (!this.hidden()) {
      if (operator !== 'n') {
        this.keep();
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
    if (this.marked.length >= MAX_STATE_DEPTH) {
      throw new ResourceLimitError('marked-content-depth', `marked content nests deeper than ${String(MAX_STATE_DEPTH)}`);
    }
    const [tag, list] = values;
    const parent = this.marked.at(-1);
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
  for (const edit of edits.toSorted((left, right) => left.start - right.start || left.end - right.end)) {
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

/**
 * Writes what one decoded content stream draws under the visibility `filter.optionalContent` gives and nothing else, copying every kept operation byte for byte (ISO 32000-1:2008, 8.11.3.1).
 * Graphics state operators stay wherever they are. A hidden path object loses its construction and painting operators, or, with a pending clip, its painting operator becomes n (8.5.4). Hidden shadings, inline images and image XObjects are removed. Marked content with the tag OC is removed with its EMC, other marked content stays (14.6), and an EMC with no sequence open in the stream is removed. A q…Q group that keeps nothing is removed whole (8.4.2), unless it opens or closes inside a text object.
 * A hidden text show stays, so that it still moves the text position and `"` still sets the spacing (9.4.3, Table 109), and is wrapped as `<k> Tr <show> <restore> Tr`, `<restore>` being the Tr operand in force as written and consecutive hidden shows sharing one wrapper: `k` is 3 in modes 0 to 2 and 7 in modes 4 to 6, so that hidden clipping text still clips, and 3 in every mode for a Type 3 font or a font that cannot be resolved; a show in mode 3, or in mode 7 in another font, is not wrapped (9.3.6, Table 106). The stream starts in mode 0 with no font, and Tf or a graphics state's Font entry selects one (8.4.5, Table 58). A kept show, in any mode, is kept content of its group, and a hidden one is only outside a text object, where the text matrix it moves outlives Q.
 * Form XObjects are copied as they are, whatever their visibility, and count as kept content of their group.
 * Content that cannot be read, such as an unterminated string, throws the ParseError of the content reader rather than being cut short (ISO 32000-1:2008, 7.8.2).
 * A q…Q group holding whole text objects and no kept content is removed whole, so the text matrix they leave does not reach a later show outside any text object, which content conforming to 9.4.1 does not have.
 * The operations and decoded bytes read, and the bytes the render-mode wrappers add, count against `filter.budget`: past its maxOperations throws ResourceLimitError `max-operations`, past its maxContentBytes `max-content-bytes`, and graphics states or marked content nested deeper than 64 `graphics-state-depth` or `marked-content-depth`.
 */
export const filterLayers = (content: StreamBytes, resources: PdfDictionaryEntries | undefined, filter: LayerFilter): Uint8Array<ArrayBuffer> => {
  const { budget } = filter;
  budget.contentBytes += content.byteLength;
  if (budget.contentBytes > budget.maxContentBytes) {
    throw tooManyBytes(budget.maxContentBytes);
  }
  const bytes = byteView(content);
  const filtering = new Filter(filter, resources, bytes);
  for (const operation of readContentByteSpans(content, filter.document.maxNesting)) {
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
  return writeEdited(bytes, content.byteLength, filtering.edits);
};
