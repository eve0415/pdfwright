/**
 * Supplies predefined CMap files, which pdfwright does not bundle apart from Identity-H and Identity-V.
 * A caller loads the files it needs, such as Adobe's `cmap-resources` and `mapping-resources-pdf` repositories publish them, before it inspects a document; the call is synchronous because text extraction is.
 */
export interface CMapProvider {
  /**
   * The bytes of a predefined CMap file (ISO 32000-1:2008, Table 118) or of a registry–ordering–UCS2 map (9.10.2), or undefined when not available.
   * `name` is read from the document and is untrusted: a font's Encoding, a CMap's usecmap operator or UseCMap entry, or a registry and ordering from a CIDSystemInfo can give any name, such as one holding `/`, `..` or NUL, or one of 60,000 characters, so a provider that uses it as a path, a key or a lookup validates it first.
   */
  readonly cmap: (name: string) => Uint8Array | undefined;
}
