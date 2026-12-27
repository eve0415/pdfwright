import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { Differences } from './differenceList.ts';
import type { ValuePath } from './pdfDifference.ts';
import type { PieceFinding, PieceInfos, ReportFinding } from './pieceInfo.ts';
import type { GraphContext } from './valueGraph.ts';
import type { Place } from './valuePlace.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { dictionaryOf, latin1, nameEquals, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { pieceDifference } from './pieceInfo.ts';
import { untilEdited } from './untilEdited.ts';
import { belowPlace, linkPlace, rootPlace, withPath } from './valuePlace.ts';

const XOBJECT = pdfName('XObject').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;

type Side = 'a' | 'b';

type Values = readonly [PdfDirectObject | undefined, PdfDirectObject | undefined];

/** A pair of Resources, or a pair of XObject entries, that many pages can lead to. */
interface Node {
  readonly kind: 'resources' | 'form';
  /** What names the pair in the documents. */
  readonly key: string;
  /** The values, until they are compared. */
  values: Values | undefined;
  /** What differs in the page-piece data of a form, or cannot be parsed on the way to one. */
  readonly found: Array<PieceFinding>;
  /** The nodes it leads to, and once the walk that compared it has ended, those among which something differs. */
  leads: ReadonlyArray<Lead>;
}

interface Lead {
  readonly path: ValuePath;
  readonly to: Node;
}

const placeBelow = (place: Place, path: ValuePath): Place => {
  let at = place;
  for (const key of path) {
    at = linkPlace(at, key);
  }
  return at;
};

// Whether something differs in a compared node or among those it leads to. One not compared, as an edit leaves the pair of one the page compared before it, may differ.
const differs = ({ values, found, leads }: Node): boolean => values !== undefined || found.length > 0 || leads.length > 0;

// Keeps of the leads of nodes compared together those among which something differs: to a node with findings of its own, or that leads to one.
const settle = (compared: ReadonlyArray<Node>): void => {
  const fresh = new Set(compared);
  const leadingTo = new Map<Node, Array<Node>>();
  const differing = new Set<Node>();
  for (const node of compared) {
    if (node.found.length > 0) {
      differing.add(node);
    }
    for (const { to } of node.leads) {
      if (!fresh.has(to)) {
        if (differs(to)) {
          differing.add(node);
        }
        continue;
      }
      const from = leadingTo.get(to);
      if (from === undefined) {
        leadingTo.set(to, [node]);
      } else {
        from.push(node);
      }
    }
  }
  // A set goes on to what is added to it while it is walked.
  for (const node of differing) {
    for (const from of leadingTo.get(node) ?? []) {
      differing.add(from);
    }
  }
  const kept = compared.map(({ leads }) => leads.filter(({ to }) => (fresh.has(to) ? differing.has(to) : differs(to))));
  for (const [index, node] of compared.entries()) {
    node.leads = kept[index] ?? [];
  }
};

/**
 * Compares the page-piece data of the form XObjects present under the same resource name in both documents, through their own resources, each form once for a page; objects that cannot be parsed are reported and skipped.
 * Each pair of forms is read once in a comparison, and a later page that leads to it reports what was found then, going only by the forms that differ or lead to one that does.
 */
export class FormPieces {
  private readonly sides: GraphContext;
  private readonly pieces: PieceInfos;
  private readonly report: Differences['push'];
  /** The nodes read since either document was last edited. */
  private readonly nodes: () => Map<string, Node>;

  constructor(sides: GraphContext, pieces: PieceInfos, report: Differences['push']) {
    this.sides = sides;
    this.pieces = pieces;
    this.report = report;
    this.nodes = untilEdited([sides.a.objects, sides.b.objects], () => new Map<string, Node>());
  }

  compare(page: number, resources: Values): void {
    const onPage = rootPlace(['page', page]);
    // By what names them, so that a form is compared once for the page also when an edit makes its node anew.
    const visited = new Set<string>();
    const compared: Array<Node> = [];
    const visit = (node: Node, place: Place): void => {
      visited.add(node.key);
      let owner: Parameters<typeof pieceDifference>[1] | undefined;
      const report: ReportFinding = found => {
        owner ??= { owner: withPath({ kind: 'form', page }, place), place: belowPlace(onPage, place) };
        this.report(pieceDifference(found, owner), found.unlessRead);
      };
      if (node.values === undefined) {
        chargeItems(node.found.length + node.leads.length);
        for (const found of node.found) {
          report(found);
        }
        return;
      }
      this.read(node, node.values, report);
      node.values = undefined;
      compared.push(node);
    };
    const pending: Array<{ readonly node: Node; readonly place: Place }> = [{ node: this.node('resources', resources), place: rootPlace(['Resources']) }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const { node, place } = next;
      if (visited.has(node.key)) {
        continue;
      }
      visit(node, place);
      for (const form of node.leads) {
        if (!visited.has(form.to.key)) {
          const at = placeBelow(place, form.path);
          visit(form.to, at);
          pending.push(...form.to.leads.map(({ path, to }) => ({ node: to, place: placeBelow(at, path) })));
        }
      }
    }
    settle(compared);
  }

  // What names a value in its document, so that one many pages lead to is known again.
  private name(value: PdfDirectObject | undefined): string {
    if (value === undefined) {
      return '';
    }
    return value.kind === 'reference' ? referenceKey(value) : this.sides.sites.ofStart(value);
  }

  private node(kind: Node['kind'], values: Values): Node {
    const key = `${kind} ${this.name(values[0])}|${this.name(values[1])}`;
    const nodes = this.nodes();
    let node = nodes.get(key);
    if (node === undefined) {
      node = { kind, key, values, found: [], leads: [] };
      nodes.set(key, node);
    }
    return node;
  }

  private read(node: Node, [valueA, valueB]: Values, report: ReportFinding): void {
    const keep: ReportFinding = found => {
      node.found.push(found);
      report(found);
    };
    if (node.kind === 'resources') {
      const formsA = this.xObjects('a', valueA, keep);
      const formsB = this.xObjects('b', valueB, keep);
      chargeItems(formsA?.size ?? 0);
      const leads: Array<Lead> = [];
      for (const [key, form] of formsA?.entries() ?? []) {
        this.sides.storedBytes.read(key.length);
        leads.push({ path: ['XObject', latin1(key)], to: this.node('form', [form, formsB?.get(key)]) });
      }
      node.leads = leads;
      return;
    }
    const a = this.form('a', valueA, keep);
    const b = this.form('b', valueB, keep);
    if (a === undefined || b === undefined) {
      return;
    }
    const referenceA = valueA?.kind === 'reference' ? valueA : undefined;
    const referenceB = valueB?.kind === 'reference' ? valueB : undefined;
    this.pieces.compare({ a, b, referenceA, referenceB }, keep);
    node.leads = [{ path: ['Resources'], to: this.node('resources', [a.get(RESOURCES), b.get(RESOURCES)]) }];
  }

  private deref(side: Side, value: PdfDirectObject | undefined, [path, report]: readonly [ValuePath, ReportFinding]): PdfObject | undefined {
    try {
      return this.sides[side].objects.deref(value);
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      report({ kind: 'undecodable', place: rootPlace(path), document: side, reason: error.message });
      return undefined;
    }
  }

  private xObjects(side: Side, resources: PdfDirectObject | undefined, report: ReportFinding): PdfDictionaryEntries | undefined {
    const dictionary = dictionaryOf(this.deref(side, resources, [[], report]));
    return dictionaryOf(this.deref(side, dictionary?.get(XOBJECT), [['XObject'], report]));
  }

  private form(side: Side, value: PdfDirectObject | undefined, report: ReportFinding): PdfDictionaryEntries | undefined {
    const resolved = this.deref(side, value, [[], report]);
    return resolved?.kind === 'stream' && nameEquals(this.deref(side, resolved.dictionary.get(SUBTYPE), [['Subtype'], report]), 'Form')
      ? resolved.dictionary
      : undefined;
  }
}
