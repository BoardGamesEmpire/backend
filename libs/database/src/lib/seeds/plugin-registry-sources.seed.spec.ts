import type { Logger } from '@nestjs/common';
import type { PrismaClient } from '../client';
import { OFFICIAL_REGISTRY_SOURCE } from '../utils/plugin-registry.constants';
import { pluginRegistrySourcesSeed } from './plugin-registry-sources.seed';

function fakeClient() {
  const upsert = jest.fn().mockResolvedValue({});
  const client = { pluginRegistrySource: { upsert } } as unknown as PrismaClient;

  return { client, upsert };
}

const logger = { debug: jest.fn(), log: jest.fn(), warn: jest.fn() } as unknown as Logger;

describe('pluginRegistrySourcesSeed', () => {
  it('upserts the official registry with its name, index URL and official flag, on create and on update (#1097)', async () => {
    const { client, upsert } = fakeClient();

    await pluginRegistrySourcesSeed(client, logger);

    const fields = {
      indexUrl: OFFICIAL_REGISTRY_SOURCE.indexUrl,
      name: OFFICIAL_REGISTRY_SOURCE.name,
      official: true,
    };
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith({
      where: { slug: OFFICIAL_REGISTRY_SOURCE.slug },
      update: fields,
      create: { ...fields, slug: OFFICIAL_REGISTRY_SOURCE.slug },
    });
  });

  // The switch and the channel set are the server admin's, so a restart has to
  // leave them: an official registry that was switched off stays off (#1101).
  it('overwrites only the name, index URL and official flag of an existing row (#1101)', async () => {
    const { client, upsert } = fakeClient();

    await pluginRegistrySourcesSeed(client, logger);

    const [{ update }] = upsert.mock.calls[0];
    expect(Object.keys(update).sort()).toEqual(['indexUrl', 'name', 'official']);
  });

  it('writes none of the fetch bookkeeping, so a restart keeps what the last fetch recorded (#1097)', async () => {
    const { client, upsert } = fakeClient();

    await pluginRegistrySourcesSeed(client, logger);

    const [{ create, update }] = upsert.mock.calls[0];
    for (const key of ['lastFetchedAt', 'lastFetchError', 'registrySchemaVersion']) {
      expect(update).not.toHaveProperty(key);
      expect(create).not.toHaveProperty(key);
    }
  });

  it('names the official registry as the one with slug bge-official and the plugin-registry index URL (#1098)', () => {
    expect(OFFICIAL_REGISTRY_SOURCE).toEqual({
      indexUrl: 'https://raw.githubusercontent.com/BoardGamesEmpire/plugin-registry/master/registry/index.json',
      name: 'Board Games Empire official registry',
      slug: 'bge-official',
    });
  });
});
