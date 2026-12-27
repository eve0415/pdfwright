import type { PdfReference } from '@pdfwright/core';
import type { OptionalContentOrderNode } from '@pdfwright/core/inspect';

import { loadDocument } from '@pdfwright/core';
import { listOptionalContent } from '@pdfwright/core/inspect';

const key = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)}`;

export const layersPanel = (input: Uint8Array): ReadonlyArray<string> => {
  const { groups, order } = listOptionalContent(loadDocument(input), { pages: [] });
  const byReference = new Map(groups.map(group => [key(group.reference), group]));
  const lines: Array<string> = [];
  // A list the file reaches from several places is one shared array, shown once here, so that a hostile file cannot make the panel exponential in its size.
  const shown = new Set<ReadonlyArray<OptionalContentOrderNode>>();
  const add = (nodes: ReadonlyArray<OptionalContentOrderNode>, indent: string): void => {
    if (shown.has(nodes)) {
      return;
    }
    shown.add(nodes);
    for (const node of nodes) {
      if (node.kind === 'group') {
        const group = byReference.get(key(node.reference));
        lines.push(`${indent}${group?.defaultState === 'off' ? '[ ]' : '[x]'} ${group?.name?.text ?? ''}${group?.locked === true ? ' (locked)' : ''}`);
      } else if (node.label !== undefined && !shown.has(node.children)) {
        lines.push(`${indent}${node.label.text}`);
      }
      add(node.children, `${indent}  `);
    }
  };
  // Without an Order a viewer chooses how to present the groups; this panel lists them as OCGs does.
  add(order ?? groups.map(({ reference }) => ({ kind: 'group', reference, children: [] })), '');
  return lines;
};
