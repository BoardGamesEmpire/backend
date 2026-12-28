import { parseUpdateCheckAnswer } from './update-check-answer.js';

const SHA = 'a'.repeat(64);

const rawRelease = (latestVersion = '1.3.0', extra: Record<string, unknown> = {}) => ({
  latestVersion,
  tarballUrl: 'https://plugin.example.com/bge/my-plugin/my-plugin-1.3.0.tgz',
  sha256: SHA,
  ...extra,
});

const release = (version = '1.3.0') => ({
  version,
  tarballUrl: 'https://plugin.example.com/bge/my-plugin/my-plugin-1.3.0.tgz',
  sha256: SHA,
});

describe('parseUpdateCheckAnswer (#1099)', () => {
  it("parses the single-release form of #84's example", () => {
    const answer = rawRelease('1.3.0', {
      channel: 'stable',
      releaseNotes: 'Fixed authentication race condition.',
      securityAdvisory: null,
      minBgeVersion: '0.2.0',
      maxBgeVersion: null,
    });

    expect(parseUpdateCheckAnswer(answer)).toEqual({
      kind: 'parsed',
      releases: { stable: { ...release(), releaseNotes: 'Fixed authentication race condition.' } },
      skipped: [],
    });
  });

  it('parses a map keyed by channel, giving both releases (#1099)', () => {
    const result = parseUpdateCheckAnswer({
      stable: rawRelease('1.3.0', { channel: 'stable' }),
      beta: rawRelease('1.4.0-beta.1'),
    });

    expect(result).toEqual({
      kind: 'parsed',
      releases: { stable: release('1.3.0'), beta: release('1.4.0-beta.1') },
      skipped: [],
    });
  });

  it('keeps the readable releases of a map and reports the rest (#1099)', () => {
    const result = parseUpdateCheckAnswer({
      stable: rawRelease(),
      nightly: rawRelease('9.9.9'),
      beta: rawRelease('v1.3.0'),
      dev: rawRelease('1.5.0', { channel: 'stable' }),
    });

    expect(result).toEqual({
      kind: 'parsed',
      releases: { stable: release() },
      skipped: [
        { channel: 'nightly', reason: 'unknown-channel' },
        { channel: 'beta', reason: 'version-not-canonical' },
        { channel: 'dev', reason: 'malformed' },
      ],
    });
  });

  it('skips a map value that is not a release (#1099)', () => {
    const result = parseUpdateCheckAnswer({ stable: rawRelease(), beta: 'soon', dev: { latestVersion: '2.0.0' } });

    expect(result).toMatchObject({
      kind: 'parsed',
      skipped: [
        { channel: 'beta', reason: 'malformed' },
        { channel: 'dev', reason: 'malformed' },
      ],
    });
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['a list', []],
    ['a list of releases', [rawRelease('1.3.0', { channel: 'stable' })]],
    ['a page of HTML', '<html>'],
    ['an empty object', {}],
    ["a captive portal's answer", { error: 'login' }],
    ['a single release on an unknown channel', rawRelease('1.3.0', { channel: 'nightly' })],
    ['a single release with no channel', rawRelease()],
    ['a single release with a version that is not canonical', rawRelease('v1.3.0', { channel: 'stable' })],
    ['a single release with no link', { latestVersion: '1.3.0', channel: 'stable', sha256: SHA }],
    ['a map whose only release is skipped', { stable: rawRelease('v1.3.0') }],
  ])('reads %s as malformed, never as up to date (#1099)', (_name, body) => {
    expect(parseUpdateCheckAnswer(body)).toEqual({ kind: 'malformed', issues: [expect.any(String)] });
  });

  it('takes the answer as one release when it names its own latestVersion (#1099)', () => {
    const answer = rawRelease('1.3.0', { channel: 'beta', stable: rawRelease('9.0.0') });

    expect(parseUpdateCheckAnswer(answer)).toMatchObject({ releases: { beta: release() } });
  });

  it("applies the registry release's text rules (#1099)", () => {
    const answer = rawRelease('1.3.0', { channel: 'stable', securityAdvisory: `a\u0000${'x'.repeat(3_000)}` });
    const result = parseUpdateCheckAnswer(answer);

    expect(result.kind === 'parsed' && result.releases.stable?.securityAdvisory).toBe(`a${'x'.repeat(1_999)}`);
  });
});
