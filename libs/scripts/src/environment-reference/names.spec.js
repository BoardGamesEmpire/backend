'use strict';
const { unlistedNames } = require('./names');

const names = (envExample, compose = '', listed = []) => unlistedNames({ envExample, compose, listed });

const inCompose = (name) => `${name}: is in compose.yaml but not in the list`;

describe('names in .env.example', () => {
  it.each(['A=1', '#A=1', '# A=1'])('finds %s in .env.example (#2092)', (line) => {
    expect(names(line)).toEqual(['A: is in .env.example but not in the list']);
  });

  it('ignores prose, and anything listed (#2092)', () => {
    expect(names('# DATABASE_URL (optional) names it\nA=1', '', ['A'])).toEqual([]);
  });

  it('reports each name once, in order (#2092)', () => {
    expect(names('B=1\n# A=1\nB=2')).toEqual([
      'A: is in .env.example but not in the list',
      'B: is in .env.example but not in the list',
    ]);
  });

  it('counts a provider example as its OIDC_<ID>_ entry (#2092)', () => {
    expect(names('# OIDC_AUTHENTIK_CLIENT_ID=x', '', ['OIDC_<ID>_CLIENT_ID'])).toEqual([]);
  });

  it('counts only the provider variable the entry names (#2092)', () => {
    expect(names('# OIDC_AUTHENTIK_CLIENT_SECRET=x', '', ['OIDC_<ID>_CLIENT_ID'])).toEqual([
      'OIDC_AUTHENTIK_CLIENT_SECRET: is in .env.example but not in the list',
    ]);
  });
});

describe('names in compose.yaml', () => {
  it("finds what compose.yaml interpolates and sets, but not the Postgres image's own (#2092)", () => {
    const compose = 'services:\n  api:\n    image: ${B:-x}\n    environment:\n      C: 1\n      POSTGRES_USER: bge\n';

    expect(names('', compose)).toEqual([inCompose('B'), inCompose('C')]);
  });

  it("finds a name inside another's default, and one in an anchored block outside services (#2092)", () => {
    const compose = 'x-env: &env\n  C: 1\nservices:\n  api:\n    environment:\n      A: ${A:-${B:-http://localhost}}\n';

    expect(names('', compose, ['A'])).toEqual([inCompose('B'), inCompose('C')]);
  });

  it("leaves out the Dockerfile's VERSION build argument, but not what fills it (#2092)", () => {
    const compose = 'x-build-args: &build-args\n  VERSION: ${BGE_BUILD_VERSION:-}\n';

    expect(names('', compose)).toEqual([inCompose('BGE_BUILD_VERSION')]);
  });

  it('finds an interpolation without braces, and not an escaped dollar (#2092)', () => {
    expect(names('', 'command: echo $A $$B $${C}\n')).toEqual([inCompose('A')]);
  });

  it('finds a variable set in a list, and leaves the rest of the list alone (#2092)', () => {
    const compose = "environment:\n  - A=1\n  - 'B=2'\ntest:\n  - CMD\n";

    expect(names('', compose)).toEqual([inCompose('A'), inCompose('B')]);
  });

  it('finds a variable a list passes through from the host, but not a healthcheck CMD (#2092)', () => {
    const compose = "environment:\n  - A\n  - 'B'\n  - C # from the host\ntest:\n  - CMD\n  - CMD-SHELL\n  - Ready\n";

    expect(names('', compose)).toEqual([inCompose('A'), inCompose('B'), inCompose('C')]);
  });

  it('finds an interpolation in a commented-out line (#2092)', () => {
    expect(names('', '  # LOG_LEVEL: ${A:-info}\n')).toEqual([inCompose('A')]);
  });

  it('ignores a commented-out key (#2092)', () => {
    expect(names('', '  # NOTE: this\n')).toEqual([]);
  });
});
