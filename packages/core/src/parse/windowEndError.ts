/** Thrown when a token reaches the end of a window that is not the end of the source: ByteSource.parseAt then parses once more over the source's segments, or refuses the parse when it has reached the processed bytes left or a read of the source has left fewer than it read. */
export class WindowEndError extends Error {
  constructor() {
    super('the window ends before the token does');
    this.name = 'WindowEndError';
  }
}
