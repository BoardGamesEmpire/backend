/**
 * A failure as a log line may name it: its name and code, never its message or
 * stack, which can quote the search text (#876).
 */
export function errorKind(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error;
  }

  const code =
    'code' in error && (typeof error.code === 'number' || typeof error.code === 'string') ? `, code ${error.code}` : '';

  return `${error.name}${code}`;
}
