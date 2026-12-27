/**
 * How long a play lasted, in minutes: the total of the lengths recorded for its
 * sittings, or null when none is (#2007).
 */
export function playDuration(sittings: readonly { durationMinutes: number | null }[]): number | null {
  const lengths = sittings.map(({ durationMinutes }) => durationMinutes).filter((length) => length !== null);

  return lengths.length === 0 ? null : lengths.reduce((total, length) => total + length, 0);
}
