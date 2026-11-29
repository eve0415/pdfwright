import type { MappedKey } from '../mapping.ts';
import type { ReadDescription, ReadPacket, ReadProperty, XmpValue } from './readXmp.ts';
import type { ManagedValues } from './writeXmp.ts';

import { ValidationError } from '../../error/validationError.ts';
import { MAPPED_ROWS, PDFX_ID_NAMESPACE, XMP_MM_NAMESPACE, XMP_NAMESPACE } from '../mapping.ts';

import { readXmp } from './readXmp.ts';
import { managedDescription } from './writeXmp.ts';
import { DEFAULT_XML_LIMITS } from './xmlTokenizer.ts';

export interface SplicedPacket {
  readonly bytes: Uint8Array;
  /** The legacy properties removed, as their conventional prefix and name. */
  readonly removedLegacy: ReadonlyArray<string>;
  /** Whether the packet was in an encoding other than UTF-8 and was re-encoded. */
  readonly transcoded: boolean;
}

const key = (namespace: string, name: string): string => `${namespace}\n${name}`;

// XML 1.0, 2.8, production [23] XMLDecl, and 4.3.3, productions [80] EncodingDecl and [81] EncName: the encoding pseudo-attribute of an XML declaration at the start of the text.
const ENCODING_DECLARATION = /^(<\?xml[ \t\r\n][^?]*?[ \t\r\n]encoding[ \t\r\n]*=[ \t\r\n]*)(["'])[A-Za-z][\w.-]*\2/u;

const textValue = (value: string | undefined): XmpValue | undefined => (value === undefined ? undefined : { kind: 'text', text: value, language: undefined });

const arrayValue = (type: 'Alt' | 'Seq', value: string | undefined): XmpValue | undefined =>
  value === undefined ? undefined : { kind: 'array', type, items: [{ text: value, language: type === 'Alt' ? 'x-default' : undefined }] };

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
  if (left.kind !== 'array' || right.kind !== 'array' || left.type !== right.type || left.items.length !== right.items.length) {
    return false;
  }
  return left.items.every((item, index) => {
    const other = right.items[index];
    return other !== undefined && item.text === other.text && item.language === other.language;
  });
};

// The value each mapped property takes in the new rdf:Description.
const managedForms = (values: ManagedValues): Record<MappedKey, XmpValue | undefined> => ({
  Title: arrayValue('Alt', values.title),
  Author: arrayValue('Seq', values.author),
  Subject: arrayValue('Alt', values.subject),
  Keywords: textValue(values.keywords),
  Creator: textValue(values.creator),
  Producer: textValue(values.producer),
  CreationDate: textValue(values.createDate),
  ModDate: textValue(values.modifyDate),
  Trapped: textValue(values.trapped),
});

/** Each managed property's key with the value the new rdf:Description gives it, or the value a kept property already has. */
const expectedValues = (packet: ReadPacket, values: ManagedValues, kept: ReadonlySet<MappedKey>): ReadonlyMap<string, XmpValue | undefined> => {
  const byKey = managedForms(values);
  const value = (row: (typeof MAPPED_ROWS)[number]): XmpValue | undefined =>
    kept.has(row.key) ? packet.properties.find(property => property.namespace === row.namespace && property.localName === row.name)?.value : byKey[row.key];
  const expected = new Map([
    ...MAPPED_ROWS.map(row => [key(row.namespace, row.name), value(row)] as const),
    [key(XMP_NAMESPACE, 'MetadataDate'), textValue(values.metadataDate)],
    [key(XMP_MM_NAMESPACE, 'DocumentID'), textValue(values.documentId)],
    [key(XMP_MM_NAMESPACE, 'InstanceID'), textValue(values.instanceId)],
  ]);
  if (values.pdfxVersion !== undefined) {
    expected.set(key(XMP_MM_NAMESPACE, 'VersionID'), textValue(values.versionId));
    expected.set(key(XMP_MM_NAMESPACE, 'RenditionClass'), textValue(values.renditionClass));
    expected.set(key(PDFX_ID_NAMESPACE, 'GTS_PDFXVersion'), textValue(values.pdfxVersion));
  }
  return expected;
};

// The values with one mapped property's field set to `text`, or undefined when the field cannot hold it; ModDate is always written from the input.
const withField = (values: ManagedValues, mappedKey: MappedKey, text: string): ManagedValues | undefined => {
  switch (mappedKey) {
    case 'Title':
      return { ...values, title: text };
    case 'Author':
      return { ...values, author: text };
    case 'Subject':
      return { ...values, subject: text };
    case 'Keywords':
      return { ...values, keywords: text };
    case 'Creator':
      return { ...values, creator: text };
    case 'Producer':
      return { ...values, producer: text };
    case 'CreationDate':
      return { ...values, createDate: text };
    case 'Trapped':
      return text === 'True' || text === 'False' ? { ...values, trapped: text } : undefined;
    case 'ModDate':
      return undefined;
  }
};

/** A kept property that the new rdf:Description can hold as it is, with the text of its field. */
interface Movable {
  readonly key: MappedKey;
  readonly property: ReadProperty;
  readonly text: string;
}

const within = (inner: ReadProperty | ReadDescription, outer: ReadDescription): boolean =>
  outer.textSpan.start <= inner.textSpan.start && inner.textSpan.end <= outer.textSpan.end;

// A kept property that holds the resolved value, occurs once, has the form the new rdf:Description writes, such as a single x-default item of a language alternative, and holds no XML its value leaves out, such as an xml:id or a comment, can be written there instead.
// XMP Part 1 7.4 has every top-level rdf:Description name the same subject and recommends reading an empty rdf:about as that subject, so a property moves only from a description whose rdf:about is empty or names the subject the new one takes.
const movableProperties = (packet: ReadPacket, values: ManagedValues, keys: ReadonlySet<MappedKey>): Array<Movable> =>
  MAPPED_ROWS.flatMap(row => {
    if (!keys.has(row.key)) {
      return [];
    }
    const occurrences = packet.properties.filter(property => property.namespace === row.namespace && property.localName === row.name);
    const [property] = occurrences;
    const about = packet.descriptions.find(description => property !== undefined && within(property, description))?.about;
    if (property === undefined || occurrences.length !== 1 || !property.plain || (about !== '' && about !== packet.subject)) {
      return [];
    }
    const { value } = property;
    const [item] = value.kind === 'array' && value.items.length === 1 ? value.items : [];
    const text = value.kind === 'text' ? value.text : item?.text;
    const written = text === undefined ? undefined : withField(values, row.key, text);
    const form = written === undefined ? undefined : managedForms(written)[row.key];
    return text !== undefined && form !== undefined && sameValue(form, value) ? [{ key: row.key, property, text }] : [];
  });

const LEGACY: ReadonlyMap<string, string> = new Map(
  MAPPED_ROWS.flatMap(row => row.legacy.map(([namespace, prefix, name]) => [key(namespace, name), `${prefix}:${name}`] as const)),
);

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

// A description that held properties and loses every one of them holds nothing once they are gone, so it goes too; otherwise each edit made before a save would leave the description the previous edit inserted. `leaving` lists the properties removed and those moved into the new description, in text order, so one pass counts them inside each description.
// The first subject a description names is the packet's, which the new description takes, so in a packet that names several the description naming it stays when removing it would leave another subject first.
const emptiedDescriptions = (packet: ReadPacket, leaving: ReadonlyArray<ReadProperty>): Array<ReadDescription> => {
  const emptied = new Set<ReadDescription>();
  let next = 0;
  for (const description of packet.descriptions) {
    const { textSpan, properties, bare } = description;
    while ((leaving[next]?.textSpan.start ?? Infinity) < textSpan.start) {
      next++;
    }
    let inside = 0;
    while ((leaving[next]?.textSpan.end ?? Infinity) <= textSpan.end) {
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
  return [...emptied];
};

// A splice defect must not ship a packet that disagrees with Info, so the result is read back and each managed property compared with its value.
const readsBack = (bytes: Uint8Array, expected: ReadonlyMap<string, XmpValue | undefined>, maxTokens: number): boolean => {
  const read = readXmp(bytes, maxTokens);
  if (!read.ok) {
    return false;
  }
  // Each occurrence is appended in place, so that a packet repeating one name many times is still checked in linear time.
  const found = new Map<string, Array<XmpValue>>();
  for (const property of read.packet.properties) {
    const name = key(property.namespace, property.localName);
    const occurrences = found.get(name);
    if (occurrences === undefined) {
      found.set(name, [property.value]);
    } else {
      occurrences.push(property.value);
    }
  }
  if ([...LEGACY.keys()].some(name => found.has(name))) {
    return false;
  }
  return [...expected].every(([name, value]) => {
    const occurrences = found.get(name) ?? [];
    if (value === undefined) {
      return occurrences.length === 0;
    }
    const [only] = occurrences;
    return occurrences.length === 1 && only !== undefined && sameValue(only, value);
  });
};

/**
 * Replaces the managed properties of a readable packet: every managed and legacy property is removed wherever it occurs, as an element or an attribute of any top-level rdf:Description, and one new rdf:Description holding the managed values is inserted before the rdf:RDF end tag.
 * The properties of the `kept` keys, which the values leave out, stay as they are, except that one of a `movable` key whose rdf:Description would otherwise hold nothing is written with the same value into the new one, when it occurs once in the form the new one writes, holds no XML its value leaves out, such as an xml:id or a comment, and its rdf:Description names the packet's subject or has an empty rdf:about.
 * A top-level rdf:Description whose properties were all removed or moved and that holds nothing else is removed with the white space after it, so that splicing the result again with the same values writes the same bytes; it stays when it names the packet's subject and another description would name a different one first without it.
 * Every other byte of the packet is copied unchanged: other properties and namespaces, the wrapper, x:xmpmeta and its attributes, comments and padding.
 * The new element takes the packet's subject as rdf:about (XMP Part 1 7.4), declares rdf itself, and resets xml:lang when an enclosing element sets one.
 * Throws ValidationError xmp-unreadable when the result does not read back with exactly the managed values.
 */
export const splicePacket = (
  packet: ReadPacket,
  values: ManagedValues,
  options: { readonly kept?: ReadonlySet<MappedKey>; readonly movable?: ReadonlySet<MappedKey>; readonly maxTokens?: number } = {},
): SplicedPacket => {
  const kept = options.kept ?? new Set<MappedKey>();
  const maxTokens = options.maxTokens ?? DEFAULT_XML_LIMITS.maxTokens;
  const managedNames = new Set(expectedValues(packet, values, kept).keys());
  const keptNames = new Set(MAPPED_ROWS.filter(row => kept.has(row.key)).map(row => key(row.namespace, row.name)));
  const removed = packet.properties
    .filter(property => {
      const name = key(property.namespace, property.localName);
      return (managedNames.has(name) && !keptNames.has(name)) || LEGACY.has(name);
    })
    .toSorted((left, right) => left.textSpan.start - right.textSpan.start);
  const movable = movableProperties(packet, values, new Set([...kept].filter(mappedKey => options.movable?.has(mappedKey) === true)));
  const emptied = emptiedDescriptions(
    packet,
    [...removed, ...movable.map(({ property }) => property)].toSorted((left, right) => left.textSpan.start - right.textSpan.start),
  );
  // A movable property is moved only when the description holding it goes, so that one in a description that stays is left as it is.
  const moved = movable.filter(({ property }) => emptied.some(description => within(property, description)));
  let written = values;
  for (const { key: mappedKey, text: movedText } of moved) {
    written = withField(written, mappedKey, movedText) ?? written;
  }
  const expected = expectedValues(packet, written, new Set([...kept].filter(mappedKey => !moved.some(entry => entry.key === mappedKey))));
  const text =
    packet.packetEnd !== undefined && packet.findings.some(finding => finding.code === 'extra-xmp-packet')
      ? packet.text.slice(0, packet.packetEnd)
      : packet.text;
  // A description's range covers the properties inside it, which the loop then skips.
  const ranges = [
    ...emptied.map(({ textSpan }) => ({ start: textSpan.start, end: withSpaceAfter(text, textSpan.end) })),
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
  const description = managedDescription(written, {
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
  if (!readsBack(bytes, expected, maxTokens)) {
    throw new ValidationError('the edited packet does not read back with the values written into it', 'xmp-unreadable');
  }
  const removedLegacy = removed.flatMap(property => LEGACY.get(key(property.namespace, property.localName)) ?? []);
  return { bytes, removedLegacy, transcoded };
};
