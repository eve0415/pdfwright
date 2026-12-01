import type { TestObject } from './pdfBuilder.ts';

import { streamBody } from './pdfBuilder.ts';

/** A chain of streams that resolve their Length through the next stream, recovering its length when that object is a stream instead of an integer. */
export const streamResolutionChain = (first: number, count: number, dictionary = '', data = ''): ReadonlyArray<TestObject> =>
  Array.from({ length: count }, (_, index) => {
    const number = first + index;
    const entries = index === 0 ? dictionary : '';
    const bytes = index === 0 ? data : '';
    const length = index === count - 1 ? '' : `/Length ${String(number + 1)} 0 R`;
    return {
      number,
      body: length === '' ? streamBody(entries, bytes) : `<<${entries}${length}>>\nstream\n${bytes}\nendstream`,
    };
  });
