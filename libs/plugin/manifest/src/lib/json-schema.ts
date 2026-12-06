import { z } from 'zod';
import { PLUGIN_MANIFEST_JSON_SCHEMA_ID } from './constants.js';
import { pluginManifestSchema } from './manifest.schema.js';

/**
 * JSON Schema artifact for `manifest.json` (#59).
 *
 * Uses zod v4's native `z.toJSONSchema` instead of the `zod-to-json-schema`
 * package the amendment named — one dependency fewer and first-party
 * maintained. Because `manifest.schema.ts` is refinement-free by contract,
 * this export is a LOSSLESS projection of the structural rules; the semantic
 * pass is documented as intentionally out-of-band for schema consumers.
 * Published for plugin authors and embedded by `bge-plugin validate` (#84).
 */
export const buildPluginManifestJsonSchema = (): Record<string, unknown> => {
  // The input side: the artifact checks what an author writes, so a field the
  // validator defaults (`config`, a part's `secrets`) is optional in it, not
  // required as it is in the parsed output (#581).
  const schema = z.toJSONSchema(pluginManifestSchema, { target: 'draft-2020-12', io: 'input' });

  return {
    ...schema,
    $id: PLUGIN_MANIFEST_JSON_SCHEMA_ID,
    title: 'BGE Plugin Manifest',
    description:
      'Structural schema for a Board Games Empire plugin manifest. Semantic rules ' +
      '(permission namespacing, bgeCompat satisfaction, locale defaults, reason quality) ' +
      'are enforced server-side and by bge-plugin validate, not expressible in JSON Schema.',
  };
};

/**
 * Canonical on-disk serialization of the artifact: 2-space indent,
 * trailing newline, key order as built. The `emit-json-schema` Nx target
 * writes EXACTLY this string to `<lib>/dist-schema/plugin-manifest.v1.json`; the parity
 * spec asserts it round-trips to the builder output, so bin wrapper and
 * tests share one serialization path.
 */
export const renderPluginManifestJsonSchemaArtifact = (): string =>
  `${JSON.stringify(buildPluginManifestJsonSchema(), null, 2)}\n`;
