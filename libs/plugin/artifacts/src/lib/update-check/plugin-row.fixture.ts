import type { Plugin } from '@bge/database';

/**
 * Applies a guarded `plugin.updateMany` to one stored row, for the update
 * check's specs (#1099): the write lands only when every condition it names
 * still holds, so a spec can change the row meanwhile and see what the check
 * leaves alone. A condition this can't read throws rather than passing.
 */
export const applyGuardedUpdate = (
  row: Plugin,
  { where, data }: { data: object; where: object },
): { count: number } => {
  const matched = Object.entries(where).every(([column, condition]) => holds(Reflect.get(row, column), condition));
  if (matched) {
    Object.assign(row, data);
  }

  return { count: matched ? 1 : 0 };
};

const holds = (stored: unknown, condition: unknown): boolean => {
  if (condition instanceof Date) {
    return stored instanceof Date && stored.getTime() === condition.getTime();
  }

  if (condition === null || typeof condition !== 'object') {
    return stored === condition;
  }

  if ('equals' in condition) {
    return JSON.stringify(stored) === JSON.stringify(condition.equals);
  }

  throw new Error(`The fixture can't read the condition ${JSON.stringify(condition)}`);
};
