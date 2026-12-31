'use strict';
const { plainVersion, stampedVersion } = require('./stamp');

const NOT_CANONICAL = ['v0.5.0', ' 0.5.0', '0.5.0 ', '=0.5.0', '0.5.0+25', '0.5', 'latest', '   '];

describe('stampedVersion (#2076)', () => {
  it.each([undefined, ''])('is the next patch, as a dev build, when the build was given no version: %j', (given) => {
    expect(stampedVersion({ packageVersion: '0.5.0', buildVersion: given })).toBe('0.5.1-dev');
  });

  it('counts the patch up as a number', () => {
    expect(stampedVersion({ packageVersion: '1.2.9', buildVersion: undefined })).toBe('1.2.10-dev');
  });

  it.each(['0.5.0', '0.5.1-edge.25', '1.0.0-rc.1'])('is the version the build was given: %s', (given) => {
    expect(stampedVersion({ packageVersion: '0.5.0', buildVersion: given })).toBe(given);
  });

  it.each(NOT_CANONICAL)('refuses a version the build was given that is not canonical semver: %j', (given) => {
    expect(() => stampedVersion({ packageVersion: '0.5.0', buildVersion: given })).toThrow(JSON.stringify(given));
  });

  it.each(['0.5.0-rc.1', '0.5', 'v0.5.0'])('refuses to count up from a package.json that says %s', (packageVersion) => {
    expect(() => stampedVersion({ packageVersion, buildVersion: undefined })).toThrow(packageVersion);
  });
});

describe('plainVersion (#2076)', () => {
  it("is package.json's own version", () => {
    expect(plainVersion('0.5.0')).toBe('0.5.0');
  });

  it.each(NOT_CANONICAL)('refuses one that is not canonical semver: %j', (packageVersion) => {
    expect(() => plainVersion(packageVersion)).toThrow(JSON.stringify(packageVersion));
  });
});
