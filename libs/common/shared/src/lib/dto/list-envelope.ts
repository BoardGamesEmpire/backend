import type { Type as NestType } from '@nestjs/common';
import { applyDecorators } from '@nestjs/common';
import { ApiExtraModels, ApiResponse, getSchemaPath } from '@nestjs/swagger';

// The list-envelope builders behind `ApiPaginatedEnvelope` and
// `ApiCursorPaginatedEnvelope`. Internal to `@bge/shared`: `dto/index.ts` does
// not re-export this file, so only the public wrappers reach the package
// (#1597).

/** What a list envelope's route may say about its response. */
export interface ListEnvelopeOptions {
  description?: string;

  /** The model of one row, for a list whose rows are modelled (#1608). */
  model?: NestType<unknown>;

  status?: number;
}

/**
 * OpenAPI schema for a list envelope: the rows under `resourceKey` as an array,
 * and `pagination` as a real `$ref` to `metaModel`. The rows are a `$ref` to
 * `rowModel` (#1608), or objects with an unspecified shape when they are not
 * modelled. The offset envelope and the cursor envelope are both built here
 * (#1597).
 */
export function listEnvelopeSchema(resourceKey: string, metaModel: NestType<unknown>, rowModel?: NestType<unknown>) {
  return {
    type: 'object' as const,
    required: [resourceKey, 'pagination'],
    properties: {
      [resourceKey]: {
        type: 'array' as const,
        items: rowModel ? { $ref: getSchemaPath(rowModel) } : { type: 'object' as const, additionalProperties: true },
      },
      pagination: { $ref: getSchemaPath(metaModel) },
    },
  };
}

/**
 * The 200 response for a list envelope: {@link listEnvelopeSchema} plus the
 * `＠ApiExtraModels` registration of the models that schema references.
 *
 * The two exist as one decorator because they are one decision and the failure
 * mode of splitting them is silent. The schema emits a `$ref` to each model,
 * and a `$ref` resolves only if something else in the document
 * registers that model; nothing checks the pairing. Forget the registration
 * and the build passes, the server runs, and the OpenAPI document ships a
 * dangling pointer that breaks client generation — the one reader who would
 * have noticed. Applying both here makes the omission unrepresentable.
 */
export function ApiListEnvelope(
  resourceKey: string,
  metaModel: NestType<unknown>,
  { status = 200, description = `Paginated ${resourceKey}`, model }: ListEnvelopeOptions = {},
): MethodDecorator & ClassDecorator {
  return applyDecorators(
    ApiExtraModels(metaModel, ...(model ? [model] : [])),
    ApiResponse({ status, description, schema: listEnvelopeSchema(resourceKey, metaModel, model) }),
  );
}
