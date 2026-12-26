import type { NativeWork } from './nativeWork.ts';

import { spotNameKey } from '../model/spotName.ts';

import { NativeScanner, matchLiteralLine, parseNativeLiteralBytes } from './nativeTokenizer.ts';

/** A native line's text and the byte offset where it starts. */
export interface LineRecord {
  readonly text: string;
  readonly offset: number;
}

/** The byte offsets of a `%AI5_BeginLayer` line and of the end of the `%AI5_EndLayer--` line that closes it. */
export interface LayerSpan {
  readonly start: number;
  readonly end: number;
}

/** The first `%AI9_BeginDocumentData` line, and the first line after it that starts with `%AI9_EndDocumentData`. */
interface DocumentData {
  readonly offset: number;
  /** The offset of the line after the begin line. */
  readonly start: number;
  end: LineRecord | undefined;
  /** Whether the native data has a second begin line. */
  repeated: boolean;
}

/** The lines anywhere in the native data that name what an artboard or the bleed is made of. */
export interface ArtboardLines {
  /** The offset of the first line that names the artboard array or a position point as its key. */
  readonly firstKey: number | undefined;
  readonly namesArray: boolean;
  readonly documentData: Readonly<DocumentData> | undefined;
  readonly firstName: LineRecord | undefined;
  /** Whether an entry marks its artboard's name as a default one. */
  readonly defaultName: boolean;
  /** The first two lines that name each side of the bleed as their key: a side has one, so the second is already refused. */
  readonly bleed: ReadonlyMap<string, ReadonlyArray<LineRecord>>;
}

/** What one pass over the native data finds outside its artwork, and where the artwork lies. */
export interface NativeOutline {
  /** The header comments through `%%EndComments` by the text before their first colon. */
  readonly header: ReadonlyMap<string, LineRecord>;
  readonly layers: ReadonlyArray<LayerSpan>;
  /** The offset of a layer that no line closes. */
  readonly openLayer: number | undefined;
  /** The offset of the first `%%EndSetup`. */
  readonly setupEnd: number | undefined;
  /** The offset of the first record between `%%EndSetup` and `%%PageTrailer` that is neither in a layer nor a comment. */
  readonly outsideLayers: number | undefined;
  /** The offset of the only definition of each gradient in the setup section, by the key of its name, or 'several'. */
  readonly gradients: ReadonlyMap<string, number | 'several'>;
  /** The distinct `%AI…_Begin…` markers of the setup section. */
  readonly setupMarkers: ReadonlySet<string>;
  readonly artboards: ArtboardLines;
  /** The offset of the last record. */
  readonly last: number;
}

/** A line that names ArtboardArray, a position point or a bleed side as its key, its last word, however it is spaced; a name that merely spells one is no such line. */
export const ARRAY_KEY: RegExp = /\(ArtboardArray\)\s*,\s*$/u;
export const POINT_KEY: RegExp = /\(PositionPoint[12]\)\s*,\s*$/u;
const BLEED_KEY = /\(Bleed(Left|Right|Top|Bottom)Value\)\s*,\s*$/u;
const GRADIENT_BEGIN = [/^%AI5_BeginGradient: /u, /^$/u] as const;
const SETUP_MARKER = /^%AI\d+_Begin\S*/u;
const PERCENT = 37;

const FILE_FORMAT = '%AI5_FileFormat';

// The bytes a kept line, name or offset takes with its place in a map or an array, beside its text.
const ENTRY_BYTES = 256;

class OutlineReader implements NativeOutline {
  readonly header = new Map<string, LineRecord>();
  readonly layers: Array<LayerSpan> = [];
  openLayer: number | undefined;
  setupEnd: number | undefined;
  outsideLayers: number | undefined;
  readonly gradients = new Map<string, number | 'several'>();
  readonly setupMarkers = new Set<string>();
  readonly artboards: {
    firstKey: number | undefined;
    namesArray: boolean;
    documentData: DocumentData | undefined;
    firstName: LineRecord | undefined;
    defaultName: boolean;
    readonly bleed: Map<string, Array<LineRecord>>;
  } = { firstKey: undefined, namesArray: false, documentData: undefined, firstName: undefined, defaultName: false, bleed: new Map() };
  last = 0;

  private readonly scanner: NativeScanner;
  private readonly work: NativeWork;
  private inHeader = true;
  private inSetup = false;
  private inTrailer = false;

  constructor(native: Uint8Array, work: NativeWork) {
    this.scanner = new NativeScanner(native, work);
    this.work = work;
  }

  read(): void {
    const { scanner } = this;
    while (scanner.advance()) {
      this.last = scanner.offset;
      const comment = !scanner.binary && scanner.first === PERCENT;
      if (!comment && this.openLayer === undefined && this.setupEnd !== undefined && !this.inTrailer) {
        this.outsideLayers ??= scanner.offset;
      }
      if (scanner.binary || !(comment || this.inHeader || scanner.mayEndInComma)) {
        continue;
      }
      const line = { text: scanner.text, offset: scanner.offset };
      if (this.inHeader) {
        this.readHeader(line);
      }
      if (comment) {
        this.readComment(line);
      }
      if (scanner.mayEndInComma) {
        this.readKey(line);
      }
    }
  }

  private readHeader({ text, offset }: LineRecord): void {
    if (text === '%%EndComments') {
      this.inHeader = false;
      return;
    }
    const colon = text.indexOf(':');
    if (colon > 0) {
      this.work.hold(ENTRY_BYTES + 2 * text.length);
      this.header.set(text.slice(0, colon), { text: text.slice(colon + 1).trimStart(), offset });
    } else if (text.startsWith(`${FILE_FORMAT} `)) {
      this.work.hold(ENTRY_BYTES + 2 * text.length);
      this.header.set(FILE_FORMAT, { text: text.slice(FILE_FORMAT.length + 1), offset });
    }
  }

  private readComment(line: LineRecord): void {
    const { text, offset } = line;
    const { artboards, scanner } = this;
    if (text === '%AI5_BeginLayer') {
      this.openLayer ??= offset;
    } else if (text === '%AI5_EndLayer--') {
      if (this.openLayer !== undefined) {
        this.work.hold(ENTRY_BYTES);
        this.layers.push({ start: this.openLayer, end: scanner.position });
        this.openLayer = undefined;
      }
    } else if (text === '%%BeginSetup') {
      this.inSetup = true;
    } else if (text === '%%EndSetup') {
      this.inSetup = false;
      this.setupEnd ??= offset;
    } else if (text === '%%PageTrailer') {
      this.inTrailer ||= this.setupEnd !== undefined && this.openLayer === undefined;
    } else if (this.inSetup) {
      this.readSetup(line);
    }
    if (text === '%AI9_BeginDocumentData') {
      if (artboards.documentData === undefined) {
        artboards.documentData = { offset, start: scanner.position, end: undefined, repeated: false };
      } else {
        artboards.documentData.repeated = true;
      }
    } else if (artboards.documentData !== undefined && text.startsWith('%AI9_EndDocumentData')) {
      artboards.documentData.end ??= line;
    }
  }

  private readSetup({ text, offset }: LineRecord): void {
    const marker = SETUP_MARKER.exec(text)?.[0];
    if (marker !== undefined && !this.setupMarkers.has(marker)) {
      this.work.hold(ENTRY_BYTES + text.length);
      this.setupMarkers.add(marker);
    }
    // A definition after the first %%EndSetup is outside the setup section, whatever begins another.
    const begin = this.setupEnd === undefined ? matchLiteralLine(text, ...GRADIENT_BEGIN) : undefined;
    if (begin !== undefined) {
      this.work.hold(ENTRY_BYTES + text.length);
      const key = spotNameKey(parseNativeLiteralBytes(begin[1] ?? '', offset));
      this.gradients.set(key, this.gradients.has(key) ? 'several' : offset);
    }
  }

  // Reads a line whose last word may be a key, every one of which ends in a comma.
  private readKey(line: LineRecord): void {
    const { text, offset } = line;
    const { artboards } = this;
    const namesArray = ARRAY_KEY.test(text);
    if (namesArray || POINT_KEY.test(text)) {
      artboards.namesArray ||= namesArray;
      artboards.firstKey ??= offset;
    } else if (text.endsWith('/UnicodeString (Name) ,')) {
      artboards.firstName ??= line;
    } else if (text === '%_1 /Bool (IsArtboardDefaultName) ,') {
      artboards.defaultName = true;
    } else {
      const side = BLEED_KEY.exec(text)?.[1];
      if (side !== undefined) {
        const lines = artboards.bleed.get(side) ?? [];
        if (lines.length < 2) {
          artboards.bleed.set(side, [...lines, line]);
        }
      }
    }
  }
}

/**
 * Reads every record once and keeps only what `NativeOutline` lists, so that the memory it takes does not follow the number of lines.
 * A line is decoded only when its first byte or its last ones show that it can matter here, which leaves the artwork to be decoded where it is read.
 */
export const outlineNative = (native: Uint8Array, work: NativeWork): NativeOutline => {
  const reader = new OutlineReader(native, work);
  reader.read();
  return reader;
};
