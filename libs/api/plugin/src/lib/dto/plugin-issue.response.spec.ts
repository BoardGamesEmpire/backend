import { PoliciesGuard } from '@bge/permissions';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import 'reflect-metadata';
import { HouseholdPluginsController } from '../household-plugins.controller';
import { PluginArtifactsController } from '../plugin-artifacts.controller';
import { PluginsController } from '../plugins.controller';
import { UserPluginsController } from '../user-plugins.controller';

const reference = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const answers = (name: string) => ({ content: { 'application/json': { schema: reference(name) } } });

describe("the plugin routes' issues and warnings in the OpenAPI document (#1173)", () => {
  let document: { components: { schemas: Record<string, unknown> }; paths: Record<string, unknown> };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [PluginsController, PluginArtifactsController, HouseholdPluginsController, UserPluginsController],
    })
      .useMocker(() => ({}))
      .overrideGuard(PoliciesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    document = JSON.parse(JSON.stringify(SwaggerModule.createDocument(app, new DocumentBuilder().build())));
    await app.close();
  });

  const params = {
    type: 'object',
    additionalProperties: {
      oneOf: [
        { type: 'string' },
        { type: 'number' },
        { type: 'boolean' },
        { type: 'array', items: { type: 'string' } },
      ],
    },
  };

  it.each([
    ['ManifestIssueDto', 'code'],
    ['ManifestWarningDto', 'code'],
    ['PluginSettingsIssueDto', 'keyword'],
  ])('%s has a %s, a path, a message and params, always', (name, kind) => {
    expect(document.components.schemas[name]).toMatchObject({
      properties: { [kind]: {}, path: { type: 'string' }, message: { type: 'string' }, params },
      required: expect.arrayContaining([kind, 'path', 'message', 'params']),
    });
  });

  // Their statuses answer other codes too, and a body that fails validation.
  it.each([
    ['PluginManifestRefusalDto', 'ManifestIssueDto'],
    ['PluginSettingsRefusalDto', 'PluginSettingsIssueDto'],
  ])('%s may list issues, each a %s', (name, issue) => {
    expect(document.components.schemas[name]).toMatchObject({
      properties: { issues: { type: 'array', items: reference(issue) } },
      required: ['message'],
    });
  });

  it.each([
    ['post', '/plugins/artifacts', 422],
    ['get', '/plugins/artifacts/{sha256}', 422],
    ['post', '/plugins/artifacts/{sha256}/advisory-check', 422],
    ['post', '/plugins/install', 422],
    ['post', '/plugins/{slug}/update/stage', 422],
    ['post', '/plugins/{slug}/update/approve', 422],
    ['get', '/plugins/{slug}/update/pending', 422],
  ])('%s %s documents the manifest refusal of its %i', (method, path, status) => {
    expect(document.paths[path]).toMatchObject({
      [method]: { responses: { [status]: answers('PluginManifestRefusalDto') } },
    });
  });

  it.each([
    ['patch', '/plugins/{slug}/settings', 422],
    ['post', '/households/{householdId}/plugins/{slug}/enable', 409],
    ['post', '/households/{householdId}/plugins/{slug}/enable', 422],
    ['patch', '/households/{householdId}/plugins/{slug}/settings', 422],
    ['post', '/users/me/plugins/{slug}/enable', 409],
    ['post', '/users/me/plugins/{slug}/enable', 422],
    ['patch', '/users/me/plugins/{slug}/settings', 422],
  ])('%s %s documents the settings refusal of its %i', (method, path, status) => {
    expect(document.paths[path]).toMatchObject({
      [method]: { responses: { [status]: answers('PluginSettingsRefusalDto') } },
    });
  });
});
