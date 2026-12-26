import type { SpannedContentOperation } from '../content/contentOperations.ts';
import type { SpaceComponents } from '../content/inlineImageData.ts';
import type { ResourceLimitReason } from '../error/resourceLimitError.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { DocumentInternals } from './documentInternals.ts';

import { PATH_CONSTRUCTION, readTransientContent, STOP_POLL_OPERATIONS } from '../content/contentOperations.ts';
import { decodeContentItems } from '../content/pageContent.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { ValidationError } from '../error/validationError.ts';
import { pollStop } from '../operation/operation.ts';

// ISO 32000-1:2008, 8.5.3.1, Table 60 lists the path-painting operators, each of which ends the path; W and W* do not end it (8.5.4).
const ENDS_PATH: ReadonlySet<string> = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);

/** What the operators of content leave open for whatever follows them in the same page: saved graphics states (ISO 32000-1:2008, 8.4.2), marked-content sequences (14.6), a text object (9.4.1), a path (8.5.2) and an inline image (8.9.7). */
export class ContentScope {
  /** The q operators no Q has matched. */
  openSaves = 0;
  /** The Q operators with no q before them, each of which restores a state saved before the content. */
  unmatchedRestores = 0;
  /** The BMC and BDC operators no EMC has matched, those in the open text object included. */
  openMarks = 0;
  /** Those of `openMarks` begun in the open text object, which end before it does (14.6.1). */
  marksInText = 0;
  textOpen = false;
  pathOpen = false;
  /** What an inline image still waits for, which every reader takes from the content that follows: the EI that ends its data, or, for a BI with no ID, which not every reader leaves at the next operator, its ID. */
  imageWaits: 'EI' | 'ID' | undefined = undefined;

  /** Follows one operation, and gives whether it stands where it may: false for a Q, ET or EMC that ends nothing the content opened, and for a BT in a text object (9.4.1). */
  follow({ operator, inlineImage, unendedImage }: Pick<SpannedContentOperation<MemoryStreamBytes>, 'operator' | 'inlineImage' | 'unendedImage'>): boolean {
    if (this.imageWaits !== undefined) {
      // Data that runs past the end of its stream goes on in the next one up to an EI, so what is read as operators before it is data.
      if (this.imageWaits === 'EI' && operator === 'EI') {
        this.imageWaits = undefined;
      }
      return true;
    }
    if (PATH_CONSTRUCTION.has(operator)) {
      this.pathOpen = true;
      return true;
    }
    if (ENDS_PATH.has(operator)) {
      this.pathOpen = false;
      return true;
    }
    switch (operator) {
      case 'BI':
        this.imageWaits = inlineImage === undefined ? 'ID' : unendedImage === true ? 'EI' : undefined;
        return true;
      case 'q':
        this.openSaves++;
        return true;
      case 'Q':
        if (this.openSaves === 0) {
          this.unmatchedRestores++;
          return false;
        }
        this.openSaves--;
        return true;
      case 'BMC':
      case 'BDC':
        this.openMarks++;
        this.marksInText += this.textOpen ? 1 : 0;
        return true;
      case 'EMC':
        if (this.openMarks === 0) {
          return false;
        }
        this.openMarks--;
        this.marksInText = Math.max(this.marksInText - 1, 0);
        return true;
      case 'BT': {
        const nested = this.textOpen;
        this.textOpen = true;
        return !nested;
      }
      case 'ET': {
        const open = this.textOpen;
        this.textOpen = false;
        this.marksInText = 0;
        return open;
      }
      default:
        return true;
    }
  }

  /** What is still open, by name, or undefined when the content closed everything it opened. */
  get leftOpen(): string | undefined {
    if (this.imageWaits !== undefined) {
      return `an inline image with no ${this.imageWaits}`;
    }
    if (this.pathOpen) {
      return 'a path neither painted nor clipped';
    }
    if (this.textOpen) {
      return 'a text object';
    }
    if (this.openMarks > 0) {
      return 'a marked-content sequence';
    }
    return this.openSaves > 0 ? 'a graphics state save' : undefined;
  }
}

// ISO 32000-1:2008, Annex C, Table C.1 limits graphics state nesting to 28 levels, which the content builder keeps to as well.
const MAX_SAVES = 28;

/** The operators that stand before and after a page's content so that what follows starts in the graphics state the page starts with. */
export interface Isolation {
  readonly before: string;
  readonly after: string;
}

// The limits the operator reader sets on one operation, past which content cannot be read whatever budget the call has left.
const READER_LIMITS: ReadonlySet<ResourceLimitReason> = new Set(['max-nesting', 'content-operands', 'object-values', 'max-token-bytes']);

const unreadableOperation = (error: unknown): error is Error => unreadable(error) || (error instanceof ResourceLimitError && READER_LIMITS.has(error.reason));

const unchecked = (detail: string): ValidationError =>
  new ValidationError(
    `the page's content cannot be isolated from content appended after it: ${detail}; append with isolate: false to follow it as it is`,
    'page-content-unchecked',
  );

/**
 * The isolation of the content that items of a page's Contents array name (ISO 32000-1:2008, 8.4.2): one q and Q, a q more for each Q the content has no q for, which that Q takes in place of the first, and the operators that end the path, text object, marked-content sequences and saves the content leaves open.
 * `components` gives the number of components of the space an inline image names in the page's resources, which measures its data (8.9.7).
 * Throws ValidationError with reason `page-content-unchecked` when an item cannot be read, when an operation cannot be, one past `maxNesting` or another limit on its operands included, when the content leaves an inline image open, which no operator is sure to end, or when it needs more saves before it than Table C.1 allows.
 */
export const isolationOf = (document: DocumentInternals, items: ReadonlyArray<PdfDirectObject>, components: SpaceComponents): Isolation => {
  const { streams, problems } = decodeContentItems(document, items);
  const [problem] = problems;
  if (problem !== undefined) {
    throw unchecked(problem.detail);
  }
  const scope = new ContentScope();
  let operations = 0;
  try {
    // The bytes read are charged as they are decoded, and reading them once is work in proportion.
    for (const operation of readTransientContent(streams, document.maxNesting, undefined, undefined, undefined, components)) {
      scope.follow(operation);
      // Reading charges nothing as it runs, so it asks a caller's shouldStop as often as the content interpreter does.
      if (++operations % STOP_POLL_OPERATIONS === 0) {
        pollStop();
      }
    }
  } catch (error: unknown) {
    if (!unreadableOperation(error)) {
      throw error;
    }
    throw unchecked(error.message);
  }
  if (scope.imageWaits !== undefined) {
    throw unchecked(`it leaves ${String(scope.leftOpen)} open`);
  }
  const saves = 1 + scope.unmatchedRestores;
  if (saves > MAX_SAVES) {
    throw unchecked(`it restores the graphics state ${String(scope.unmatchedRestores)} times more than it saves it`);
  }
  const { pathOpen, textOpen, marksInText, openMarks, openSaves } = scope;
  const ends = [
    pathOpen ? 'n\n' : '',
    'EMC\n'.repeat(marksInText),
    textOpen ? 'ET\n' : '',
    'EMC\n'.repeat(openMarks - marksInText),
    'Q\n'.repeat(1 + openSaves),
  ];
  // The content's last stream may end without white space.
  return { before: 'q\n'.repeat(saves), after: `\n${ends.join('')}` };
};
