import { PoliciesGuard } from '@bge/permissions';
import { createTestingModuleWithDb } from '@bge/testing';
import type { OpenAPIObject } from '@nestjs/swagger';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { UserProfileController } from '../profile/user-profile.controller';
import { UserProfileService } from '../profile/user-profile.service';

const refTo = (name: string) => `#/components/schemas/${name}`;

/**
 * The profile routes as the generated document describes them (#1909). The
 * closed answer hangs off a `oneOf`, whose models the document only carries
 * when they are registered by hand.
 */
describe('the profile routes in the OpenAPI document', () => {
  let document: OpenAPIObject;

  beforeAll(async () => {
    const { module } = await createTestingModuleWithDb({
      controllers: [UserProfileController],
      overrideGuards: [PoliciesGuard],
      providers: [{ provide: UserProfileService, useValue: {} }],
    });
    const app = module.createNestApplication();
    await app.init();
    document = JSON.parse(JSON.stringify(SwaggerModule.createDocument(app, new DocumentBuilder().build())));
    await app.close();
  });

  const schema = (name: string) => {
    const found = document.components?.schemas?.[name];

    if (found === undefined || '$ref' in found) {
      throw new Error(`the document has no schema ${name}`);
    }

    return found;
  };

  const okSchema = (path: string) => {
    const ok = document.paths[path].get?.responses?.['200'];

    return ok && 'content' in ok ? ok.content?.['application/json'].schema : undefined;
  };

  it('answers any user’s profile as the open one or the closed one', () => {
    expect(okSchema('/users/{id}/profile')).toEqual({ $ref: refTo('ViewedProfileEnvelopeDto') });
    expect(schema('ViewedProfileEnvelopeDto').properties?.['profile']).toMatchObject({
      oneOf: [{ $ref: refTo('UserProfileResponseDto') }, { $ref: refTo('ClosedProfileResponseDto') }],
    });
  });

  it('answers the caller’s own as the open one alone', () => {
    expect(okSchema('/users/me/profile')).toEqual({ $ref: refTo('UserProfileEnvelopeDto') });
  });

  it('tells the two apart by `closed`, and gives the closed one nothing past the identity', () => {
    expect(schema('UserProfileResponseDto').properties?.['closed']).toMatchObject({ type: 'boolean', enum: [false] });

    const closed = schema('ClosedProfileResponseDto');
    expect(closed.properties?.['closed']).toMatchObject({ type: 'boolean', enum: [true] });
    expect(Object.keys(closed.properties ?? {}).sort()).toEqual(['closed', 'userId', 'username']);
    expect([...(closed.required ?? [])].sort()).toEqual(['closed', 'userId', 'username']);
  });
});
