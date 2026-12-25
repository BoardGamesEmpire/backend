/**
 * Something that was thrown, named by its class, code and reason only, for a
 * log line. Never its message: an outbound failure's quotes the whole link,
 * query token and all, and a redirect's quotes its target too. A code and a
 * reason are fixed words (a DNS failure reads differently from a policy block).
 */
export const describeThrown = (value: unknown): string => {
  if (!(value instanceof Error)) {
    return 'a non-error value';
  }

  const code = 'code' in value ? value.code : undefined;
  const reason = 'reason' in value ? value.reason : undefined;
  const details = [
    typeof code === 'string' ? `code ${code}` : null,
    typeof reason === 'string' ? `reason ${reason}` : null,
  ].filter((detail) => detail !== null);

  return details.length > 0 ? `${value.name} (${details.join(', ')})` : value.name;
};

/** `cause` and what caused it, each as `describeThrown` names it. */
export const describeCause = (cause: unknown): string => {
  const inner = cause instanceof Error && cause.cause !== undefined ? `, caused by ${describeThrown(cause.cause)}` : '';

  return `${describeThrown(cause)}${inner}`;
};
