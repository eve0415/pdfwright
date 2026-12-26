import type { WorkBudget } from '../../error/workBudget.ts';
import type { MappedKey } from '../mapping.ts';
import type { ReadDescription, ReadPacket, ReadProperty, XmpValue } from './readXmp.ts';
import type { ManagedValues } from './writeXmp.ts';
import type { XmlSpan } from './xmlTokenizer.ts';

import { ValidationError } from '../../error/validationError.ts';
import { MAPPED_ROWS, PDFX_ID_NAMESPACE, PDFX_NAMESPACE, XMP_MM_NAMESPACE, XMP_NAMESPACE } from '../mapping.ts';

import { parseXmp } from './readXmp.ts';
import { managedDescription } from './writeXmp.ts';

export interface SplicedPacket {
  readonly bytes: Uint8Array;
  /** The legacy properties removed, as their conventional prefix and name. */
  readonly removedLegacy: ReadonlyArray<string>;
  /** Whether the packet was in an encoding other than UTF-8 and was re-encoded. */
  readonly transcoded: boolean;
}

/** Values by namespace and then by local name, so that a property in another namespace is passed over without reading its names together, however long the namespace name it shares with others. */
type ByName<Value> = ReadonlyMap<string, ReadonlyMap<string, Value>>;

const byName = <Value>(entries: ReadonlyArray<readonly [namespace: string, name: string, value: Value]>): ByName<Value> => {
  const names = new Map<string, Map<string, Value>>();
  for (const [namespace, name, value] of entries) {
    const inNamespace = names.get(namespace) ?? new Map<string, Value>();
    inNamespace.set(name, value);
    names.set(namespace, inNamespace);
  }
  return names;
};

const named = <Value>(names: ByName<Value>, { namespace, localName }: ReadProperty): Value | undefined => names.get(namespace)?.get(localName);

// XML 1.0, 2.8, production [23] XMLDecl, and 4.3.3, productions [80] EncodingDecl and [81] EncName: the encoding pseudo-attribute of an XML declaration at the start of the text.
const ENCODING_DECLARATION = /^(<\?xml[ \t\r\n][^?]*?[ \t\r\n]encoding[ \t\r\n]*=[ \t\r\n]*)(["'])[A-Za-z][\w.-]*\2/u;

const textValue = (value: string | undefined): XmpValue | undefined => (value === undefined ? undefined : { kind: 'text', text: value, language: undefined });

const arrayValue = (type: 'Alt' | 'Seq', value: string | undefined): XmpValue | undefined =>
  value === undefined ? undefined : { kind: 'array', type, items: [{ kind: 'text', text: value, language: type === 'Alt' ? 'x-default' : undefined }] };

// Equality of every kind of value, structures and arrays item by item, so that a kept property of any kind reads back as itself.
const sameValue = (left: XmpValue, right: XmpValue): boolean => {
  if (left.kind === 'text' && right.kind === 'text') {
    return left.text === right.text && left.language === right.language;
  }
  if (left.kind === 'uri' && right.kind === 'uri') {
    return left.uri === right.uri;
  }
  if (left.kind === 'opaque' || right.kind === 'opaque') {
    return left.kind === right.kind;
  }
  if (left.kind === 'struct' && right.kind === 'struct') {
    return (
      left.language === right.language &&
      left.fields.length === right.fields.length &&
      left.fields.every((field, index) => {
        const other = right.fields[index];
        return other !== undefined && field.namespace === other.namespace && field.localName === other.localName && sameValue(field.value, other.value);
      })
    );
  }
  if (left.kind !== 'array' || right.kind !== 'array' || left.type !== right.type || left.items.length !== right.items.length) {
    return false;
  }
  return left.items.every((item, index) => {
    const other = right.items[index];
    return other !== undefined && sameValue(item, other);
  });
};

/** What the edited packet holds for a managed property: the value the new rdf:Description gives it, or with `kept` the value the property already has; undefined when it holds none. */
interface Expected {
  readonly value: XmpValue | undefined;
  readonly kept: boolean;
}

const expectedValues = (packet: ReadPacket, values: ManagedValues, kept: ReadonlySet<MappedKey>): ByName<Expected> => {
  const byKey = {
    Title: arrayValue('Alt', values.title),
    Author: arrayValue('Seq', values.author),
    Subject: arrayValue('Alt', values.subject),
    Keywords: textValue(values.keywords),
    Creator: textValue(values.creator),
    Producer: textValue(values.producer),
    CreationDate: textValue(values.createDate),
    ModDate: textValue(values.modifyDate),
    Trapped: textValue(values.trapped),
  } as const satisfies Record<MappedKey, XmpValue | undefined>;
  const mapped = (row: (typeof MAPPED_ROWS)[number]): Expected =>
    kept.has(row.key)
      ? { value: packet.properties.find(property => property.namespace === row.namespace && property.localName === row.name)?.value, kept: true }
      : { value: byKey[row.key], kept: false };
  const written = (value: string | undefined): Expected => ({ value: textValue(value), kept: false });
  return byName<Expected>([
    ...MAPPED_ROWS.map(row => [row.namespace, row.name, mapped(row)] as const),
    [XMP_NAMESPACE, 'MetadataDate', written(values.metadataDate)],
    [XMP_MM_NAMESPACE, 'DocumentID', written(values.documentId)],
    [XMP_MM_NAMESPACE, 'InstanceID', written(values.instanceId)],
    ...(values.pdfxVersion === undefined
      ? []
      : ([
          [XMP_MM_NAMESPACE, 'VersionID', written(values.versionId)],
          [XMP_MM_NAMESPACE, 'RenditionClass', written(values.renditionClass)],
          [PDFX_ID_NAMESPACE, 'GTS_PDFXVersion', written(values.pdfxVersion)],
        ] as const)),
  ]);
};

const MAPPED_LEGACY = MAPPED_ROWS.flatMap(row => row.legacy.map(([namespace, prefix, name]) => [namespace, name, `${prefix}:${name}`] as const));

// The legacy properties, as their conventional prefix and name, and with them, where the values name a PDF/X version, those that would name another one beside pdfxid:GTS_PDFXVersion.
const LEGACY: ByName<string> = byName(MAPPED_LEGACY);
const LEGACY_WITH_PDFX: ByName<string> = byName([
  ...MAPPED_LEGACY,
  ...['GTS_PDFXVersion', 'GTS_PDFXConformance'].map(name => [PDFX_NAMESPACE, name, `pdfx:${name}`] as const),
]);

// The white space before a property goes with it, so that removing an attribute leaves no gap and removing an element no blank line.
const withSpaceBefore = (text: string, start: number): number => {
  let at = start;
  while (at > 0 && ' \t\r\n'.includes(text[at - 1] ?? '')) {
    at--;
  }
  return at;
};

// The white space after a description goes with it, as the line break after the description a splice inserts, so that splicing a packet's own result removes exactly what the earlier splice added.
const withSpaceAfter = (text: string, end: number): number => {
  let at = end;
  while (at < text.length && ' \t\r\n'.includes(text[at] ?? '')) {
    at++;
  }
  return at;
};

// A description that held properties and loses every one of them holds nothing once they are gone, so it goes too; otherwise each edit made before a save would leave the description the previous edit inserted. Both lists are in text order, so one pass counts the removed properties inside each description.
// The first subject a description names is the packet's, which the new description takes, so in a packet that names several the description naming it stays when removing it would leave another subject first.
const emptiedDescriptions = (packet: ReadPacket, text: string, removed: ReadonlyArray<ReadProperty>): Array<XmlSpan> => {
  const emptied = new Set<ReadDescription>();
  let next = 0;
  for (const description of packet.descriptions) {
    const { textSpan, properties, bare } = description;
    while ((removed[next]?.textSpan.start ?? Infinity) < textSpan.start) {
      next++;
    }
    let inside = 0;
    while ((removed[next]?.textSpan.end ?? Infinity) <= textSpan.end) {
      inside++;
      next++;
    }
    if (bare && properties > 0 && inside === properties) {
      emptied.add(description);
    }
  }
  const first = packet.descriptions.find(description => !emptied.has(description) && description.about !== '');
  const naming = packet.descriptions.find(description => description.about === packet.subject);
  if (first !== undefined && first.about !== packet.subject && naming !== undefined) {
    emptied.delete(naming);
  }
  return [...emptied].map(({ textSpan }) => ({ start: textSpan.start, end: withSpaceAfter(text, textSpan.end) }));
};

/** The properties a splice takes out of the packet: those it writes itself, by their expected values, and the legacy ones. */
interface Replaced {
  readonly expected: ByName<Expected>;
  readonly legacy: ByName<string>;
}

interface ReadBackOptions {
  /** Most XML tokens in the packet written; the default of `parseXmp` when absent. */
  readonly maxTokens?: number;
  /** Charged what `parseXmp` charges for the packet written. */
  readonly work?: WorkBudget;
}

// A splice defect must not ship a packet that disagrees with Info, so the result is read back and each managed property compared with its value.
const readsBack = (bytes: Uint8Array, { expected, legacy }: Replaced, { maxTokens, work }: ReadBackOptions): boolean => {
  const read = parseXmp(bytes, maxTokens, work);
  if (!read.ok) {
    return false;
  }
  // Each managed property that has a value occurs once with that value, and nothing else managed or legacy occurs.
  const missing = new Set([...expected.values()].flatMap(names => [...names.values()]).filter(({ value }) => value !== undefined));
  return (
    read.packet.properties.every(property => {
      const managed = named(expected, property);
      if (managed === undefined) {
        return named(legacy, property) === undefined;
      }
      return missing.delete(managed) && managed.value !== undefined && sameValue(property.value, managed.value);
    }) && missing.size === 0
  );
};

/**
 * Replaces the managed properties of a readable packet: every managed and legacy property is removed wherever it occurs, as an element or an attribute of any top-level rdf:Description, and one new rdf:Description holding the managed values is inserted before the rdf:RDF end tag.
 * The properties of the `kept` keys, which the values leave out, stay as they are.
 * A top-level rdf:Description whose properties were all removed and that holds nothing else is removed with the white space after it, so that splicing the result again with the same values and no kept keys writes the same bytes; it stays when it names the packet's subject and another description would name a different one first without it.
 * Every other byte of the packet is copied unchanged: other properties and namespaces, the wrapper, x:xmpmeta and its attributes, comments and padding.
 * The new element takes the packet's subject as rdf:about (XMP Part 1 7.4), declares rdf itself, and resets xml:lang when an enclosing element sets one.
 * Throws ValidationError xmp-unreadable when the result does not read back with exactly the managed values.
 */
export const splicePacket = (
  packet: ReadPacket,
  values: ManagedValues,
  options: ReadBackOptions & { readonly kept?: ReadonlySet<MappedKey> } = {},
): SplicedPacket => {
  const kept = options.kept ?? new Set<MappedKey>();

  const expected = expectedValues(packet, values, kept);
  const legacy = values.pdfxVersion === undefined ? LEGACY : LEGACY_WITH_PDFX;
  const removed = packet.properties
    .filter(property => named(expected, property)?.kept === false || named(legacy, property) !== undefined)
    .toSorted((left, right) => left.textSpan.start - right.textSpan.start);
  // When a second packet header follows the trailer, everything after the trailer is dropped so that the stream holds one packet; otherwise data after the trailer is kept as written.
  const text =
    packet.packetEnd !== undefined && packet.text.includes('<?xpacket begin=', packet.packetEnd) ? packet.text.slice(0, packet.packetEnd) : packet.text;
  // A description's range covers the properties inside it, which the loop then skips.
  const ranges = [
    ...emptiedDescriptions(packet, text, removed),
    ...removed.map(property => ({ start: withSpaceBefore(text, property.textSpan.start), end: property.textSpan.end })),
  ].toSorted((left, right) => left.start - right.start);
  let result = '';
  let from = 0;
  for (const range of ranges) {
    if (range.start < from) {
      continue;
    }
    result += text.slice(from, range.start);
    from = range.end;
  }
  const description = managedDescription(values, {
    about: packet.subject,
    resetLanguage: packet.rdfLanguage !== undefined && packet.rdfLanguage !== '',
  });
  // An rdf:RDF written as an empty-element tag becomes a start tag and an end tag around the new element (XML 1.0, 3.1).
  const empty = packet.rdfEmptyTag;
  result +=
    empty === undefined
      ? `${text.slice(from, packet.rdfEnd)}${description}\n${text.slice(packet.rdfEnd)}`
      : `${text.slice(from, packet.rdfEnd)}>${description}\n</${empty}>${text.slice(packet.rdfEnd + 2)}`;
  const transcoded = packet.encoding !== 'utf8';
  if (transcoded) {
    // The byte-order mark of a UTF-16 or UTF-32 packet has no purpose in UTF-8, where XMP Part 1 7.1 does not recommend one.
    if (result.startsWith('\u{FEFF}')) {
      result = result.slice(1);
    }
    // XML 1.0, 4.3.3: "it is a fatal error for an entity including an encoding declaration to be presented to the XML processor in an encoding other than that named in the declaration".
    result = result.replace(ENCODING_DECLARATION, '$1$2UTF-8$2');
  }
  const bytes = new TextEncoder().encode(result);
  if (!readsBack(bytes, { expected, legacy }, options)) {
    throw new ValidationError('the edited packet does not read back with the values written into it', 'xmp-unreadable');
  }
  const removedLegacy = removed.flatMap(property => named(legacy, property) ?? []);
  return { bytes, removedLegacy, transcoded };
};
