import { PluginExecutionPolicy, SEPARATE_PROCESS_CATEGORIES } from '@bge/plugin';
import { BGE_VERSION } from '@bge/version';
import { validatePluginManifest } from '@boardgamesempire/plugin-manifest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PLUGIN_DIR = join(__dirname, '..');

/** The parts of the plugin manifest these specs read. */
interface ManifestFile {
  readonly config: {
    readonly server: {
      readonly schema: unknown;
      readonly secrets: readonly { readonly name: string; readonly required: boolean }[];
    };
  };

  readonly network: unknown;
  readonly slug: string;
  readonly version: string;
}

const readJson = (name: string): ManifestFile => JSON.parse(readFileSync(join(PLUGIN_DIR, name), 'utf8'));

describe('the IGDB plugin manifest', () => {
  const manifest = readJson('manifest.json');

  it('passes the plugin manifest validator with no warnings (#1084)', () => {
    // The set the server itself validates with, so a warning it would raise at install shows here.
    const separateProcessCategories = new PluginExecutionPolicy(
      SEPARATE_PROCESS_CATEGORIES,
      process.versions.node,
    ).separateProcessManifestCategories();

    const result = validatePluginManifest(manifest, {
      bgeVersion: BGE_VERSION,
      defaultLocale: 'en',
      separateProcessCategories,
    });

    expect(result.warnings).toEqual([]);
  });

  it('names the slug data-gateway-igdb (#1084)', () => {
    expect(manifest.slug).toBe('data-gateway-igdb');
  });

  it('package.json and manifest.json give the same version (#1855)', () => {
    // Until #1855 makes the CLI check it: the bundle reads the manifest's, the artifact is named for it, and npm reads the other.
    expect(readJson('package.json').version).toBe(manifest.version);
  });

  it('declares api.igdb.com and id.twitch.tv as its only outbound domains (#1084)', () => {
    // IGDB answers queries, and Twitch's OAuth endpoint gives the token a query needs.
    expect(manifest.network).toEqual({ outboundDomains: ['api.igdb.com', 'id.twitch.tv'] });
  });

  it('asks for the Twitch client ID and secret as required secrets and no setting (#1084)', () => {
    expect(manifest.config.server.secrets.map((secret) => [secret.name, secret.required])).toEqual([
      ['clientId', true],
      ['clientSecret', true],
    ]);
    expect(manifest.config.server.schema).toEqual({ type: 'object' });
  });

  it('leaves the execution mode to the server, which runs a data-gateway plugin in its own process (#1084)', () => {
    expect(manifest).not.toHaveProperty('executionMode');
  });
});
