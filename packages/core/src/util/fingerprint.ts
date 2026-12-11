/**
 * Fast, deterministic 64-bit-plus-length content fingerprint.
 *
 * Used by indexes that discard raw PHP text after parsing so unchanged files
 * still short-circuit as no-ops without retaining megabytes of source strings
 * in the extension host heap.
 */
export function contentFingerprint(source: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const len = source.length;
  for (let i = 0; i < len; i++) {
    const code = source.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + (i & 0xff)), 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}
