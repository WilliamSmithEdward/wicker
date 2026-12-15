/**
 * Forces a string extracted by slicing a larger source file into its own
 * flat backing store so V8 does not keep the entire parent source string alive
 * via a SlicedString reference.
 *
 * V8 only constructs SlicedStrings for substrings of 13 or more code units.
 * Round-tripping through UTF-16LE bytes is lossless (including lone
 * surrogates) and breaks the parent reference without any runtime dependency.
 */
export function detachString(value: string): string {
  return value.length < 13 ? value : Buffer.from(value, 'utf16le').toString('utf16le');
}

/** Detaches an optional string value. */
export function detachOptionalString(value: string | undefined): string | undefined {
  return value === undefined ? undefined : detachString(value);
}
