/**
 * Takes the bytes a holder is about to keep, before it keeps them, and gives them back when it drops them, so that a ledger can bound what one call holds at once (CWE-770).
 * Each holder takes a deterministic figure of its own, at least what it holds in the engine, computed from what identical input and options give, so that identical input is counted identically; the holder documents its figure beside the constants it is computed from.
 * A holder that is given no count does no counting work. Internal: not exported from the package.
 */
export interface HeldCount {
  reserve(bytes: number): void;
  release(bytes: number): void;
}
