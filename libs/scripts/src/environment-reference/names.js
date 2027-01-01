'use strict';
/**
 * Finds the variables `.env.example` and `compose.yaml` name that the list
 * lacks (#2092). It scans lines rather than parsing the YAML, so that an
 * anchored block outside `services`, or a default inside a default, can't be
 * walked past.
 */

/** `A=`, `#A=` and `# A=`: a commented-out line still offers the variable. */
const EXAMPLE_NAME = /^[ \t#]*([A-Z][A-Z0-9_]*)[ \t]*=/gm;

/**
 * `${A` and `$A`; `$$` is how Compose writes a dollar sign. One in a comment
 * counts: it offers the variable, as a commented-out line of `.env.example` does.
 */
const INTERPOLATED = /(?<![$])(?:\$\$)*\$\{?([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * An indented `A:` key, and `- A=` or a bare `- A` where a service lists its
 * environment; the bare one passes the host's value through.
 */
const SET =
  /^(?:[ \t]+([A-Z][A-Z0-9_]*)[ \t]*:(?=\s|$)|[ \t]*-[ \t]+["']?([A-Z][A-Z0-9_]*)(?:=|["']?[ \t]*(?:[ \t]#.*)?\r?$))/gm;

/**
 * Names that aren't the server's to list: the Postgres image's own variables,
 * `VERSION`, the Dockerfile's build argument, and a healthcheck's `- CMD`.
 */
const NOT_LISTED = /^(POSTGRES_.*|VERSION|CMD)$/;

/** Whether `name` is listed, as itself or as one provider's `OIDC_<ID>_` variable. */
function listedMatcher(listed) {
  const exact = new Set(listed);
  const patterns = listed
    .filter((name) => name.includes('<ID>'))
    .map((name) => new RegExp(`^${name.replace('<ID>', '[A-Z0-9_]+')}$`));

  return (name) => exact.has(name) || patterns.some((pattern) => pattern.test(name));
}

function namesIn(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => match[1] ?? match[2]);
}

/**
 * @param {{ envExample: string, compose: string, listed: string[] }} files
 *   the two files' text, and every name the list declares
 * @returns {string[]}
 */
function unlistedNames({ envExample, compose, listed }) {
  const isListed = listedMatcher(listed);
  const found = [
    ['.env.example', namesIn(envExample, EXAMPLE_NAME)],
    [
      'compose.yaml',
      [...namesIn(compose, INTERPOLATED), ...namesIn(compose, SET).filter((name) => !NOT_LISTED.test(name))],
    ],
  ];

  return found.flatMap(([file, names]) =>
    [...new Set(names)]
      .filter((name) => !isListed(name))
      .sort()
      .map((name) => `${name}: is in ${file} but not in the list`),
  );
}

module.exports = { unlistedNames };
