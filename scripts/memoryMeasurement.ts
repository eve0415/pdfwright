import type { PrintImage } from './printFixture.ts';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';

import { writePrintFixture } from './printFixture.ts';

/** How far a recorded peak can stand below what was live when the sampler was polled. */
const RESOLUTION_BYTES = 1_000_000;

// What the process holds now, garbage not yet collected included: the V8 heap and external memory, in which Node counts arrayBuffers.
const usedBytes = (): number => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.external;
};

/** The most resident memory the process has had. It counts garbage and code, so it bounds only large buffers, but it sees one a call releases before anything can sample it. */
export const peakResidentBytes = (): number => process.resourceUsage().maxRSS * 1024;

/**
 * Records the most memory a measured process keeps live, in the stage it is in.
 * A timer cannot run inside a synchronous library call, so `poll` is also given as the document's `shouldStop`, which the call asks as its work goes on. A buffer a call allocates and releases between two asks is not seen.
 */
export class MemorySampler {
  /** The most bytes held after a collection. */
  peakBytes = 0;
  /** The most bytes seen before a collection, garbage included. */
  allocationPeakBytes = 0;
  /** The most bytes held after a collection in each stage. */
  readonly stages: Record<string, number> = {};
  private readonly polls: Record<string, number> = {};
  private stage = 'start';
  private readonly collect: () => void;

  constructor() {
    const { gc } = globalThis;
    if (gc === undefined) {
      throw new Error('run the measurement with --expose-gc');
    }
    this.collect = (): void => {
      gc();
      gc();
    };
  }

  /** The times `poll` ran in `stage`, which shows whether its calls were sampled from inside. */
  pollsIn(stage: string): number {
    return this.polls[stage] ?? 0;
  }

  /** Records what stays live now under `stage`, and every later sample with it. */
  enter(stage: string): void {
    this.stage = stage;
    this.sample();
  }

  /** Collects and records what stays live. */
  sample(): void {
    this.allocationPeakBytes = Math.max(this.allocationPeakBytes, usedBytes());
    this.collect();
    const bytes = usedBytes();
    this.stages[this.stage] = Math.max(this.stages[this.stage] ?? 0, bytes);
    this.peakBytes = Math.max(this.peakBytes, bytes);
  }

  /** Samples when the stage's peak could rise: what is live is never more than what is held, so a collection, which is costly, is skipped otherwise. Returns false, so that a `shouldStop` lets the call go on. */
  readonly poll = (): boolean => {
    this.polls[this.stage] = this.pollsIn(this.stage) + 1;
    const bytes = usedBytes();
    this.allocationPeakBytes = Math.max(this.allocationPeakBytes, bytes);
    if (bytes > (this.stages[this.stage] ?? 0) + RESOLUTION_BYTES) {
      this.sample();
    }
    return false;
  };
}

export interface NodeRun {
  /** The exit code, or null when a signal ended the process. */
  readonly status: unknown;
  readonly output: string;
  readonly errors: string;
}

/** Runs Node with `args` in the current directory and collects what it writes. */
export const runNode = async (args: ReadonlyArray<string>): Promise<NodeRun> => {
  const child = spawn(process.execPath, [...args]);
  const [output, errors, closed] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
  return { status: closed[0], output, errors };
};

const hasFields = <Numeric extends string, Text extends string>(
  value: unknown,
  numbers: ReadonlyArray<Numeric>,
  strings: ReadonlyArray<Text>,
): value is Record<Numeric, number> & Record<Text, string> =>
  typeof value === 'object' &&
  value !== null &&
  numbers.every(name => typeof Object.getOwnPropertyDescriptor(value, name)?.value === 'number') &&
  strings.every(name => typeof Object.getOwnPropertyDescriptor(value, name)?.value === 'string');

/** Parses the JSON line a measurement writes, and throws unless it holds each of `numbers` as a number and each of `strings` as a string. */
export const measurementFields = <Numeric extends string, Text extends string>(
  output: string,
  numbers: ReadonlyArray<Numeric>,
  strings: ReadonlyArray<Text>,
): Record<Numeric, number> & Record<Text, string> => {
  const value: unknown = JSON.parse(output);
  if (!hasFields(value, numbers, strings)) {
    throw new TypeError(`measurement is incomplete or invalid: ${output}`);
  }
  return value;
};

/**
 * Runs the measurement script at `script`: writes a print file of `pageCount` pages into a temporary directory, then measures it in a fresh process, which is given `--measure` and the file's path, and writes what that process reports with the total length of the image streams as `imageBytes`.
 */
export const measurePrintFile = async (script: string, pageCount: number, image: PrintImage): Promise<void> => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pdfwright-memory-'));
  try {
    const filePath = path.join(directory, 'print.pdf');
    const imageBytes = await writePrintFixture(filePath, pageCount, image);
    const { status, output, errors } = await runNode(['--expose-gc', script, '--measure', filePath]);
    if (status !== 0) {
      throw new Error(errors);
    }
    const measured: unknown = JSON.parse(output);
    if (typeof measured !== 'object' || measured === null) {
      throw new TypeError('memory result is not an object');
    }
    process.stdout.write(`${JSON.stringify({ ...measured, imageBytes })}\n`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
