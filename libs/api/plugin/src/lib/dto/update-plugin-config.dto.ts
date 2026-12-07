import { i18nValidationMessage } from '@bge/i18n';
import { PLUGIN_SECRET_ISSUE_KEYWORDS } from '@bge/plugin';
import { TransformAsSent } from '@bge/shared';
import { PLUGIN_SECRET_MAX_LENGTH } from '@boardgamesempire/plugin-manifest';
import { ApiPropertyOptional } from '@nestjs/swagger';
import type { ValidationArguments, ValidationOptions, ValidatorConstraintInterface } from 'class-validator';
import { IsObject, isObject, registerDecorator, ValidateBy, ValidateIf, ValidatorConstraint } from 'class-validator';

/**
 * The keywords a refused sent secret's issue carries, as Swagger's text lists
 * them (#581): every secret keyword but `secret-required`, which judges what
 * a unit holds rather than what was sent. Built from the runtime's list, so a
 * keyword it gains is documented here too.
 */
export const SENT_SECRET_ISSUE_KEYWORDS_TEXT = ((keywords: readonly string[]): string =>
  `${keywords.slice(0, -1).join(', ')} or ${keywords[keywords.length - 1]}`)(
  PLUGIN_SECRET_ISSUE_KEYWORDS.filter((keyword) => keyword !== 'secret-required'),
);

/** Swagger's description of a sent secrets map, shared by every body that takes one (#581). */
export const PLUGIN_SECRETS_BODY_DESCRIPTION =
  'Plugin secrets by name, for the names the settings part declares: a string sets one (a non-empty string of at ' +
  `most ${PLUGIN_SECRET_MAX_LENGTH} characters), null clears it, and a name left out is unchanged. A secret the ` +
  'part declares required can be replaced but not cleared. A value is stored encrypted and never returned; ' +
  'responses list each declared secret with whether it is set and since when. A 422 names each refused secret ' +
  'in issues[] by the path secrets.<name>, with the keyword ' +
  `${SENT_SECRET_ISSUE_KEYWORDS_TEXT}.`;

/** A settings write that sends nothing to write is refused: one of `config` and `secrets` must be sent (#581). */
@ValidatorConstraint({ name: 'configOrSecretsSent', async: false })
class ConfigOrSecretsSentConstraint implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    const dto = args.object;

    return dto instanceof UpdatePluginConfigDto && (dto.config !== undefined || dto.secrets !== undefined);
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
 * `config.server`, `config.household` or `config.user` (#228), happens in the
 * runtime service, not here, so a document's issues and the secrets' come
 * back in one 422.
 */
export class UpdatePluginConfigDto {
  @ApiPropertyOptional({
    description:
      "The full settings document for the addressed scope, validated against the plugin manifest's settings part " +
      'for it: config.server, config.household or config.user. Left out, the document is unchanged. Send config, ' +
      'secrets or both.',
    type: 'object',
    additionalProperties: true,
  })
  // ValidateIf, not @IsOptional: @IsOptional also lets null through, and the
  // service treats "sent" as `!== undefined`, so only absence skips.
  @TransformAsSent()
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
  @TransformAsSent()
  @ValidateIf((dto: UpdatePluginConfigDto) => dto.secrets !== undefined || dto.config === undefined)
  @IsObjectWhenSent({ message: i18nValidationMessage('validation.isObject') })
  @ConfigOrSecretsSent()
  secrets?: Readonly<Record<string, unknown>>;
}
