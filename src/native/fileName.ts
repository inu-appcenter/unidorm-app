/**
 * Pure URL → filename derivation and sanitization for downloads. Kept
 * dependency-free (no react-native / blob-util imports) so it is unit-testable
 * on its own.
 */

const MAX_FILENAME_LENGTH = 180;

/** Remove path separators, traversal sequences, and control characters from a filename. */
export function sanitizeFileName(raw: string, fallback = 'download'): string {
  const withoutSeparators = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/(?:^|[\\/])\.{2,}(?:[\\/]|$)/g, '/')
    .replace(/^(\.{2,}[\\/])+/, '')
    .replace(/[\\/]+/g, '_')
    .replace(/^[._]+/, '')
    .trim();

  if (!withoutSeparators) return fallback;
  return withoutSeparators.slice(0, MAX_FILENAME_LENGTH);
}

/** Derive a safe download filename from a URL's last path segment. */
export function fileNameFromUrl(url: string, fallback = 'download'): string {
  try {
    const path = new URL(url).pathname;
    const rawLast = path.split('/').filter(Boolean).pop() ?? '';
    const decoded = decodeURIComponent(rawLast);
    return sanitizeFileName(decoded, fallback);
  } catch {
    return fallback;
  }
}
