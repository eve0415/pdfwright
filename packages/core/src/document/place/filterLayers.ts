import type { SpannedContentOperation } from '../../content/contentOperations.ts';
import type { InterpretOptions, InterpreterLimits } from '../../content/interpreter.ts';
import type { OperandStorage } from '../../content/operands.ts';
import type { OptionalContent } from '../../content/optionalContent.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../../object/pdfObject.ts';
import type { MemoryStreamBytes, StreamBytes } from '../../object/streamBytes.ts';
import type { DocumentInternals } from '../documentInternals.ts';

import { ByteWriter } from '../../bytes/byteWriter.ts';
import { byteAt, byteView, writeByteRange } from '../../bytes/spanView.ts';
import { readContentByteSpans } from '../../content/contentOperations.ts';
import { interpreterLimits } from '../../content/interpreter.ts';
import { checkOperands } from '../../content/operands.ts';
import { unreadable } from '../../content/unreadable.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { nameIs } from '../../object/nameBytes.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { isRegular, isWhitespace } from '../../parse/characterClass.ts';
import { pollStop } from '../operation.ts';

/** The operations and decoded content bytes a layer filter may read, as `renderPage`'s `maxOperations` and `maxContentBytes` bound what it interprets, with what the filter has read so far; one budget is shared by every stream a placement filters. */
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

// ISO 32000-1:2008, 8.5.2, Table 59: path construction operators.
const CONSTRUCTION = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);

// 8.5.3, Table 60: path-painting operators that paint; n ends the path without painting.
const PAINTING = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);

// 9.4.3, Table 109: text-showing operators.
const SHOWING = new Set(['Tj', 'TJ', "'", '"']);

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
  readonly inText: boolean;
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
  private properties: PdfDictionaryEntries | undefined | null = null;
  private xObjects: PdfDictionaryEntries | undefined | null = null;
  private readonly storage: OperandStorage = { kind: 'known', values: [], surplus: 0 };

  constructor(context: LayerFilter, resources: PdfDictionaryEntries | undefined) {
    this.context = context;
    this.resources = resources;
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

  run(operation: SpannedContentOperation<MemoryStreamBytes>): void {
    const { operator, start, end } = operation;
    const checked = checkOperands(operator, operation.operands, this.storage);
    // An operator the interpreter ignores, unknown or with operands it cannot take, has no effect and is copied.
    if (checked.kind !== 'known') {
      return;
    }
    const { values } = checked;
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
      // Text is shown as it is, whatever its visibility, and so is kept content of its group.
      this.keep();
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
    this.groups.push({ start, mark: this.edits.length, inText: this.inText, kept: pinned, survivors: [] });
  }

  // 8.4.2: Q restores all of the graphics state q saved, so a group that keeps nothing is removed whole, except the operators that set state that is not graphics state (8.11.3.1, 14.6). A group opened or closed inside a text object stays, since the text matrices are not saved (8.4.2, 9.4.2), and so does one a path object or a pending clip crosses. An unbalanced Q, which renderers ignore, is copied.
  private restore(end: number): void {
    const group = this.groups.pop();
    if (group === undefined) {
      return;
    }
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
 * Graphics state operators stay wherever they are. A hidden path object loses its construction and painting operators, or, with a pending clip, its painting operator becomes n (8.5.4). Hidden shadings, inline images and image XObjects are removed. Marked content with the tag OC is removed with its EMC, other marked content stays (14.6), and an EMC with no sequence open in the stream is removed. A q…Q group that keeps nothing is removed whole (8.4.2).
 * Text and form XObjects are copied as they are, whatever their visibility, and count as kept content of their group.
 * Content that cannot be read, such as an unterminated string, throws the ParseError of the content reader rather than being cut short (ISO 32000-1:2008, 7.8.2).
 * The operations and decoded bytes read count against `filter.budget`: past its maxOperations throws ResourceLimitError `max-operations`, past its maxContentBytes `max-content-bytes`, and graphics states or marked content nested deeper than 64 `graphics-state-depth` or `marked-content-depth`.
 */
export const filterLayers = (content: StreamBytes, resources: PdfDictionaryEntries | undefined, filter: LayerFilter): Uint8Array<ArrayBuffer> => {
  const { budget } = filter;
  budget.contentBytes += content.byteLength;
  if (budget.contentBytes > budget.maxContentBytes) {
    throw tooManyBytes(budget.maxContentBytes);
  }
  const filtering = new Filter(filter, resources);
  for (const operation of readContentByteSpans(content, filter.document.maxNesting)) {
    if (++budget.operations > budget.maxOperations) {
      throw tooManyOperations(budget.maxOperations);
    }
    if (budget.operations % STOP_POLL_OPERATIONS === 0) {
      pollStop();
    }
    filtering.run(operation);
  }
  return writeEdited(byteView(content), content.byteLength, filtering.edits);
};
