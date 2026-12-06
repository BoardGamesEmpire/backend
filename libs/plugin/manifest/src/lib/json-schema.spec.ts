import { PLUGIN_CATEGORIES, PLUGIN_MANIFEST_JSON_SCHEMA_ID, PLUGIN_SLUG_PATTERN } from './constants.js';
import { buildPluginManifestJsonSchema, renderPluginManifestJsonSchemaArtifact } from './json-schema.js';

interface JsonSchemaObjectShape {
  readonly $id?: string;
  readonly $schema?: string;
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchemaObjectShape;

  readonly properties?: Record<
    string,
    { readonly enum?: readonly string[]; readonly pattern?: string } & JsonSchemaObjectShape
  >;

  readonly required?: readonly string[];
  readonly type?: string;
}

describe('buildPluginManifestJsonSchema', () => {
  const schema = buildPluginManifestJsonSchema() as JsonSchemaObjectShape;

  it('stamps the published $id and 2020-12 dialect', () => {
    expect(schema.$id).toBe(PLUGIN_MANIFEST_JSON_SCHEMA_ID);
    expect(schema.$schema).toContain('2020-12');
  });

  it('is a strict object schema with the manifest required keys', () => {
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(
      expect.arrayContaining([
        'slug',
        'version',
        'bgeCompat',
        'category',
        'scope',
        'permissions',
        'metadataSchemaVersion',
      ]),
    );
  });

  it('describes what an author writes: config and the secrets of each settings part may be left out (#581)', () => {
    const config = schema.properties?.['config'] as JsonSchemaObjectShape | undefined;
    const server = config?.properties?.['server'] as JsonSchemaObjectShape | undefined;

    expect(schema.required).not.toContain('config');
    expect(config?.additionalProperties).toBe(false);
    expect(config?.required ?? []).toEqual([]);
    expect(server?.required).toEqual(['schema']);
  });

  it('rejects unknown keys on every settings part and on a secret declaration (#581)', () => {
    const parts = schema.properties?.['config']?.properties;
    const server = parts?.['server'];
    const household = parts?.['household'];
    const user = parts?.['user'];

    expect(server?.additionalProperties).toBe(false);
    expect(household?.additionalProperties).toBe(false);
    expect(user?.additionalProperties).toBe(false);

    for (const part of [server, household, user]) {
      expect(part?.properties?.['secrets']?.items?.additionalProperties).toBe(false);
    }
  });

  it('preserves structural rules in the artifact (no refinement loss): slug pattern and category enum survive', () => {
    expect(schema.properties?.['slug']?.pattern).toBe(PLUGIN_SLUG_PATTERN.source);
    expect(schema.properties?.['category']?.enum).toEqual([...PLUGIN_CATEGORIES]);
  });
});

describe('renderPluginManifestJsonSchemaArtifact', () => {
  it('round-trips to exactly the builder output — the emitted file IS the builder result', () => {
    expect(JSON.parse(renderPluginManifestJsonSchemaArtifact())).toEqual(buildPluginManifestJsonSchema());
  });

  it('is deterministic across calls with a stable serialization shape (2-space indent, trailing newline)', () => {
    const first = renderPluginManifestJsonSchemaArtifact();
    const second = renderPluginManifestJsonSchemaArtifact();

    expect(first).toBe(second);
    expect(first.startsWith('{\n  "')).toBe(true);
    expect(first.endsWith('}\n')).toBe(true);
  });
});
