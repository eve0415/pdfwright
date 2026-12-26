import { InvalidArgumentError } from '@pdfwright/core';
import { md5, allocateBytes } from '@pdfwright/core/codec';

const NAMESPACE = new Uint8Array([0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0, 0xc0, 0x4f, 0xd4, 0x30, 0xc8]);
const encoder = new TextEncoder();

/** Computes UUIDv3 in network byte order, with version and variant bits set per RFC 9562, 5.3. */
export const uuidV3 = (namespace: Uint8Array, name: Uint8Array): string => {
  if (namespace.length !== 16) {
    throw new InvalidArgumentError('UUID namespace must contain 16 bytes');
  }
  const input = allocateBytes(namespace.length + name.length, 'a UUID name');
  input.set(namespace);
  input.set(name, namespace.length);
  const digest = md5(input);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x30;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * Derives an artboard or raster identifier from its role, content digest and item path: the UUIDv3, in the DNS namespace, of the role's UTF-8 bytes, a zero byte, the content's MD5 digest, a zero byte and the path's UTF-8 bytes.
 * This derivation does not change between releases, so the same role, content and path always give the same identifier, as RFC 9562, 6.5 requires of name-based UUIDs from the same name in the same namespace.
 */
export const nameBasedUuid = (role: string, content: Uint8Array, path = ''): string => nameBasedUuidOfDigest(role, md5(content), path);

/** `nameBasedUuid` given the content's MD5 digest, so that identifiers of one content under several paths digest it once. */
export const nameBasedUuidOfDigest = (role: string, digest: Uint8Array, path = ''): string => {
  if (digest.length !== 16) {
    throw new InvalidArgumentError('an MD5 digest has 16 bytes');
  }
  const roleBytes = encoder.encode(role);
  const pathBytes = encoder.encode(path);
  const name = allocateBytes(roleBytes.length + 1 + 16 + 1 + pathBytes.length, 'a UUID name');
  name.set(roleBytes);
  name.set(digest, roleBytes.length + 1);
  name.set(pathBytes, roleBytes.length + 18);
  return uuidV3(NAMESPACE, name);
};
