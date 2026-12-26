import type { MarkedContent } from '../../content/contentEvents.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { HeldCount } from '../../error/heldCount.ts';
import type { PdfObject } from '../../object/pdfObject.ts';

import { documentVersion } from '../../document/documentVersion.ts';
import { TakenCount } from '../../error/heldCount.ts';
import { unreadable } from '../../error/unreadable.ts';
import { decodeTextString, utf8Marked } from '../../metadata/documentInfo.ts';
import { latin1 } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';

const ACTUAL_TEXT = pdfName('ActualText').bytes;
const LANG = pdfName('Lang').bytes;

/** A marked-content sequence whose ActualText replaces the text of the glyphs shown inside it (ISO 32000-1:2008, 14.9.4). */
export interface ActualTextSpan {
  /** The replacement text, decoded as a text string of the document's PDF version, with language escapes removed (ISO 32000-1:2008, 7.9.2.2). */
  readonly text: string;
  /** The language of the first language escape in the text, as `ja` or `ja-JP`, else the property list's Lang entry; undefined when neither gives one. */
  readonly language: string | undefined;
  /** The indexes of the glyphs shown inside the span, in content order. A span inside which no glyph is shown is not listed. */
  readonly glyphs: ReadonlyArray<number>;
}

/** What each span is counted at beside its text: 256, above the 242 bytes that each of 20,000 to 100,000 spans of one glyph held on Node 26, most of them the room an array of glyph indexes starts with. */
const SPAN_HELD_BYTES = 256;

/** What each glyph index a span lists is counted at: 20, for the 8 bytes of the index, the half as many again an array grows by and the array it is copied from as it grows. */
const SPAN_GLYPH_HELD_BYTES = 20;

/** What decoding a text string holds at once for each byte of it: two copies of the text, in chunks and joined, of at most one UTF-16 code unit a byte, and the language escapes, whose 6 bytes and more make a string each. */
const DECODING_HELD_BYTES = 6;

// The text of a decoded text string and the language of its first language escape.
interface DecodedText {
  readonly text: string;
  readonly language: string | undefined;
}

/**
 * Collects the ActualText spans glyphs are shown in. 14.9.4: replacement text may be given for "A marked-content sequence …, through an ActualText entry in a property list attached to the marked-content sequence with a Span tag", and "The ActualText value shall be used as a replacement, not a description, for the content".
 * A glyph inside nested spans belongs to each of them; the outermost is the one whose text replaces it.
 * Any number of sequences can name one property list, so each of its strings is decoded, charged and counted once while the document keeps it parsed, and the spans share the text (CWE-770). `held`, where given, takes what the spans keep before they keep it.
 */
export class ActualTextSpans {
  readonly spans: Array<{ text: string; language: string | undefined; glyphs: Array<number> }> = [];
  private readonly document: DocumentInternals;
  private readonly taken: TakenCount | undefined;
  private version: number | undefined;
  // The span index of each marked-content sequence by its id, or null for a sequence that is not an ActualText span.
  private readonly sequences = new Map<number, number | null>();
  // The text of each string decoded, by the string as parsed.
  private readonly decoded = new WeakMap<PdfObject, DecodedText>();
  // The open sequences of the last glyph, which the interpreter gives as one array until a sequence opens or ends, and the indexes of the spans among them, outermost first.
  private latest: { readonly open: ReadonlyArray<MarkedContent>; readonly spans: ReadonlyArray<number> } | undefined;

  constructor(document: DocumentInternals, held?: HeldCount) {
    this.document = document;
    this.taken = held === undefined ? undefined : new TakenCount(held);
  }

  /** Gives back what the spans took through the count, when the call ends. */
  releaseHeld(): void {
    this.taken?.release(this.taken.bytes);
  }

  // Only a string marked as UTF-8 reads differently by version, so the version, whose lookup the limits can refuse, is looked up for such a string alone, once; any version reads other strings alike.
  private versionFor(bytes: Uint8Array): number {
    if (!utf8Marked(bytes)) {
      return 17;
    }
    this.version ??= documentVersion(this.document);
    return this.version;
  }

  private decode(bytes: Uint8Array): DecodedText {
    currentMeter().charge(bytes.length);
    const version = this.versionFor(bytes);
    const most = DECODING_HELD_BYTES * bytes.length;
    this.taken?.reserve(most);
    const { text, languages } = decodeTextString(bytes, version);
    this.taken?.release(most - 2 * text.length);
    return { text, language: languages[0] };
  }

  private text(value: MarkedContent['properties'], key: Uint8Array): DecodedText | undefined {
    try {
      const resolved = this.document.objects.deref(value?.get(key));
      if (resolved?.kind !== 'string') {
        return undefined;
      }
      let text = this.decoded.get(resolved);
      if (text === undefined) {
        text = this.decode(resolved.bytes);
        this.decoded.set(resolved, text);
      }
      return text;
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
  }

  private spanOf(sequence: MarkedContent): number | null {
    const known = this.sequences.get(sequence.id);
    if (known !== undefined) {
      return known;
    }
    const actual = latin1(sequence.tag) === 'Span' ? this.text(sequence.properties, ACTUAL_TEXT) : undefined;
    let index: number | null = null;
    if (actual !== undefined) {
      const language = actual.language ?? this.text(sequence.properties, LANG)?.text;
      this.taken?.reserve(SPAN_HELD_BYTES);
      index = this.spans.length;
      this.spans.push({ text: actual.text, language, glyphs: [] });
    }
    this.sequences.set(sequence.id, index);
    return index;
  }

  /** Records a glyph shown inside the open sequences, outermost first, and returns the outermost ActualText span it lies in. */
  add(glyph: number, markedContent: ReadonlyArray<MarkedContent>): number | undefined {
    if (this.latest?.open !== markedContent) {
      this.latest = { open: markedContent, spans: markedContent.flatMap(sequence => this.spanOf(sequence) ?? []) };
    }
    const { spans } = this.latest;
    this.taken?.reserve(SPAN_GLYPH_HELD_BYTES * spans.length);
    for (const index of spans) {
      this.spans[index]?.glyphs.push(glyph);
    }
    return spans[0];
  }
}
