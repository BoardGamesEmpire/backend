import { i18nValidationMessage } from '@bge/i18n';
import { PLUGIN_SECRET_MAX_LENGTH } from '@boardgamesempire/plugin-manifest';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import type { ValidationArguments, ValidationOptions, ValidatorConstraintInterface } from 'class-validator';
import { IsObject, isObject, registerDecorator, ValidateBy, ValidateIf, ValidatorConstraint } from 'class-validator';

/** Swagger's description of a sent secrets map, shared by every body that takes one (#581). */
export const PLUGIN_SECRETS_BODY_DESCRIPTION =
  'Plugin secrets by name, for the names the settings part declares: a string sets one (a non-empty string of at ' +
  `most ${PLUGIN_SECRET_MAX_LENGTH} characters), null clears it, and a name left out is unchanged. A value is ` +
  'stored encrypted and never returned; responses list each declared secret with whether it is set and since ' +
  'when. A 422 names each refused secret in issues[] by the path secrets.<name>, with the keyword ' +
  'secret-undeclared, secret-not-string, secret-empty or secret-too-long.';

/**
 * Hands a body property to the service exactly as the request's JSON parsed
 * it (#581). The global pipe's class-transformer pass silently drops any key
 * named after an `Object.prototype` method (`toString`, `valueOf`,
 * `hasOwnProperty`, ...) at any depth of a Record-typed property, so a stored
 * settings document could differ from the one sent, and a secrets body
 * `{ toString: 'x' }` would turn into `{}` and be accepted instead of refused
 * as undeclared.
 *
 * Nest's own pipe strips `constructor`, `__proto__` and `prototype` from every
 * body before any DTO runs, and this cannot undo that (accepted, #581).
 *
 * The value is read from the untransformed body and assigned whole to the
 * property, never copied key by key, so an own `__proto__` key stays a plain
 * data key of the parsed object and nothing sets a prototype.
 */
export function AsSent(): PropertyDecorator {
  return Transform(({ key, obj }: { key: string; obj: Record<string, unknown> }) => obj[key], { toClassOnly: true });
}

/** A settings write that sends nothing to write is refused: one of `config` and `secrets` must be sent (#581). */
@ValidatorConstraint({ name: 'configOrSecretsSent', async: false })
class ConfigOrSecretsSentConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- class-validator types the validated object as `object`; this constraint is registered on UpdatePluginConfigDto alone (#581)
    const dto = args.object as UpdatePluginConfigDto;

    return dto.config !== undefined || dto.secrets !== undefined;
  }
}

/** Refuses a settings write that sends neither a document nor secrets (#581). */
function ConfigOrSecretsSent(validationOptions?: ValidationOptions): PropertyDecorator {
  return (object: object, propertyName: string | symbol): void => {
    registerDecorator({
      name: 'configOrSecretsSent',
      target: object.constructor,
      propertyName: propertyName.toString(),
      options: { message: i18nValidationMessage('validation.configOrSecretsSent'), ...validationOptions },
      validator: ConfigOrSecretsSentConstraint,
    });
  };
}

/**
 * An object when sent. Absence passes: whether anything was sent at all is
 * `ConfigOrSecretsSent`'s to judge, so a body with neither draws that one
 * message, not a second "must be an object" beside it (#581).
 */
function IsObjectWhenSent(validationOptions?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isObject',
      validator: { validate: (value: unknown): boolean => value === undefined || isObject(value) },
    },
    validationOptions,
  );
}

/**
 * A settings write (#581): the document, the plugin secrets, or both, for the
 * addressed scope.
 *
 * The document's shape is manifest-defined, so it rides under one declared
 * `config` property: the global pipe's `forbidNonWhitelisted` strips
 * undeclared TOP-LEVEL properties, and nesting keeps it from stripping the
 * plugin's own keys. `secrets` is nested for the same reason. Semantic
 * validation, against the manifest's settings part for the addressed scope,
 * `config.server` or `config.household`, happens in the runtime service, not
 * here, so a document's issues and the secrets' come back in one 422.
 */
export class UpdatePluginConfigDto {
  @ApiPropertyOptional({
    description:
      "The full settings document for the addressed scope, validated against the plugin manifest's settings part " +
      'for it: config.server or config.household. Left out, the document is unchanged. Send config, secrets or both.',
    type: 'object',
    additionalProperties: true,
  })
  // ValidateIf, not @IsOptional: @IsOptional also lets null through, and the
  // service treats "sent" as `!== undefined`, so only absence skips.
  @AsSent()
  @ValidateIf((dto: UpdatePluginConfigDto) => dto.config !== undefined)
  @IsObject({ message: i18nValidationMessage('validation.isObject') })
  config?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: `${PLUGIN_SECRETS_BODY_DESCRIPTION} Send config, secrets or both.`,
    type: 'object',
    additionalProperties: { type: 'string', nullable: true },
  })
  // Judged when sent, and when config is not either, so a body with neither
  // is refused here. The values are left to the service, which names each
  // refused secret in the 422's issues.
  @AsSent()
  @ValidateIf((dto: UpdatePluginConfigDto) => dto.secrets !== undefined || dto.config === undefined)
  @IsObjectWhenSent({ message: i18nValidationMessage('validation.isObject') })
  @ConfigOrSecretsSent()
  secrets?: Readonly<Record<string, unknown>>;
}
