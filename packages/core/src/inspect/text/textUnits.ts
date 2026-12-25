import type { MarkedContent } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { TextString } from '../../metadata/documentInfo.ts';

import { documentVersion } from '../../document/documentVersion.ts';
import { unreadable } from '../../error/unreadable.ts';
import { decodeTextString, utf8Marked } from '../../metadata/documentInfo.ts';
import { latin1 } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';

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

/**
 * Collects the ActualText spans glyphs are shown in. 14.9.4: replacement text may be given for "A marked-content sequence …, through an ActualText entry in a property list attached to the marked-content sequence with a Span tag", and "The ActualText value shall be used as a replacement, not a description, for the content".
 * A glyph inside nested spans belongs to each of them; the outermost is the one whose text replaces it.
 */
export class ActualTextSpans {
  readonly spans: Array<{ text: string; language: string | undefined; glyphs: Array<number> }> = [];
  private readonly document: DocumentInternals;
  private version: number | undefined;
  // The span index of each marked-content sequence by its id, or null for a sequence that is not an ActualText span.
  private readonly sequences = new Map<number, number | null>();

  constructor(document: DocumentInternals) {
    this.document = document;
  }

  // Only a string marked as UTF-8 reads differently by version, so the version, whose lookup the limits can refuse, is looked up for such a string alone, once; any version reads other strings alike.
  private versionFor(bytes: Uint8Array): number {
    if (!utf8Marked(bytes)) {
      return 17;
    }
    this.version ??= documentVersion(this.document);
    return this.version;
  }

  private text(value: MarkedContent['properties'], key: Uint8Array): TextString | undefined {
    try {
      const resolved = this.document.objects.deref(value?.get(key));
      return resolved?.kind === 'string' ? decodeTextString(resolved.bytes, this.versionFor(resolved.bytes)) : undefined;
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
      index = this.spans.length;
      this.spans.push({ text: actual.text, language: actual.languages[0] ?? this.text(sequence.properties, LANG)?.text, glyphs: [] });
    }
    this.sequences.set(sequence.id, index);
    return index;
  }

  /** Records a glyph shown inside the open sequences, outermost first, and returns the outermost ActualText span it lies in. */
  add(glyph: number, markedContent: ReadonlyArray<MarkedContent>): number | undefined {
    let outermost: number | undefined;
    for (const sequence of markedContent) {
      const index = this.spanOf(sequence);
      if (index === null) {
        continue;
      }
      this.spans[index]?.glyphs.push(glyph);
      outermost ??= index;
    }
    return outermost;
  }
}
