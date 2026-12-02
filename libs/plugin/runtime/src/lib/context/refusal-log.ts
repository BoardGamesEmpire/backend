/**
 * How many distinct refusals one plugin's context logs (#67). Past it, one
 * more line says the rest go unlogged, so a plugin trying a new host or event
 * name on every call can't grow the set without bound.
 */
export const MAX_LOGGED_REFUSALS = 50;

/**
 * Logs each distinct refusal of one plugin once (#67). Each refused outbound
 * request and emit is counted; the log keeps what the counts leave out (the
 * refused host or event name), and only once, so a plugin retrying in a tight
 * loop can't flood the server log.
 *
 * `key` names the refusal, its reason and its host or event name; `line` is
 * what gets logged the first time it's seen.
 */
export function createRefusalLog(
  slug: string,
  warn: (line: string) => void,
): (key: string, line: () => string) => void {
  const logged = new Set<string>();
  let capped = false;

  return (key, line) => {
    if (logged.has(key) || capped) {
      return;
    }

    if (logged.size >= MAX_LOGGED_REFUSALS) {
      capped = true;
      warn(
        `Plugin '${slug}' was refused ${MAX_LOGGED_REFUSALS} different ways; ` +
          'further refusals are counted in its activity but not logged',
      );
      return;
    }

    logged.add(key);
    warn(`${line()}; logged once`);
  };
}
