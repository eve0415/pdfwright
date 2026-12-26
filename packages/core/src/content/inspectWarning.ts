import type { ParseReason } from '../error/parseError.ts';
import type { UnsupportedFeatureReason } from '../error/unsupportedFeatureError.ts';
import type { FontWarningCode } from '../font/fontModel.ts';

import { copiedText, cutDetail, truncatedDetail } from '../warning/warningText.ts';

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
  /**
   * The `reason` of the ParseError or UnsupportedFeatureError the warning was built from, present only when the warning comes from such an error and that error carries a reason; `detail` reads the same either way.
   * `stream-filter` is the one name both unions share: from ParseError it means a stream's filter chain or decode parameters are malformed (ISO 32000-1:2008, 7.3.8.2, Table 5), and from UnsupportedFeatureError that the stream names a filter pdfwright does not decode (7.4.1, Table 6) or a Predictor that ISO 32000-1:2008, 7.4.4.4, Table 10 does not define.
   */
  readonly reason?: ParseReason | UnsupportedFeatureReason;
}

/** The reason an InspectWarning can carry. */
export type InspectWarningReason = NonNullable<InspectWarning['reason']>;

/** What an interpreter warning is about, given beside it so that a handler can count the warnings about one thing once without reading their details: a font by its key, `textOnly` for a part of it that only text extraction reads, a resource by its category and name, an operator skipped, or text shown with no font set. */
export type WarningSubject =
  | { readonly kind: 'font'; readonly key: string; readonly textOnly?: true | undefined }
  | { readonly kind: 'resource'; readonly category: string; readonly name: string }
  | { readonly kind: 'operator'; readonly operator: string }
  | { readonly kind: 'no-font' };

/** A warning that carries `reason` when one is given and has no `reason` key otherwise. */
export const inspectWarning = (code: InspectWarningCode, detail: string, reason?: InspectWarningReason): InspectWarning =>
  reason === undefined ? { code, detail } : { code, detail, reason };

export const MAX_INSPECT_WARNINGS = 1024;
// A detail as cutDetail keeps it, its tail shared with an equal one in `tails` when given.
const keptDetail = (detail: string, tails?: Map<string, string>): string => {
  const cut = cutDetail(detail);
  if (cut === detail || tails === undefined) {
    return cut;
  }
  // The start often names an operator and its offset, while the rest repeats the same error.
  const prefix = copiedText(cut, 0, 128);
  const tail = copiedText(cut, 128, cut.length);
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

  add(code: InspectWarningCode, detail: string, reason?: InspectWarningReason): void {
    if (this.#kept.length < MAX_INSPECT_WARNINGS) {
      this.#kept.push(inspectWarning(code, keptDetail(detail), reason));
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

  // Phases preserve the result order when inspection and interpretation report warnings in the same pass. A repeat keeps the first report's reason.
  add(code: InspectWarningCode, detail: string, phase = 0, reason?: InspectWarningReason): void {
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
    const report: Report = { warning: inspectWarning(code, keptDetail(detail, this.#tails), reason), phase, sequence };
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
        detail: truncatedDetail(this.#omitted, MAX_INSPECT_WARNINGS),
      });
    }
    return warnings;
  }
}
