import type { PluginServerSettings } from '@boardgamesempire/plugin-manifest';
import { missingSecretIssues } from './missing-secret-issues';

describe('missingSecretIssues (#581)', () => {
  const part: PluginServerSettings = {
    schema: {},
    secrets: [
      { name: 'apiKey', label: { en: 'API key' }, required: true },
      { name: 'webhookUrl', label: { en: 'Webhook URL' }, required: false },
      { name: 'token', label: { en: 'Token' }, required: true },
    ],
  };

  it('names each required secret not held, at secrets.<name>, in the order the part declares them', () => {
    expect(missingSecretIssues('acme.demo-sink', part, { secrets: new Set() })).toEqual([
      {
        path: 'secrets.apiKey',
        keyword: 'secret-required',
        message: "Secret 'apiKey' of plugin 'acme.demo-sink' is required and isn't set",
        params: { name: 'apiKey' },
      },
      {
        path: 'secrets.token',
        keyword: 'secret-required',
        message: "Secret 'token' of plugin 'acme.demo-sink' is required and isn't set",
        params: { name: 'token' },
      },
    ]);
  });

  it('a secret no part declares counts for nothing (#581)', () => {
    // A held name the part doesn't declare cures nothing, and an optional
    // secret is never missing.
    expect(missingSecretIssues('acme.demo-sink', part, { secrets: new Set(['retired', 'webhookUrl']) })).toHaveLength(
      2,
    );
    expect(missingSecretIssues('acme.demo-sink', part, { secrets: new Set(['apiKey', 'token']) })).toEqual([]);
  });

  it('finds nothing missing in a part the manifest leaves out', () => {
    expect(missingSecretIssues('acme.demo-sink', undefined, { secrets: new Set() })).toEqual([]);
  });
});
