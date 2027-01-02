import { EncryptionService } from '@bge/services';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { PluginConfigSchemaService } from './plugin-config-schema.service';
import { isSameConfigDocument } from './same-config-document';

/**
 * A request body is `JSON.parse` output, where `__proto__` is an own key, and
 * a settings key may be named after an `Object.prototype` member (#581). The
 * judges of a settings write must neither throw on such a document, nor
 * assign it into a prototype, nor lose a key.
 */
describe('a settings write whose keys are named like Object.prototype members (#581)', () => {
  const sent = (): Record<string, unknown> =>
    JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"toString":1,"retries":2}',
    );

  const identity = { slug: 'acme.demo-sink', version: '1.0.0' };

  const expectNoPollution = (): void => {
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
  };

  it('judges such a document against the settings schema without throwing or polluting', () => {
    const service = new PluginConfigSchemaService();
    const schema = { type: 'object', properties: { retries: { type: 'number' } } };

    expect(service.validate({ ...identity, schema, config: sent() })).toEqual([]);
    expect(
      service.validate({ ...identity, schema, config: JSON.parse('{"__proto__":{"polluted":true},"retries":"x"}') }),
    ).toEqual([expect.objectContaining({ path: '/retries' })]);
    expectNoPollution();
  });

  it('compares such a document by its own keys, the same document being the same', () => {
    expect(isSameConfigDocument(sent(), sent())).toBe(true);
    expect(isSameConfigDocument(sent(), JSON.parse('{"retries":2}'))).toBe(false);
    expectNoPollution();
  });

  it('refuses a secret named like an Object.prototype member as undeclared, one issue each', () => {
    const secrets = new PluginSecretService(
      new EncryptionService({ get: () => 'the-servers-own-key' } as unknown as ConstructorParameters<
        typeof EncryptionService
      >[0]),
    );

    const issues = secrets.validateChanges(
      'acme.demo-sink',
      [{ name: 'apiKey', label: 'API key', required: false }],
      JSON.parse('{"constructor":"x","__proto__":"y","toString":null,"hasOwnProperty":"z","apiKey":"k"}'),
    );

    expect(issues.map((issue) => issue.path).sort()).toEqual([
      'secrets.__proto__',
      'secrets.constructor',
      'secrets.hasOwnProperty',
      'secrets.toString',
    ]);
    expect(issues.every((issue) => issue.keyword === 'secret-undeclared')).toBe(true);
    expectNoPollution();
  });
});
