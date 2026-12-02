/**
 * Whether a value is an object that can be read by key: what every reader of a
 * driver payload checks before it reads one. Not on the package barrel; the
 * utilities here share it.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
