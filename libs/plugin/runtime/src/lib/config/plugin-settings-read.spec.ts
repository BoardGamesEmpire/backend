import type { PluginServerSettings, PluginUnitSettings } from '@boardgamesempire/plugin-manifest';
import { settingsDocumentOf, settingsReadOf } from './plugin-settings-read';

const LOCALE = { defaultLocale: 'en', locale: 'en' };

const SCHEMA = { type: 'object', properties: { endpoint: { type: 'string' } } };

const serverPart: PluginServerSettings = {
  schema: SCHEMA,
  secrets: [
    { name: 'token', label: 'API token', description: 'Issued by the service', required: true },
    { name: 'region', label: { en: 'Region', de: 'Region (DE)' }, required: false },
  ],
};

describe('settingsDocumentOf (#581)', () => {
  it('answers the stored document when it is an object', () => {
    expect(settingsDocumentOf({ endpoint: 'https://example.test' })).toEqual({ endpoint: 'https://example.test' });
  });

  it.each([null, [], ['a'], 'text', 5, undefined])(
    'reads %p, which no writer stores, as an empty document (#581)',
    (stored) => {
      expect(settingsDocumentOf(stored)).toEqual({});
    },
  );
});

describe('settingsReadOf (#581)', () => {
  it("lists each declared secret in the part's order, localized, with its status (#581)", () => {
    const updatedAt = new Date('2026-12-05T10:00:00.000Z');

    const read = settingsReadOf(
      serverPart,
      { endpoint: 'https://example.test' },
      [
        { name: 'region', set: false, updatedAt: null },
        { name: 'token', set: true, updatedAt },
      ],
      { defaultLocale: 'en', locale: 'de' },
    );

    expect(read.config).toEqual({ endpoint: 'https://example.test' });
    expect(read.schema).toBe(SCHEMA);
    expect(read.secrets).toEqual([
      {
        name: 'token',
        label: expect.any(String),
        description: expect.any(String),
        required: true,
        set: true,
        updatedAt,
      },
      { name: 'region', label: 'Region (DE)', description: null, required: false, set: false, updatedAt: null },
    ]);
  });

  // A status is read in its own transaction, so a declaration it did not
  // list reads as unset rather than failing the whole read (#581).
  it('reads a declared secret the status does not list as not set (#581)', () => {
    const read = settingsReadOf(serverPart, {}, [], LOCALE);

    expect(read.secrets.map(({ name, set, updatedAt }) => ({ name, set, updatedAt }))).toEqual([
      { name: 'token', set: false, updatedAt: null },
      { name: 'region', set: false, updatedAt: null },
    ]);
  });

  it("carries a unit part's `required`, and a server part has none (#581)", () => {
    const unitPart: PluginUnitSettings = { required: true, schema: SCHEMA, secrets: [] };

    expect(settingsReadOf(unitPart, {}, [], LOCALE)).toEqual({
      config: {},
      required: true,
      schema: SCHEMA,
      secrets: [],
    });
    expect(settingsReadOf(serverPart, {}, [], LOCALE)).not.toHaveProperty('required');
    expect(settingsReadOf(unitPart, {}, [], LOCALE)).not.toHaveProperty('outboundHosts');
  });

  it('serves an empty document for a stored value that is not an object (#581)', () => {
    expect(settingsReadOf(serverPart, null, [], LOCALE).config).toEqual({});
  });
});
