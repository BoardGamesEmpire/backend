import { isAnalyticsSink, readAnalyticsSink } from './analytics-sink.js';

describe('isAnalyticsSink (#49)', () => {
  const deliver = async (): Promise<void> => undefined;

  it.each([
    ['a null policy address', { deliver, recipientPrivacyPolicyUrl: null }],
    ['an https policy address', { deliver, recipientPrivacyPolicyUrl: 'https://example.test/privacy' }],
  ])('accepts a sink with %s', (_case, value) => {
    expect(isAnalyticsSink(value)).toBe(true);
  });

  it('accepts a sink whose members live on its prototype', () => {
    class Sink {
      get recipientPrivacyPolicyUrl(): string | null {
        return null;
      }

      async deliver(): Promise<void> {
        return undefined;
      }
    }

    expect(isAnalyticsSink(new Sink())).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'sink'],
    ['a function', Object.assign(() => undefined, { deliver, recipientPrivacyPolicyUrl: null })],
    ['a missing deliver', { recipientPrivacyPolicyUrl: null }],
    ['a deliver that is not a function', { deliver: 'yes', recipientPrivacyPolicyUrl: null }],
    ['a missing policy address', { deliver }],
    ['an undefined policy address', { deliver, recipientPrivacyPolicyUrl: undefined }],
    ['a policy address that is not a string', { deliver, recipientPrivacyPolicyUrl: 1 }],
    ['an http policy address', { deliver, recipientPrivacyPolicyUrl: 'http://x.test' }],
    ['a policy address that is not a URL', { deliver, recipientPrivacyPolicyUrl: 'not a url' }],
    ['a policy address with a user name', { deliver, recipientPrivacyPolicyUrl: 'https://someone@x.test' }],
    ['a policy address with a password', { deliver, recipientPrivacyPolicyUrl: 'https://:secret@x.test' }],
  ])('refuses %s', (_case, value) => {
    expect(isAnalyticsSink(value)).toBe(false);
  });

  it.each(['recipientPrivacyPolicyUrl', 'deliver'])('answers false, not throwing, when reading %s throws', (member) => {
    const value = Object.defineProperty({ deliver, recipientPrivacyPolicyUrl: null }, member, {
      get: () => {
        throw new Error('broken');
      },
    });

    expect(isAnalyticsSink(value)).toBe(false);
  });

  it('reads the policy address once, and answers with the one it checked', () => {
    let reads = 0;
    const value = {
      deliver,
      get recipientPrivacyPolicyUrl(): string {
        return reads++ === 0 ? 'https://example.test/privacy' : 'http://unchecked.test';
      },
    };

    expect(readAnalyticsSink(value)).toEqual({
      recipientPrivacyPolicyUrl: 'https://example.test/privacy',
      sink: value,
    });
    expect(reads).toBe(1);
  });

  it('reads nothing from a value that is no sink', () => {
    expect(readAnalyticsSink({ deliver })).toBeNull();
  });
});
