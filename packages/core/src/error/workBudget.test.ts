import type { InvalidArgumentReason } from './invalidArgumentError.ts';
import type { ResourceLimitReason } from './resourceLimitError.ts';

import { describe, expect, it } from 'vitest';

import { OperationScopeError } from '../operation/operation.ts';

import { AllocationLengthError } from './allocation.ts';
import { markPaintRefusal } from './heldCount.ts';
import { InvalidArgumentError } from './invalidArgumentError.ts';
import { ParseError } from './parseError.ts';
import { ResourceLimitError } from './resourceLimitError.ts';
import { CreditedBudget, NestedBudget, WorkBudget, isExhausted, mustPropagate, processedBytesBudget } from './workBudget.ts';

const atLimit = (): WorkBudget => {
  const budget = new WorkBudget(5, 'max-operations', 'operation budget exhausted');
  budget.charge(2);
  budget.charge(3);
  return budget;
};

describe('WorkBudget', () => {
  it('recognizes only processed-byte, image-byte and structure-byte exhaustion, stops, refused reads and failed allocations', () => {
    expect(
      [
        new ResourceLimitError('max-processed-bytes', 'bytes'),
        new ResourceLimitError('max-image-bytes', 'images'),
        new ResourceLimitError('max-structure-bytes', 'structure'),
        new ResourceLimitError('read-refused', 'refused'),
        new ResourceLimitError('stopped', 'stopped'),
        new ResourceLimitError('allocation-failed', 'allocation'),
        new ResourceLimitError('max-operations', 'operations'),
        new Error('bytes'),
        { reason: 'max-processed-bytes' },
        null,
      ].map(isExhausted),
    ).toStrictEqual([true, true, true, true, true, true, false, false, false, false]);
  });

  it('keeps remaining work at zero after charges exceed the limit', () => {
    const budget = new WorkBudget(5, 'max-operations', 'operation budget exhausted');
    budget.charge(2);
    expect([budget.used, budget.remaining]).toStrictEqual([2, 3]);
    budget.charge(3);
    expect([budget.used, budget.remaining]).toStrictEqual([5, 0]);
    const charge = () => {
      budget.charge(1);
    };
    expect(charge).toThrow(ResourceLimitError);
    expect([budget.used, budget.remaining]).toStrictEqual([6, 0]);
    expect(charge).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect([budget.used, budget.remaining]).toStrictEqual([7, 0]);
  });

  it('charges each refusal beyond both the limit and earlier refusals', () => {
    const budget = new WorkBudget(5, 'max-operations', 'operation budget exhausted');
    budget.charge(2);
    const refuse = () => budget.refuse();
    expect(refuse).toThrow(ResourceLimitError);
    expect([budget.used, budget.remaining]).toStrictEqual([6, 0]);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect([budget.used, budget.remaining]).toStrictEqual([7, 0]);
  });

  it('allows charges through the limit and throws with the supplied reason one step past it', () => {
    expect(atLimit().used).toBe(5);
    const pastLimit = (): void => {
      atLimit().charge(1);
    };
    expect(pastLimit).toThrow(ResourceLimitError);
    expect(pastLimit).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });
});

// The ResourceLimitError `run` throws, caught once, since each refusal charges the budgets again; anything else it throws is thrown on.
const thrown = (run: () => void): ResourceLimitError | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error;
    }
    throw error;
  }
  return undefined;
};

// A budget of 10 for a nested budget to lie inside.
const outerBudget = (): WorkBudget => new WorkBudget(10, 'max-operations', 'outer budget exhausted');

describe('NestedBudget', () => {
  it('throws its own reason when its room ties the outer room, counting one step past both against both', () => {
    const outer = outerBudget();
    outer.charge(6);
    const inner = new NestedBudget(4, 'max-decode-steps', 'inner budget exhausted', [outer]);
    expect(inner.remaining).toBe(4);
    let refused: unknown;
    try {
      inner.charge(5);
    } catch (error: unknown) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused).toMatchObject({ reason: 'max-decode-steps' });
    expect([inner.used, outer.used]).toStrictEqual([5, 11]);
  });

  it('throws the outer reason when the outer has less room, counting the charge itself while it fits', () => {
    const outer = outerBudget();
    outer.charge(7);
    const inner = new NestedBudget(4, 'max-decode-steps', 'inner budget exhausted', [outer]);
    inner.charge(3);
    expect([inner.used, outer.used, inner.remaining]).toStrictEqual([3, 10, 0]);
    const refused = thrown(() => {
      inner.charge(1);
    });
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused).toMatchObject({ reason: 'max-operations' });
    expect([inner.used, outer.used]).toStrictEqual([4, 11]);
  });

  it('refuses with the reason of the budget with the least room, charging one step past that room to every budget', () => {
    const outer = outerBudget();
    outer.charge(8);
    const inner = new NestedBudget(4, 'max-decode-steps', 'inner budget exhausted', [outer]);
    const refused = thrown(() => {
      inner.refuse();
    });
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused).toMatchObject({ reason: 'max-operations' });
    expect([inner.used, outer.used]).toStrictEqual([3, 11]);
    const roomy = outerBudget();
    const tight = new NestedBudget(1, 'max-decode-steps', 'inner budget exhausted', [roomy]);
    const tightRefused = thrown(() => {
      tight.refuse();
    });
    expect(tightRefused).toBeInstanceOf(ResourceLimitError);
    expect(tightRefused).toMatchObject({ reason: 'max-decode-steps' });
    expect([tight.used, roomy.used]).toStrictEqual([2, 2]);
  });

  it('charges a budget it lies inside once, however many of its enclosing budgets lie inside it too', () => {
    const outer = outerBudget();
    const middle = new NestedBudget(10, 'max-decode-steps', 'middle budget exhausted', [outer]);
    const inner = new NestedBudget(10, 'max-decode-steps', 'inner budget exhausted', [middle, outer]);
    inner.charge(3);
    expect([inner.enclosing.length, inner.used, middle.used, outer.used]).toStrictEqual([2, 3, 3, 3]);
  });
});

describe('CreditedBudget', () => {
  it('leaves the charges within its credit uncounted and counts the rest against the budget it lies inside, up to the limit and one step past it', () => {
    const outer = outerBudget();
    outer.charge(4);
    const credited = new CreditedBudget(outer, 3);
    expect(credited.remaining).toBe(9);
    credited.charge(2);
    expect([credited.used, outer.used, credited.remaining]).toStrictEqual([0, 4, 7]);
    credited.charge(7);
    expect([credited.used, outer.used, credited.remaining, credited.exhausted()]).toStrictEqual([6, 10, 0, undefined]);
    const refused = thrown(() => {
      credited.charge(1);
    });
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused).toMatchObject({ reason: 'max-operations' });
    expect([credited.used, outer.used, credited.exhausted()]).toStrictEqual([7, 11, outer]);
  });

  it('refuses with the error of the budget it lies inside, and lets a budget made inside it count against that budget in full', () => {
    const outer = outerBudget();
    const credited = new CreditedBudget(outer, 5);
    const nested = new NestedBudget(Number.POSITIVE_INFINITY, 'max-decode-steps', 'nested budget exhausted', [credited]);
    nested.charge(4);
    expect([nested.enclosing.includes(outer), outer.used, credited.remaining]).toStrictEqual([true, 4, 11]);
    const refused = thrown(() => {
      credited.refuse();
    });
    expect(refused).toBeInstanceOf(ResourceLimitError);
    expect(refused).toMatchObject({ reason: 'max-operations' });
    expect(outer.used).toBe(11);
  });
});

// A budget whose stop check records the total charged at each run.
const polled = (enclosing: ReadonlyArray<WorkBudget> = []) => {
  const runs: Array<number> = [];
  const budget: WorkBudget = processedBytesBudget(Number.MAX_SAFE_INTEGER, enclosing, 'maxProcessedBytes', [
    () => {
      runs.push(budget.used);
    },
  ]);
  return { budget, runs };
};

describe('stop checks', () => {
  it('runs once the charges reach each multiple of 65,536 bytes, and not one byte before', () => {
    const { budget, runs } = polled();
    budget.charge(65_535);
    expect(runs).toStrictEqual([]);
    budget.charge(1);
    expect(runs).toStrictEqual([65_536]);
    budget.charge(65_535);
    expect(runs).toStrictEqual([65_536]);
    budget.charge(1);
    expect(runs).toStrictEqual([65_536, 131_072]);
  });

  it('runs once for a charge that passes several multiples, and next at the multiple after the total', () => {
    const { budget, runs } = polled();
    budget.charge(3 * 65_536 + 10);
    expect(runs).toStrictEqual([196_618]);
    budget.charge(65_536 - 11);
    expect(runs).toStrictEqual([196_618]);
    budget.charge(1);
    expect(runs).toStrictEqual([196_618, 262_144]);
  });

  it('counts pending work toward the next multiple, and does not run again for that multiple when the work is charged', () => {
    const outer = polled();
    const { budget, runs } = polled([outer.budget]);
    budget.charge(1000);
    budget.pollWhenDue(64_535);
    expect([runs, outer.runs]).toStrictEqual([[], []]);
    budget.pollWhenDue(64_536);
    expect([runs, outer.runs]).toStrictEqual([[1000], [1000]]);
    budget.charge(64_536);
    expect([runs, outer.runs]).toStrictEqual([[1000], [1000]]);
    budget.pollWhenDue(65_535);
    expect([runs, outer.runs]).toStrictEqual([[1000], [1000]]);
    budget.pollWhenDue(65_536);
    expect([runs, outer.runs]).toStrictEqual([
      [1000, 65_536],
      [1000, 65_536],
    ]);
  });

  it('stops the charge that reaches the multiple on which the check throws, with the bytes charged up to it', () => {
    let calls = 0;
    const budget = processedBytesBudget(Number.MAX_SAFE_INTEGER, [], 'maxProcessedBytes', [
      () => {
        if (++calls === 3) {
          throw new ResourceLimitError('stopped', 'stop');
        }
      },
    ]);
    const charges = (): void => {
      for (let index = 0; index < 1000; index++) {
        budget.charge(1000);
      }
    };
    expect(charges).toThrow(expect.objectContaining({ reason: 'stopped' }));
    // The third multiple of 65,536 is first reached by the 197th charge of 1,000 bytes.
    expect([calls, budget.used]).toStrictEqual([3, 197_000]);
  });

  it('runs the checks of the budgets a nested budget lies inside, each at its own multiples', () => {
    const outer = polled();
    outer.budget.charge(60_000);
    const inner = polled([outer.budget]);
    inner.budget.charge(5535);
    expect([outer.runs, inner.runs]).toStrictEqual([[], []]);
    inner.budget.charge(1);
    expect([outer.runs, inner.runs]).toStrictEqual([[65_536], []]);
    inner.budget.charge(60_000);
    expect([outer.runs, inner.runs]).toStrictEqual([[65_536], [65_536]]);
  });

  it('runs every check at once when polled, through a credited budget too', () => {
    const outer = polled();
    const inner = polled([outer.budget]);
    inner.budget.poll();
    new CreditedBudget(inner.budget, 10).poll();
    expect([outer.runs, inner.runs]).toStrictEqual([
      [0, 0],
      [0, 0],
    ]);
  });
});

// Every reason, with whether a tolerant reader must let it through, written out here rather than read from the implementation; the satisfies clauses fail to type-check when a reason is added or removed.
const propagatedLimits = {
  'alignment-steps': false,
  'allocation-failed': true,
  'calculator-procedure-depth': false,
  'calculator-stack-values': false,
  'calculator-tokens': false,
  'carrier-walk-steps': false,
  'clip-glyphs': false,
  'clip-paths': false,
  'cmap-chain-entries': false,
  'cmap-entries': false,
  'cmap-variation-entries': false,
  'codespace-checks': false,
  'color-function-samples': false,
  'color-space-depth': false,
  'colorants-entries': false,
  'content-operands': false,
  'content-stream-depth': false,
  'cover-comparisons': false,
  'dependent-package': false,
  'flatten-depth': false,
  'font-character-codes': false,
  'font-charstring-steps': false,
  'font-program-bytes': false,
  'font-unicode-bytes': false,
  'glyph-run-glyphs': false,
  'glyph-run-text': false,
  'glyph-cluster-text': false,
  'function-cycle': false,
  'function-depth': false,
  'function-objects': false,
  'glyph-component-depth': false,
  'glyph-outline-components': false,
  'glyph-outline-contours': false,
  'glyph-outline-depth': false,
  'glyph-outline-points': false,
  'graphics-state-depth': false,
  'graphics-state-operands': false,
  'icc-clut-entries': false,
  'icc-tags': false,
  'image-working-bytes': false,
  'inline-image-working-bytes': false,
  'marked-content-depth': false,
  'matched-text': false,
  'max-carrier-scan-steps': false,
  'max-coefficient-bytes': false,
  'max-content-bytes': false,
  'max-copied-bytes': false,
  'max-copied-objects': false,
  'max-coverage-records': false,
  'max-decode-steps': false,
  'max-decoded-bytes': false,
  'max-differences': false,
  'max-filter-output-bytes': false,
  'max-font-bytes': false,
  'max-font-faces': false,
  'max-font-name-records': false,
  'max-font-tables': false,
  'max-generated-xref-entries': false,
  'max-glyphs': false,
  'max-held-bytes': true,
  'max-icc-profile-bytes': false,
  'max-image-bytes': true,
  'max-nesting': false,
  'max-object-bytes': false,
  'max-object-stream-members': false,
  'max-object-values': false,
  'max-operations': false,
  'max-output-bytes': false,
  'max-page-tree-depth': false,
  'max-path-points': false,
  'max-processed-bytes': true,
  'max-read-bytes': true,
  'max-recovered-objects': false,
  'max-render-bytes': false,
  'max-render-pixels': false,
  'max-row-bytes': false,
  'max-scans': false,
  'max-source-read-bytes': true,
  'max-structure-bytes': true,
  'max-table-gap-entries': false,
  'max-token-bytes': false,
  'max-vertical-lookups': false,
  'max-vertical-substitutions': false,
  'max-xmp-bytes': false,
  'max-xmp-tokens': false,
  'mesh-working-bytes': false,
  'object-values': false,
  'optional-content-entries': false,
  'optional-content-order-depth': false,
  'path-points': false,
  'predictor-row-bytes': false,
  'read-refused': true,
  'recursive-form': false,
  stopped: true,
  'source-read-failed': true,
  'source-read-allocation-failed': true,
  'render-dash-steps': false,
  'render-filter-stages': false,
  'render-image-weights': false,
  'render-path-segments': false,
  'repeated-values': false,
  'resample-weights': false,
  'sampled-function-entries': false,
  'shading-function-bytes': false,
  'stream-resolution-depth': false,
  'type3-glyph-read-steps': false,
  'visibility-expression-depth': false,
  'xmp-attributes': false,
  'xmp-depth': false,
} as const satisfies Record<ResourceLimitReason, boolean>;

const propagatedArguments = {
  'document-handle': false,
  'page-index': false,
  'page-box-name': false,
  'invalid-limit': false,
  'load-options': false,
  'inspect-options': false,
  'place-options': false,
  'metadata-history': false,
  'signed-document': false,
  'color-conversion': false,
  'pdfx-preparation': false,
  'xref-entry-offset': false,
  'invalid-save-options': false,
  'invalid-image-options': false,
  'image-data-length': false,
  'image-predictor-layout': false,
  'image-jpeg-layout': false,
  'image-jpeg-dimensions': false,
  'image-jpeg-dnl': false,
  'image-jpeg-color-transform': false,
  'image-jpeg-jfif-version': false,
  'image-jpeg-sampling': false,
  'image-jpeg-trailing-data': false,
  'invalid-image-data': false,
  'invalid-form-matrix': false,
  'invalid-object-stream-mode': false,
  'object-streams-incremental': false,
  'object-number-limit': false,
  'table-offset-limit': false,
  'table-generation-limit': false,
  'invalid-object-number': false,
  'object-number-in-use': false,
  'duplicate-object-number': false,
  'not-a-stream': false,
  'invalid-stream-data': false,
  'detached-input': false,
  'invalid-rational': false,
  'cyclic-object': false,
  'sparse-array': false,
  'stream-options': false,
  'glyph-cluster': false,
  'glyph-cluster-index': false,
  'glyph-cluster-boundary': false,
  'glyph-cluster-order': false,
  'glyph-cluster-start': false,
  'glyph-run-range': false,
  'glyph-direction': false,
  'glyph-id': false,
  'glyph-position': false,
  'glyph-source-text': false,
  'glyph-font': false,
  'glyph-code': false,
  'glyph-outline-reentry': false,
  'text-marks': false,
  'text-missing-glyph': false,
  'layout-tag': false,
  'font-face-required': false,
  'font-face': false,
  'font-language': false,
  'line-break-input': false,
  'wrap-text-input': false,
  'wrap-text-width': false,
  'budget-documents': false,
  'budget-options': false,
  'budget-callback': false,
  'read-observer-callback': false,
  'read-observer-reentry': false,
  'random-access-source': false,
  'source-paging': false,
  'source-read-result': true,
  'source-read-reentry': false,
  'should-stop-reentry': false,
  'render-options': false,
  'png-page': false,
  'png-options': false,
  'decoded-png': false,
  'resample-rows': false,
  'resample-options': false,
  'compare-options': false,
  'content-operation': false,
  'inline-image-data': false,
  'color-kind': false,
  'optional-content-group-options': false,
  'graphics-state-options': false,
} as const satisfies Record<InvalidArgumentReason, boolean>;

const isLimitReason = (key: string): key is ResourceLimitReason => Object.hasOwn(propagatedLimits, key);
const isArgumentReason = (key: string): key is InvalidArgumentReason => Object.hasOwn(propagatedArguments, key);

describe('mustPropagate', () => {
  it('lets through exactly the listed ResourceLimitError reasons', () => {
    const verdicts = Object.keys(propagatedLimits)
      .filter(isLimitReason)
      .map(reason => [reason, mustPropagate(new ResourceLimitError(reason, 'a test limit'))]);
    expect(Object.fromEntries(verdicts)).toStrictEqual(propagatedLimits);
  });

  it('lets through InvalidArgumentError with reason source-read-result and no other reason', () => {
    const verdicts = Object.keys(propagatedArguments)
      .filter(isArgumentReason)
      .map(reason => [reason, mustPropagate(new InvalidArgumentError('a test argument', reason))]);
    expect(Object.fromEntries(verdicts)).toStrictEqual(propagatedArguments);
    expect(mustPropagate(new InvalidArgumentError('a test argument'))).toBe(false);
  });

  it('judges max-held-bytes by its reason alone, including a refusal the renderer marks as one of a paint', () => {
    const paint = new ResourceLimitError('max-held-bytes', 'The render buffers would hold more');
    markPaintRefusal(paint);
    expect([
      mustPropagate(new ResourceLimitError('max-held-bytes', 'The page buffer would hold more')),
      mustPropagate(paint),
      isExhausted(paint),
    ]).toStrictEqual([true, true, true]);
  });

  it('lets through no other error, nor an object that only carries a listed reason', () => {
    expect(
      [
        new ParseError('a test parse', 0, 'image-truncated'),
        new OperationScopeError(),
        new AllocationLengthError(-1, 'a test array'),
        new Error('max-processed-bytes'),
        { reason: 'max-processed-bytes' },
        { reason: 'source-read-result' },
        null,
      ].map(mustPropagate),
    ).toStrictEqual([false, false, false, false, false, false, false]);
  });
});
