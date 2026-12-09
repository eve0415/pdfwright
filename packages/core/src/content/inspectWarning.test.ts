import { describe, expect, it } from 'vitest';

import { PageWarnings } from './inspectWarning.ts';

describe('page warnings', () => {
  it('compares the full details of warnings that look equal after shortening', () => {
    const warnings = new PageWarnings('distinct', 2);
    const prefix = 'a'.repeat(511);
    warnings.add('unknown-operator', `${prefix}xx`);
    warnings.add('unknown-operator', `${prefix}yy`);
    warnings.add('unknown-operator', `${prefix}xx`);
    warnings.add('unknown-operator', `${prefix}zz`);
    expect(warnings.result()).toStrictEqual([
      { code: 'unknown-operator', detail: `${prefix}…` },
      { code: 'unknown-operator', detail: `${prefix}…` },
      { code: 'warnings-truncated', detail: '1 further warnings were not kept past the first 1024' },
    ]);
  });

  it('orders distinct warnings by their first report in the earliest phase', () => {
    const warnings = new PageWarnings('distinct', 3);
    warnings.add('unknown-operator', 'same detail', 1);
    warnings.add('bad-operands', 'same detail');
    warnings.add('unknown-operator', 'same detail');
    warnings.add('unknown-operator', 'different detail', 1);
    warnings.add('bad-operands', 'same detail', 2);
    expect(warnings.result()).toStrictEqual([
      { code: 'bad-operands', detail: 'same detail' },
      { code: 'unknown-operator', detail: 'same detail' },
      { code: 'unknown-operator', detail: 'different detail' },
    ]);
  });
});
