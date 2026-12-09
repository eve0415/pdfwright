import type { FontWarningCode } from '../font/fontModel.ts';

/**
 * Nonfatal diagnostics from loading fonts, interpreting content or inspecting a page's resources.
 * A warning never stops an inspection: the result says what could be read and whether it is complete.
 */
export type InspectWarningCode =
  | FontWarningCode
  | 'content-unreadable'
  | 'content-cycle'
  | 'unknown-operator'
  | 'bad-operands'
  | 'resource-missing'
  | 'devicen-all'
  | 'colorspace-unreadable'
  | 'marked-content-unbalanced'
  | 'optional-content'
  /** Further page warnings were omitted, with their count in the detail. */
  | 'warnings-truncated'
  /** Inline image data that exceeds the document's maxDecodedBytes while the paint walk checks where it ends. */
  | 'inline-image-decode-limit'
  /** Content the specification does not define that renderers draw differently, which a caller deciding what a page shows cannot rely on. */
  | 'renderers-differ';

/** A nonfatal diagnostic from inspecting a page's content, fonts or resources. */
export interface InspectWarning {
  readonly code: InspectWarningCode;
  readonly detail: string;
}

const MAX_WARNINGS = 1024;
const MAX_DETAIL = 512;

// Copy the retained code units into one string so a detail cannot keep the text it quotes alive.
const keptDetail = (detail: string): string => {
  const cut = detail.length > MAX_DETAIL;
  let length = cut ? MAX_DETAIL - 1 : detail.length;
  if (cut) {
    const last = detail.charCodeAt(length - 1);
    if (last >= 0xd8_00 && last <= 0xdb_ff) {
      length--;
    }
  }
  const units = Array.from({ length }, (_, index) => detail.charCodeAt(index));
  if (cut) {
    units.push(0x20_26);
  }
  return String.fromCharCode(...units);
};

/** Keeps up to 1,024 warnings and one summary, for at most 1,049,600 bytes of detail text plus object and array overhead. */
export class InspectWarnings {
  readonly #kept: Array<InspectWarning> = [];
  #dropped = 0;

  get kept(): ReadonlyArray<InspectWarning> {
    return this.#kept;
  }

  get dropped(): number {
    return this.#dropped;
  }

  add(code: InspectWarningCode, detail: string): void {
    if (this.#kept.length < MAX_WARNINGS) {
      this.#kept.push({ code, detail: keptDetail(detail) });
    } else {
      this.#dropped++;
    }
  }

  /** Adds another list's kept warnings and its omitted count in report order. */
  append(kept: ReadonlyArray<InspectWarning>, dropped: number): void {
    const added = Math.min(kept.length, MAX_WARNINGS - this.#kept.length);
    this.#kept.push(...kept.slice(0, added));
    this.#dropped += dropped + kept.length - added;
  }

  result(): ReadonlyArray<InspectWarning> {
    if (this.#dropped === 0) {
      return this.#kept;
    }
    return [
      ...this.#kept,
      { code: 'warnings-truncated', detail: `${String(this.#dropped)} further warnings were not kept past the first ${String(MAX_WARNINGS)}` },
    ];
  }
}
