import type { OptionalContentOrderNode, PdfReference } from '@pdfwright/core';

import { listOptionalContent, loadDocument } from '@pdfwright/core';

const key = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)}`;

export const layersPanel = (input: Uint8Array): ReadonlyArray<string> => {
  const { groups, order } = listOptionalContent(loadDocument(input));
  const byReference = new Map(groups.map(group => [key(group.reference), group]));
  const lines: Array<string> = [];
  const add = (nodes: ReadonlyArray<OptionalContentOrderNode>, indent: string): void => {
    for (const node of nodes) {
      if (node.kind === 'group') {
        const group = byReference.get(key(node.reference));
        lines.push(`${indent}${group?.defaultState === 'off' ? '[ ]' : '[x]'} ${group?.name?.text ?? ''}${group?.locked === true ? ' (locked)' : ''}`);
      } else if (node.label !== undefined) {
        lines.push(`${indent}${node.label.text}`);
      }
      add(node.children, `${indent}  `);
    }
  };
  // Without an Order a viewer chooses how to present the groups; this panel lists them as OCGs does.
  add(order ?? groups.map(({ reference }) => ({ kind: 'group', reference, children: [] })), '');
  return lines;
};
