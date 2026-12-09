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

export const MAX_INSPECT_WARNINGS = 1024;
const MAX_DETAIL = 512;

// Copy a truncated detail into one string so it cannot keep the rest of the text alive.
const keptDetail = (detail: string, tails?: Map<string, string>): string => {
  if (detail.length <= MAX_DETAIL) {
    return detail;
  }
  let length = MAX_DETAIL - 1;
  const last = detail.charCodeAt(length - 1);
  if (last >= 0xd8_00 && last <= 0xdb_ff) {
    length--;
  }
  const units = Array.from({ length }, (_, index) => detail.charCodeAt(index));
  units.push(0x20_26);
  if (tails === undefined) {
    return String.fromCharCode(...units);
  }
  // The start often names an operator and its offset, while the rest repeats the same error.
  const prefix = String.fromCharCode(...units.slice(0, 128));
  const tail = String.fromCharCode(...units.slice(128));
  const known = tails.get(tail);
  if (known !== undefined) {
    return prefix + known;
  }
  tails.set(tail, tail);
  return prefix + tail;
};

/** Keeps the interpreter's first 1,024 reports when no warning handler is installed. */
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
    if (this.#kept.length < MAX_INSPECT_WARNINGS) {
      this.#kept.push({ code, detail: keptDetail(detail) });
    } else {
      this.#dropped++;
    }
  }
}

interface Report {
  readonly warning: InspectWarning;
  phase: number;
  sequence: number;
}

/** Holds one key per distinct warning kept and shares the kept warning with any repeats that fit. */
export class PageWarnings {
  readonly #limit: number;
  readonly #mode: 'distinct' | 'with-repeats';
  readonly #keys = new Map<InspectWarningCode, Map<string, Report>>();
  readonly #tails = new Map<string, string>();
  readonly #distinct: Array<Report> = [];
  readonly #repeats: Array<Report> = [];
  #sequence = 0;
  #omitted = 0;

  constructor(mode: 'distinct' | 'with-repeats', limit: number = MAX_INSPECT_WARNINGS) {
    this.#mode = mode;
    this.#limit = limit;
  }

  get size(): number {
    return this.#distinct.length + this.#repeats.length;
  }

  // Phases preserve the result order when inspection and interpretation report warnings in the same pass.
  add(code: InspectWarningCode, detail: string, phase = 0): void {
    const sequence = this.#sequence++;
    const keys = this.#keys.get(code);
    const known = keys?.get(detail);
    if (known !== undefined && this.#mode === 'distinct') {
      if (phase < known.phase) {
        known.phase = phase;
        known.sequence = sequence;
      }
      return;
    }
    if (known !== undefined && this.size < this.#limit) {
      this.#repeats.push({ warning: known.warning, phase, sequence });
      return;
    }
    if (known !== undefined || this.#distinct.length === this.#limit) {
      this.#omitted++;
      return;
    }
    if (this.size === this.#limit) {
      this.#repeats.pop();
      this.#omitted++;
    }
    const report: Report = { warning: { code, detail: keptDetail(detail, this.#tails) }, phase, sequence };
    if (keys === undefined) {
      this.#keys.set(code, new Map([[detail, report]]));
    } else {
      keys.set(detail, report);
    }
    this.#distinct.push(report);
  }

  /** At most 1 MiB of detail text before the summary when the full budget goes to one page. */
  result(): ReadonlyArray<InspectWarning> {
    const warnings = [...this.#distinct, ...this.#repeats]
      .sort((left, right) => left.phase - right.phase || left.sequence - right.sequence)
      .map(report => report.warning);
    if (this.#omitted > 0) {
      warnings.push({
        code: 'warnings-truncated',
        detail: `${String(this.#omitted)} further warnings were not kept past the first ${String(MAX_INSPECT_WARNINGS)}`,
      });
    }
    return warnings;
  }
}
