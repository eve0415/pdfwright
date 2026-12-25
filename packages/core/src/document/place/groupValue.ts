import type { PdfDirectObject } from '../../object/pdfObject.ts';

import { latin1, numberOf } from '../../object/objectValues.ts';
import { DEFAULT_COPY_LIMITS, ValueWalk } from '../../object/valueWalk.ts';
import { currentMeter } from '../../operation/operation.ts';
import { VALUE_WEIGHT } from '../../parse/parseObject.ts';

type Container = Extract<PdfDirectObject, { kind: 'array' | 'dictionary' }>;

const scalarKey = (value: Exclude<PdfDirectObject, Container>): string => {
  switch (value.kind) {
    case 'reference':
      return JSON.stringify(['reference', value.objectNumber, value.generation]);
    case 'null':
      return '["null"]';
    case 'name':
    case 'string':
    case 'invalid':
      return JSON.stringify([value.kind, latin1(value.bytes)]);
    case 'real':
      return JSON.stringify(['real', Math.fround(numberOf(value) ?? 0)]);
    default:
      return JSON.stringify([value.kind, value.value]);
  }
};

// Each container yields its own key fragments and its children in comparison order.
function* containerParts(container: Container, walk: ValueWalk): Generator<string | PdfDirectObject> {
  if (container.kind === 'array') {
    yield '["array",[';
    const items: ReadonlyArray<PdfDirectObject | undefined> = container.items;
    for (const [index, item] of items.entries()) {
      if (index > 0) {
        yield ',';
      }
      yield item ?? walk.sparse(index);
    }
  } else {
    yield '["dictionary",[';
    const entries = [...container.entries.entries()]
      .map(([key, item]) => [latin1(key), item] as const)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    let separator = '';
    for (const [key, item] of entries) {
      yield `${separator}[${JSON.stringify(key)},`;
      yield item;
      yield ']';
      separator = ',';
    }
  }
  yield ']]';
}

interface Frame {
  readonly container: Container;
  readonly parts: Generator<string | PdfDirectObject>;
  readonly tracked: boolean;
}

/** A key for comparing group dictionaries as PDF values, including any references they contain. */
export const groupValue = (value: Extract<Container, { kind: 'dictionary' }>): string => {
  const meter = currentMeter();
  const walk = new ValueWalk('an optional content group', DEFAULT_COPY_LIMITS);
  const key: Array<string> = [];
  const open: Array<Frame> = [];
  const visit = (item: PdfDirectObject): void => {
    meter.charge(VALUE_WEIGHT);
    if (item.kind !== 'array' && item.kind !== 'dictionary') {
      key.push(scalarKey(item));
      return;
    }
    if (open.length >= walk.limits.recursionDepth) {
      walk.track();
    }
    const tracked = walk.count(item.kind === 'array' ? item.items.length : item.entries.size);
    if (tracked) {
      walk.enter(item);
    }
    open.push({ container: item, parts: containerParts(item, walk), tracked });
  };
  visit(value);
  for (let frame = open.at(-1); frame !== undefined; frame = open.at(-1)) {
    const part = frame.parts.next();
    if (part.done === true) {
      if (frame.tracked) {
        walk.leave(frame.container);
      }
      open.pop();
    } else if (typeof part.value === 'string') {
      key.push(part.value);
    } else {
      visit(part.value);
    }
  }
  return key.join('');
};
