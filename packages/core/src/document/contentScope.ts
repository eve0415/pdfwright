// ISO 32000-1:2008, 8.5.2, Table 59 lists the path construction operators, and 8.5.3.1, Table 60 the path-painting ones, each of which ends the path; W and W* do not end it (8.5.4).
const CONSTRUCTS_PATH: ReadonlySet<string> = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
const ENDS_PATH: ReadonlySet<string> = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);

/** What the operators of content leave open for whatever follows them in the same page: saved graphics states (ISO 32000-1:2008, 8.4.2), marked-content sequences (14.6), a text object (9.4.1) and a path (8.5.2). */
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

  /** Follows one operator, and gives whether it stands where it may: false for a Q, ET or EMC that ends nothing the content opened, and for a BT in a text object (9.4.1). */
  follow(operator: string): boolean {
    if (CONSTRUCTS_PATH.has(operator)) {
      this.pathOpen = true;
      return true;
    }
    if (ENDS_PATH.has(operator)) {
      this.pathOpen = false;
      return true;
    }
    switch (operator) {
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
