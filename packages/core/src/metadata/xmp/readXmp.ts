import type { WorkBudget } from '../../error/workBudget.ts';
import type { XmlAttribute, XmlEncoding, XmlRefusal, XmlSpan, XmlToken } from './xmlTokenizer.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { DEFAULT_XML_LIMITS, decodeXml, visitXml } from './xmlTokenizer.ts';

export const RDF_NAMESPACE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NAMESPACE = 'http://www.w3.org/2000/xmlns/';

/** One field of an XMP structure: its namespace-qualified name and its value (XMP Part 1 6). */
export interface XmpStructField {
  readonly namespace: string;
  readonly localName: string;
  readonly value: XmpValue;
}

/**
 * A property value: simple text, a URI, an array of values, a structure of namespace-qualified fields in document order, or anything else, which is never interpreted.
 * Text and a structure carry the xml:lang in effect for them; an array or structure holding a value that is not interpreted is not interpreted either.
 */
export type XmpValue =
  | { readonly kind: 'text'; readonly text: string; readonly language: string | undefined }
  | { readonly kind: 'uri'; readonly uri: string }
  | { readonly kind: 'array'; readonly type: 'Alt' | 'Seq' | 'Bag'; readonly items: ReadonlyArray<XmpValue> }
  | { readonly kind: 'struct'; readonly fields: ReadonlyArray<XmpStructField>; readonly language: string | undefined }
  | { readonly kind: 'opaque' };

/** A namespace-qualified XMP element or attribute with its source span and interpreted or opaque value under XMP Part 1, 7.9. */
export interface XmpProperty {
  readonly namespace: string;
  readonly localName: string;
  /** An element in an rdf:Description, or an attribute of one (the shorthand of XMP Part 1 7.9.2.2). */
  readonly form: 'element' | 'attribute';
  /** Where the property is in the packet bytes: the element from its start tag through its end tag, or the attribute. */
  readonly span: XmlSpan;
  readonly value: XmpValue;
}

/** Typed packet findings for encoding, rdf:about, duplicates, and data after the packet trailer under XMP Part 1, 7.3–7.4; these are reported values, not thrown errors. */
export type XmpFindingCode = 'xmp-not-utf8' | 'rdf-about-unprefixed' | 'rdf-about-mismatch' | 'duplicate-property' | 'extra-xmp-packet';

/** A typed XMP packet finding with a human-readable detail under XMP Part 1, 7.3–7.4. */
export interface XmpFinding {
  readonly code: XmpFindingCode;
  readonly detail: string;
}

/** The XMP encoding, packet wrapper, RDF subject, ordered properties, and findings; absent wrapper fields remain undefined under XMP Part 1, 7.3–7.4. */
export interface XmpPacket {
  readonly encoding: XmlEncoding;
  /** Whether the packet has the header and which trailer it has (XMP Part 1 7.3.2). */
  readonly wrapper: { readonly begin: boolean; readonly end: 'r' | 'w' | undefined };
  /** The non-empty rdf:about of the top-level rdf:Description elements, or empty. */
  readonly subject: string;
  /** The top-level properties in document order. */
  readonly properties: ReadonlyArray<XmpProperty>;
  readonly findings: ReadonlyArray<XmpFinding>;
}

/** A property with its place in the decoded text, for editing. */
export interface ReadProperty extends XmpProperty {
  readonly textSpan: XmlSpan;
}

/** A top-level rdf:Description, for an edit that may empty it. */
export interface ReadDescription {
  /** The element in the decoded text, from its start tag through its end tag. */
  readonly textSpan: XmlSpan;
  /** The subject its about attribute names, or an empty string when it names none. */
  readonly about: string;
  /** How many top-level properties it holds, as elements or attributes. */
  readonly properties: number;
  /** Whether it holds nothing but its properties, white space, namespace declarations, xml: attributes other than xml:id and its about attribute: no character data, comment, processing instruction or other attribute. */
  readonly bare: boolean;
}

/** A packet as read, with what an edit of it needs: the decoded text and where the rdf:RDF element ends. */
export interface ReadPacket extends XmpPacket {
  readonly text: string;
  /** Text offset just after the first xpacket trailer, when one is present. */
  readonly packetEnd: number | undefined;
  readonly properties: ReadonlyArray<ReadProperty>;
  /** The top-level rdf:Description elements in document order. */
  readonly descriptions: ReadonlyArray<ReadDescription>;
  /** Offset of the rdf:RDF end tag in the text, or of the "/>" that closes it when it is an empty-element tag. */
  readonly rdfEnd: number;
  /** The qualified name of rdf:RDF as written when it is an empty-element tag, else undefined. */
  readonly rdfEmptyTag: string | undefined;
  /** The xml:lang in effect inside rdf:RDF, which a new rdf:Description would inherit. */
  readonly rdfLanguage: string | undefined;
}

/** Why a packet cannot be read: its XML is refused, its bytes do not decode, or its structure is not the RDF subset of XMP Part 1 7.4. */
export type XmpUnreadableReason = XmlRefusal | 'undecodable' | 'unbound-prefix' | 'no-rdf' | 'multiple-rdf' | 'not-xmp';

export type ReadXmp = { readonly ok: true; readonly packet: ReadPacket } | { readonly ok: false; readonly reason: XmpUnreadableReason };

/**
 * Why `readXmp` cannot read a packet (XMP Part 1, 7.4).
 *
 * - `doctype` — The XML contains a DOCTYPE declaration.
 * - `undefined-entity` — The XML uses an entity other than the five XML predefines.
 * - `invalid-character` — The packet contains a character XML does not allow.
 * - `not-well-formed` — The XML is not well-formed.
 * - `undecodable` — The packet bytes cannot be decoded as XML.
 * - `unbound-prefix` — A name has a prefix bound to no namespace.
 * - `no-rdf` — The packet has no rdf:RDF element.
 * - `multiple-rdf` — The packet has more than one rdf:RDF element.
 * - `not-xmp` — The RDF does not follow the XMP subset.
 */
export type XmpRefusalReason = Exclude<XmpUnreadableReason, 'too-deep' | 'too-many-attributes' | 'too-many-tokens'>;

/** The packet `readXmp` read, or why it is not an XMP packet. */
export type XmpReadResult = { readonly ok: true; readonly packet: XmpPacket } | { readonly ok: false; readonly reason: XmpRefusalReason };

/** The limit `readXmp` applies to one packet. */
export interface ReadXmpOptions {
  /** Most XML tokens in the packet, counting each start or empty-element tag, end tag, run of character data, CDATA section, comment and processing instruction as one; default 160,000. Past it `readXmp` throws `ResourceLimitError` with reason `max-xmp-tokens`. */
  readonly maxXmpTokens?: number;
  /** Most bytes in the packet, checked before any of them is decoded; default 16 MiB, the default `maxDecodedBytes` of a loaded document's streams, and at most 536,870,888, the longest string every supported runtime can hold. Past it `readXmp` throws `ResourceLimitError` with reason `max-xmp-bytes`. */
  readonly maxXmpBytes?: number;
}

const DEFAULT_XMP_BYTES = 16 * 1024 * 1024;
// 2 ** 29 - 24 code units, V8's longest string on 64-bit platforms and the smallest such limit among the runtimes pdfwright supports; a packet decodes to at most one code unit per byte.
const LONGEST_XMP_BYTES = 536_870_888;

const xmpByteLimit = (options: ReadXmpOptions): number => {
  // Only an absent limit takes the default; null is refused like any other value that is not a positive safe integer.
  const limit = options.maxXmpBytes === undefined ? DEFAULT_XMP_BYTES : options.maxXmpBytes;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LONGEST_XMP_BYTES) {
    throw new InvalidArgumentError(`maxXmpBytes must be a positive safe integer of at most ${String(LONGEST_XMP_BYTES)}`);
  }
  return limit;
};

/** The XMP token limit `options` give, the default when they give none; throws InvalidArgumentError unless it is a positive safe integer. */
export const xmpTokenLimit = (options: ReadXmpOptions): number => {
  const limit = options.maxXmpTokens === undefined ? DEFAULT_XML_LIMITS.maxTokens : options.maxXmpTokens;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new InvalidArgumentError('maxXmpTokens must be a positive safe integer');
  }
  return limit;
};

interface Attribute extends XmlAttribute {
  readonly namespace: string | undefined;
  readonly localName: string;
}

interface XmlElement {
  /** The qualified name as written. */
  readonly name: string;
  readonly selfClosing: boolean;
  readonly namespace: string | undefined;
  readonly localName: string;
  readonly attributes: ReadonlyArray<Attribute>;
  readonly language: string | undefined;
  readonly children: Array<XmlElement>;
  /** Character data and CDATA directly inside the element, in order. */
  readonly text: Array<string>;
  /** Array items are read when each rdf:li closes, so the tree does not retain a node for every item. */
  arrayItems?: Array<XmpValue>;
  arrayInvalid?: boolean;
  /** Whether a comment, processing instruction or CDATA section lies directly inside the element. */
  markup?: boolean;
  readonly span: { start: number; end: number };
  endTagStart: number;
}

class UnreadableError extends Error {
  readonly reason: XmpUnreadableReason;

  constructor(reason: XmpUnreadableReason) {
    super(reason);
    this.name = 'UnreadableError';
    this.reason = reason;
  }
}

const splitName = (name: string): readonly [string, string] => {
  const colon = name.indexOf(':');
  if (name === '' || colon === 0 || colon === name.length - 1 || (colon !== -1 && name.includes(':', colon + 1))) {
    throw new UnreadableError('not-well-formed');
  }
  return colon === -1 ? ['', name] : [name.slice(0, colon), name.slice(colon + 1)];
};

/** A namespace name, one object per distinct name in a packet, so that names are compared by identity rather than by their text. */
interface Namespace {
  readonly uri: string;
}

const XML: Namespace = { uri: XML_NAMESPACE };
const XMLNS: Namespace = { uri: XMLNS_NAMESPACE };

/** The namespaces an element declares, and the scope of its parent, so that an element shares its ancestors' declarations instead of copying them; the tokenizer bounds the chain at the element depth. */
interface Scope {
  readonly declared: ReadonlyMap<string, Namespace>;
  readonly parent: Scope | undefined;
}

const EMPTY_SCOPE: Scope = { declared: new Map(), parent: undefined };

const intern = (namespaces: Map<string, Namespace>, uri: string): Namespace => {
  const known = namespaces.get(uri);
  if (known !== undefined) {
    return known;
  }
  const namespace = { uri };
  namespaces.set(uri, namespace);
  return namespace;
};

// Namespaces in XML 1.0, 3 and 6: xmlns and xmlns:p attributes declare namespaces for the element and its content; xml is bound to its fixed URI.
const declarations = (attributes: ReadonlyArray<XmlAttribute>, scope: Scope, namespaces: Map<string, Namespace>, work: WorkBudget | undefined): Scope => {
  const declared = attributes.filter(attribute => attribute.name === 'xmlns' || attribute.name.startsWith('xmlns:'));
  if (declared.length === 0) {
    return scope;
  }
  const next = new Map<string, Namespace>();
  for (const attribute of declared) {
    const prefix = attribute.name === 'xmlns' ? '' : attribute.name.slice(6);
    if (
      prefix === 'xmlns' ||
      (prefix === 'xml') !== (attribute.value === XML_NAMESPACE) ||
      attribute.value === XMLNS_NAMESPACE ||
      (prefix !== '' && prefix.includes(':'))
    ) {
      throw new UnreadableError('not-well-formed');
    }
    // Namespaces in XML 1.0, 3, Namespace constraint No Prefix Undeclaring: "In a namespace declaration for a prefix (i.e., where the NSAttName is a PrefixedAttName), the attribute value MUST NOT be empty."
    if (attribute.name !== 'xmlns' && attribute.value === '') {
      throw new UnreadableError('not-well-formed');
    }
    next.set(prefix, intern(namespaces, attribute.value));
  }
  work?.charge(next.size);
  return { declared: next, parent: scope };
};

const lookup = (prefix: string, scope: Scope): Namespace | undefined => {
  for (let current: Scope | undefined = scope; current !== undefined; current = current.parent) {
    const namespace = current.declared.get(prefix);
    if (namespace !== undefined) {
      return namespace;
    }
  }
  return undefined;
};

const resolve = (prefix: string, scope: Scope, isAttribute: boolean): Namespace | undefined => {
  if (prefix === 'xml') {
    return XML;
  }
  if (prefix === 'xmlns') {
    return XMLNS;
  }
  // Namespaces in XML 1.0, 6.2: an unprefixed attribute is in no namespace, whatever the default namespace.
  if (prefix === '' && isAttribute) {
    return undefined;
  }
  const namespace = lookup(prefix, scope);
  if (namespace === undefined && prefix !== '') {
    throw new UnreadableError('unbound-prefix');
  }
  return namespace?.uri === '' ? undefined : namespace;
};

// What an element's node in the tree is charged besides its token: the 315 bytes a node without attributes held on Node 26, and what the packet read from it holds.
const ELEMENT_BYTES = 384;

interface OpenElement {
  readonly element: XmlElement;
  readonly scope: Scope;
}

// Namespaces in XML 1.0, 6.3, Namespace constraint Attributes Unique: it "is equivalent to requiring that no element have two attributes with the same expanded name". The namespace is compared by identity, so the check does not read its name.
const requireUniqueNames = (names: ReadonlyArray<{ readonly namespace: Namespace | undefined; readonly localName: string }>): void => {
  const seen = new Map<Namespace | undefined, Set<string>>();
  for (const { namespace, localName } of names) {
    const localNames = seen.get(namespace) ?? new Set<string>();
    if (localNames.has(localName)) {
      throw new UnreadableError('not-well-formed');
    }
    localNames.add(localName);
    seen.set(namespace, localNames);
  }
};

const openElement = (
  token: Extract<XmlToken, { kind: 'start' }>,
  parent: OpenElement | undefined,
  namespaces: Map<string, Namespace>,
  work: WorkBudget | undefined,
): OpenElement => {
  work?.charge(ELEMENT_BYTES);
  const scope = declarations(token.attributes, parent?.scope ?? EMPTY_SCOPE, namespaces, work);
  const [prefix, localName] = splitName(token.name);
  const names = token.attributes.map(attribute => {
    const [attributePrefix, attributeLocal] = splitName(attribute.name);
    return { attribute, namespace: resolve(attributePrefix, scope, true), localName: attributeLocal };
  });
  if (names.length > 1) {
    requireUniqueNames(names);
  }
  const attributes = names.map(({ attribute, namespace, localName: attributeLocal }) => ({
    ...attribute,
    namespace: namespace?.uri,
    localName: attributeLocal,
  }));
  const lang = attributes.find(attribute => attribute.namespace === XML_NAMESPACE && attribute.localName === 'lang');
  const element: XmlElement = {
    name: token.name,
    selfClosing: token.selfClosing,
    namespace: resolve(prefix, scope, false)?.uri,
    localName,
    attributes,
    language: lang === undefined ? parent?.element.language : lang.value,
    children: [],
    text: [],
    span: { start: token.span.start, end: token.span.end },
    endTagStart: token.span.end,
  };
  parent?.element.children.push(element);
  return { element, scope };
};

const isDeclaration = (attribute: Attribute): boolean => attribute.namespace === XMLNS_NAMESPACE || attribute.name === 'xmlns';
const language = (value: string | undefined): string | undefined => (value === '' ? undefined : value);

const isRdf = (element: XmlElement, localName: string): boolean => element.namespace === RDF_NAMESPACE && element.localName === localName;
const isBlank = (element: XmlElement): boolean => element.text.every(text => /^[ \t\r\n]*$/u.test(text));

// Frozen, since every opaque value a read returns is this one object.
const OPAQUE: XmpValue = Object.freeze({ kind: 'opaque' });

// XMP Part 1 7.7: an array is an rdf:Alt, rdf:Seq or rdf:Bag whose items are rdf:li elements.
const arrayValue = (element: XmlElement): XmpValue => {
  const [array] = element.children;
  if (array === undefined || element.children.length !== 1 || array.attributes.some(attribute => !isDeclaration(attribute))) {
    return OPAQUE;
  }
  const type = array.localName;
  if (array.namespace !== RDF_NAMESPACE || (type !== 'Alt' && type !== 'Seq' && type !== 'Bag') || !isBlank(array) || array.arrayInvalid === true) {
    return OPAQUE;
  }
  return { kind: 'array', type, items: array.arrayItems ?? [] };
};

const isLanguage = (attribute: Attribute): boolean => attribute.namespace === XML_NAMESPACE && attribute.localName === 'lang';

// A field written as an attribute: one in a namespace other than RDF's and XML's (XMP Part 1 7.9.2.2), not a namespace declaration.
const isFieldAttribute = (attribute: Attribute): boolean =>
  attribute.namespace !== undefined && attribute.namespace !== RDF_NAMESPACE && attribute.namespace !== XML_NAMESPACE && !isDeclaration(attribute);

// The structure whose fields are `attributes` and the child elements of `holder`, or opaque when one of them is not a field or its value is not read.
// A field element in the RDF namespace, such as the rdf:value of a qualified value (XMP Part 1 7.8), is not a field.
const structValue = (holder: XmlElement, attributes: ReadonlyArray<Attribute>, structLanguage: string | undefined): XmpValue => {
  const fields: Array<XmpStructField> = [];
  for (const attribute of attributes) {
    if (!isFieldAttribute(attribute)) {
      return OPAQUE;
    }
    fields.push({
      namespace: attribute.namespace ?? '',
      localName: attribute.localName,
      value: { kind: 'text', text: attribute.value, language: language(holder.language) },
    });
  }
  for (const child of holder.children) {
    const value = child.namespace === undefined || child.namespace === RDF_NAMESPACE ? OPAQUE : elementValue(child);
    if (value.kind === 'opaque') {
      return OPAQUE;
    }
    fields.push({ namespace: child.namespace ?? '', localName: child.localName, value });
  }
  return { kind: 'struct', fields, language: structLanguage };
};

// XMP Part 1 7.5: a simple value is the element content, "only character data, entity references, character references, and CDATA sections", and "The element content for an XMP property with a URI simple value shall be empty. The value shall be provided as the value of an rdf:resource attribute".
// XMP Part 1 7.6: a structure is a nested rdf:Description holding its fields as elements or attributes, or the property element itself with rdf:parseType="Resource" holding them as elements (RDF/XML Syntax 2.11), or an empty property element holding them as attributes (RDF/XML Syntax 2.12).
// XMP Part 1 7.7: an array is an rdf:Alt, rdf:Seq or rdf:Bag held by an element with no attribute other than xml:lang.
// A qualified value (XMP Part 1 7.8), another parseType, nested elements in any other form, or other attributes make the value opaque here.
const elementValue = (element: XmlElement): XmpValue => {
  const [child] = element.children;
  const others = element.attributes.filter(attribute => !isDeclaration(attribute) && !isLanguage(attribute));
  const [first] = others;
  const resourceForm = others.length === 1 && first?.namespace === RDF_NAMESPACE && first.localName === 'parseType' && first.value === 'Resource';
  const itsLanguage = language(element.language);
  if (resourceForm) {
    return isBlank(element) ? structValue(element, [], itsLanguage) : OPAQUE;
  }
  if (element.children.length > 0) {
    if (!isBlank(element) || others.length > 0) {
      return OPAQUE;
    }
    if (child !== undefined && element.children.length === 1 && isRdf(child, 'Description')) {
      return isBlank(child)
        ? structValue(
            child,
            child.attributes.filter(attribute => !isDeclaration(attribute) && !isLanguage(attribute)),
            itsLanguage,
          )
        : OPAQUE;
    }
    return arrayValue(element);
  }
  if (first === undefined) {
    return { kind: 'text', text: element.text.join(''), language: itsLanguage };
  }
  if (element.text.join('') !== '') {
    return OPAQUE;
  }
  if (others.length === 1 && first.namespace === RDF_NAMESPACE && first.localName === 'resource') {
    return { kind: 'uri', uri: first.value };
  }
  return structValue(element, others, itsLanguage);
};

// A top-level property element holding one rdf:Alt, rdf:Seq or rdf:Bag is an array whatever other attributes it carries, which is how the metadata mapping reads and rewrites it.
const propertyValue = (element: XmlElement): XmpValue => {
  const [child] = element.children;
  if (child !== undefined && element.children.length === 1 && child.namespace === RDF_NAMESPACE && ['Alt', 'Seq', 'Bag'].includes(child.localName)) {
    return isBlank(element) ? arrayValue(element) : OPAQUE;
  }
  return elementValue(element);
};

// XMP Part 1 7.7: the items of an rdf:Alt, rdf:Seq or rdf:Bag are rdf:li elements, each holding a value of any kind; an item that is not rdf:li, or whose value is not read, leaves the array unread.
const collectArrayItem = (parent: XmlElement | undefined, item: XmlElement): void => {
  if (parent?.namespace !== RDF_NAMESPACE || !['Alt', 'Seq', 'Bag'].includes(parent.localName)) {
    return;
  }
  parent.children.pop();
  const value = item.namespace === RDF_NAMESPACE && item.localName === 'li' ? elementValue(item) : OPAQUE;
  if (value.kind === 'opaque') {
    parent.arrayInvalid = true;
    return;
  }
  parent.arrayItems ??= [];
  parent.arrayItems.push(value);
};

interface BuiltTree {
  readonly rdfs: ReadonlyArray<XmlElement>;
  readonly instructions: ReadonlyArray<string>;
  readonly packetEnd: () => number | undefined;
  readonly accept: (token: XmlToken) => void;
}

// Builds the element tree as tokens arrive; the tokenizer has already bounded the depth.
const createTreeBuilder = (work: WorkBudget | undefined): BuiltTree => {
  const rdfs: Array<XmlElement> = [];
  const instructions: Array<string> = [];
  let packetEnd: number | undefined;
  const stack: Array<OpenElement> = [];
  const namespaces = new Map([
    [XML_NAMESPACE, XML],
    [XMLNS_NAMESPACE, XMLNS],
  ]);
  const accept = (token: XmlToken): void => {
    const parent = stack.at(-1);
    if (token.kind === 'start') {
      const open = openElement(token, parent, namespaces, work);
      if (open.element.namespace === RDF_NAMESPACE && open.element.localName === 'RDF') {
        rdfs.push(open.element);
      }
      if (token.selfClosing) {
        collectArrayItem(parent?.element, open.element);
      } else {
        stack.push(open);
      }
    } else if (token.kind === 'end' && parent !== undefined) {
      parent.element.span.end = token.span.end;
      parent.element.endTagStart = token.span.start;
      stack.pop();
      collectArrayItem(stack.at(-1)?.element, parent.element);
    } else if ((token.kind === 'text' || token.kind === 'cdata') && parent !== undefined) {
      parent.element.text.push(token.text);
      parent.element.markup ||= token.kind === 'cdata';
    } else if (token.kind === 'comment' || token.kind === 'pi') {
      if (parent !== undefined) {
        parent.element.markup = true;
      }
      if (token.kind === 'pi' && token.target === 'xpacket') {
        instructions.push(token.content);
        if (token.content.startsWith('end=')) {
          packetEnd = token.span.end;
        }
      }
    }
  };
  return { rdfs, instructions, packetEnd: () => packetEnd, accept };
};

interface Subjects {
  readonly values: Array<string>;
  unprefixed: boolean;
}

// An attribute of an rdf:Description that is neither a property, a namespace declaration, an xml: attribute nor its about attribute, such as rdf:ID or rdf:nodeID.
// xml:id is one too: xml:lang, xml:base and xml:space describe the content, but xml:id names the element itself, as an ID other documents can link to (xml:id Version 1.0).
const isOtherAttribute = (attribute: Attribute): boolean => {
  if (attribute.namespace === XML_NAMESPACE) {
    return attribute.localName === 'id';
  }
  if (isDeclaration(attribute)) {
    return false;
  }
  return (attribute.namespace === undefined || attribute.namespace === RDF_NAMESPACE) && attribute.localName !== 'about';
};

const descriptionProperties = (description: XmlElement, subjects: Subjects): Array<Omit<ReadProperty, 'span'>> => {
  const properties: Array<Omit<ReadProperty, 'span'>> = [];
  for (const attribute of description.attributes) {
    if (isDeclaration(attribute) || attribute.namespace === XML_NAMESPACE) {
      continue;
    }
    if (attribute.namespace === undefined) {
      // XMP Part 1 7.4 recommends tolerating early XMP; packets written before 2003 carry about without the rdf prefix.
      if (attribute.localName === 'about') {
        subjects.values.push(attribute.value);
        subjects.unprefixed = true;
      }
      continue;
    }
    if (attribute.namespace === RDF_NAMESPACE) {
      if (attribute.localName === 'about') {
        subjects.values.push(attribute.value);
      }
      continue;
    }
    // XMP Part 1 7.9.2.2: a simple unqualified property may be an attribute of the rdf:Description element.
    properties.push({
      namespace: attribute.namespace,
      localName: attribute.localName,
      form: 'attribute',
      textSpan: attribute.span,
      value: { kind: 'text', text: attribute.value, language: language(description.language) },
    });
  }
  for (const child of description.children) {
    properties.push({ namespace: child.namespace ?? '', localName: child.localName, form: 'element', textSpan: child.span, value: propertyValue(child) });
  }
  return properties;
};

const codePointBytes = (code: number, encoding: XmlEncoding): number => {
  if (encoding === 'utf-32be' || encoding === 'utf-32le') {
    return 4;
  }
  if (encoding === 'utf-16be' || encoding === 'utf-16le') {
    return code > 0xff_ff ? 4 : 2;
  }
  if (code < 0x80) {
    return 1;
  }
  if (code < 0x8_00) {
    return 2;
  }
  return code > 0xff_ff ? 4 : 3;
};

// Byte offsets of text offsets, in one pass over the text; every offset given lies between code points, since the text decoded without error.
const byteOffsets = (text: string, encoding: XmlEncoding, offsets: ReadonlyArray<number>): ReadonlyMap<number, number> => {
  const sorted = [...new Set(offsets)].toSorted((left, right) => left - right);
  const result = new Map<number, number>();
  let bytes = 0;
  let index = 0;
  for (const offset of sorted) {
    while (index < offset) {
      const code = text.codePointAt(index) ?? 0;
      bytes += codePointBytes(code, encoding);
      index += code > 0xff_ff ? 2 : 1;
    }
    result.set(offset, bytes);
  }
  return result;
};

const wrapper = (instructions: ReadonlyArray<string>): XmpPacket['wrapper'] => {
  const end = instructions.map(content => /^end=(["'])([rw])\1/u.exec(content)?.[2]).find(value => value !== undefined);
  return { begin: instructions.some(content => content.startsWith('begin=')), end: end === 'r' || end === 'w' ? end : undefined };
};

// XMP Part 1 7.3.2 ends a wrapped packet at its trailer and XMP Part 3 1.6.1 embeds one packet in a metadata stream, so after the trailer only padding is expected: XML white space (XML 1.0 2.3) or the NUL bytes some writers pad with.
const isPadding = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a || code === 0x00;

// The text offset of the first character after the trailer that is not padding, or undefined when there is none.
const trailingData = (text: string, from: number): number | undefined => {
  for (let index = from; index < text.length; index++) {
    if (!isPadding(text.charCodeAt(index))) {
      return index;
    }
  }
  return undefined;
};

// The longest name a finding's detail shows, in UTF-16 code units.
const SHOWN_NAME = 256;

// The namespace and local name as one text, cut to SHOWN_NAME code units with an ellipsis after the cut and never inside a surrogate pair; only the part shown is copied, so a long namespace costs no more per finding than a short one.
const shownName = (namespace: string, localName: string): string => {
  if (namespace.length + localName.length <= SHOWN_NAME) {
    return `${namespace}${localName}`;
  }
  const kept = namespace.length >= SHOWN_NAME ? namespace.slice(0, SHOWN_NAME) : `${namespace}${localName.slice(0, SHOWN_NAME - namespace.length)}`;
  const last = kept.charCodeAt(kept.length - 1);
  return `${last >= 0xd8_00 && last <= 0xdb_ff ? kept.slice(0, -1) : kept}…`;
};

const findingsOf = (encoding: XmlEncoding, subjects: Subjects, properties: ReadonlyArray<ReadProperty>, work: WorkBudget | undefined): Array<XmpFinding> => {
  const findings: Array<XmpFinding> = [];
  // XMP Part 3 1.6.1: "The XMP must be encoded as UTF-8".
  if (encoding !== 'utf8') {
    findings.push({ code: 'xmp-not-utf8', detail: `the packet is encoded as ${encoding}` });
  }
  if (subjects.unprefixed) {
    findings.push({ code: 'rdf-about-unprefixed', detail: 'an rdf:Description has an about attribute without the rdf prefix' });
  }
  const distinct = new Set(subjects.values.filter(value => value !== ''));
  if (distinct.size > 1) {
    findings.push({ code: 'rdf-about-mismatch', detail: `the rdf:Description elements name ${String(distinct.size)} different subjects` });
  }
  // Keyed by the namespace and then the local name, so that a long namespace name is hashed once per namespace rather than once per property.
  const counts = new Map<string, Map<string, number>>();
  for (const { namespace, localName } of properties) {
    let byName = counts.get(namespace);
    if (byName === undefined) {
      // One namespace object per name makes every property in it carry the same string, whose hash the engine computes once.
      work?.charge(namespace.length);
      byName = new Map<string, number>();
      counts.set(namespace, byName);
    }
    work?.charge(localName.length);
    const count = (byName.get(localName) ?? 0) + 1;
    byName.set(localName, count);
    if (count === 2) {
      findings.push({ code: 'duplicate-property', detail: `${shownName(namespace, localName)} occurs more than once` });
    }
  }
  return findings;
};

const readTree = (text: string, encoding: XmlEncoding, tree: BuiltTree, work: WorkBudget | undefined): ReadPacket => {
  const { rdfs } = tree;
  // XMP Part 1 7.4: "A single XMP packet shall be serialized using a single rdf:RDF XML element"; 7.3.3: x:xmpmeta or other elements may surround it.
  const [rdf] = rdfs;
  if (rdf === undefined) {
    throw new UnreadableError('no-rdf');
  }
  if (rdfs.length > 1) {
    throw new UnreadableError('multiple-rdf');
  }
  // XMP Part 1 7.4: "The rdf:RDF element content shall consist of only zero or more rdf:Description elements."
  if (!isBlank(rdf) || rdf.children.some(child => !isRdf(child, 'Description'))) {
    throw new UnreadableError('not-xmp');
  }
  const subjects: Subjects = { values: [], unprefixed: false };
  const perDescription = rdf.children.map(description => {
    const named = subjects.values.length;
    const properties = descriptionProperties(description, subjects);
    return { properties, about: subjects.values.slice(named).find(value => value !== '') ?? '' };
  });
  const found = perDescription.flatMap(({ properties }) => properties);
  const descriptions = rdf.children.map((description, index) => ({
    textSpan: { start: description.span.start, end: description.span.end },
    properties: perDescription[index]?.properties.length ?? 0,
    about: perDescription[index]?.about ?? '',
    bare: isBlank(description) && description.markup !== true && description.attributes.every(attribute => !isOtherAttribute(attribute)),
  }));
  const offsets = byteOffsets(
    text,
    encoding,
    found.flatMap(property => [property.textSpan.start, property.textSpan.end]),
  );
  const properties: Array<ReadProperty> = [];
  for (const { namespace, localName, form, textSpan, value } of found) {
    properties.push({ namespace, localName, form, textSpan, value, span: { start: offsets.get(textSpan.start) ?? 0, end: offsets.get(textSpan.end) ?? 0 } });
  }
  const packetEnd = tree.packetEnd();
  const findings = findingsOf(encoding, subjects, properties, work);
  const trailing = packetEnd === undefined ? undefined : trailingData(text, packetEnd);
  if (trailing !== undefined) {
    findings.push({
      code: 'extra-xmp-packet',
      detail: `data other than white space or NUL padding follows the packet trailer, at byte ${String(byteOffsets(text, encoding, [trailing]).get(trailing) ?? 0)}`,
    });
  }
  return {
    encoding,
    wrapper: wrapper(tree.instructions),
    subject: subjects.values.find(value => value !== '') ?? '',
    properties,
    findings,
    text,
    packetEnd,
    descriptions,
    rdfEnd: rdf.selfClosing ? rdf.span.end - 2 : rdf.endTagStart,
    rdfEmptyTag: rdf.selfClosing ? rdf.name : undefined,
    rdfLanguage: rdf.language,
  };
};

/**
 * Reads an XMP packet (XMP Part 1 7): the xpacket wrapper if present, the one rdf:RDF element, inside x:xmpmeta or not, and the top-level properties of its rdf:Description elements with their spans.
 * Values that are not simple text, a URI, an array or a structure (XMP Part 1 7.5–7.7), or that hold such a value, are reported as opaque and never interpreted.
 * `work`, when given, is charged the packet's bytes before they are decoded, what `visitXml` charges for its tokens and attributes, ELEMENT_BYTES for each element before its node is built, one step for each namespace binding stored in a scope and one for each character of a key hashed to find duplicate properties.
 */
export const parseXmp = (bytes: Uint8Array, maxTokens: number = DEFAULT_XML_LIMITS.maxTokens, work?: WorkBudget): ReadXmp => {
  work?.charge(bytes.length);
  const decoded = decodeXml(bytes);
  if (!decoded.ok) {
    return { ok: false, reason: decoded.reason };
  }
  try {
    const tree = createTreeBuilder(work);
    const scanned = visitXml(
      decoded.text,
      token => {
        tree.accept(token);
      },
      { ...DEFAULT_XML_LIMITS, maxTokens },
      work,
    );
    if (!scanned.ok) {
      return { ok: false, reason: scanned.reason };
    }
    return { ok: true, packet: readTree(decoded.text, decoded.encoding, tree, work) };
  } catch (error: unknown) {
    if (error instanceof UnreadableError) {
      return { ok: false, reason: error.reason };
    }
    throw error;
  }
};

const publicProperty = ({ namespace, localName, form, span, value }: ReadProperty): XmpProperty => ({ namespace, localName, form, span, value });

/**
 * Reads one XMP packet from its bytes (XMP Part 1, 7): UTF-8, UTF-16 or UTF-32 by its byte-order mark, UTF-32 without one by the encoding of the first "<" and UTF-16 without one by that of a leading "<?", the xpacket wrapper if present, the one rdf:RDF element, inside x:xmpmeta or not, and the top-level properties of its rdf:Description elements, each with its span in `bytes`.
 * Values that are not simple text, a URI, an array or a structure (XMP Part 1 7.5–7.7), or that hold such a value, are reported as opaque and never interpreted, and no DOCTYPE or entity other than the five XML predefines is read.
 * A packet that is not XMP is returned with the reason; the work is linear in the length of `bytes`.
 * @throws ResourceLimitError with reason `max-xmp-bytes` past `maxXmpBytes` bytes, before decoding any, `max-xmp-tokens` past `maxXmpTokens` tokens, `xmp-depth` past 64 nested elements with start and end tags (an empty-element tag has no content and may sit one level deeper), or `xmp-attributes` past 256 attributes on one element.
 * @throws InvalidArgumentError when `maxXmpTokens` is not a positive safe integer, or `maxXmpBytes` is not one of at most 536,870,888.
 */
export const readXmp = (bytes: Uint8Array, options: ReadXmpOptions = {}): XmpReadResult => {
  const maxTokens = xmpTokenLimit(options);
  const maxBytes = xmpByteLimit(options);
  if (bytes.length > maxBytes) {
    throw new ResourceLimitError('max-xmp-bytes', `the XMP packet has more than maxXmpBytes (${String(maxBytes)}) bytes`);
  }
  const read = parseXmp(bytes, maxTokens);
  if (read.ok) {
    const { encoding, wrapper: packetWrapper, subject, properties, findings } = read.packet;
    return { ok: true, packet: { encoding, wrapper: packetWrapper, subject, properties: properties.map(publicProperty), findings } };
  }
  switch (read.reason) {
    case 'too-many-tokens':
      throw new ResourceLimitError('max-xmp-tokens', `the XMP packet has more than maxXmpTokens (${String(maxTokens)}) XML tokens`);
    case 'too-deep':
      throw new ResourceLimitError('xmp-depth', `the XMP packet nests more than ${String(DEFAULT_XML_LIMITS.maxDepth)} elements with start and end tags`);
    case 'too-many-attributes':
      throw new ResourceLimitError('xmp-attributes', `an element of the XMP packet has more than ${String(DEFAULT_XML_LIMITS.maxAttributes)} attributes`);
    default:
      return { ok: false, reason: read.reason };
  }
};
