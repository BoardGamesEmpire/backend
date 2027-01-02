import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiProperty } from '@nestjs/swagger';
import { IsArray, IsInt, Min, ValidateIf } from 'class-validator';
import {
  HOME_LAYOUT_MAX_ENTRIES,
  HOME_SECTION_ID_MAX_LENGTH,
  HOME_SECTION_SETTINGS_MAX_BYTES,
} from '../home-layout.constants';

/**
 * `PUT /users/me/home-layout` and `PUT /home-layout/default` (#1830): the
 * whole layout, and the version it was made from.
 *
 * Both fields are read as sent. `entries` is only checked to be a list here:
 * `parseHomeLayoutEntries` checks each entry, so each problem gets its own
 * code, and no value is converted on the way, as the global pipe would read
 * `hidden: "false"` as true.
 */
export class PutHomeLayoutDto {
  @ApiProperty({
    description:
      'The home sections in order, each `{ id, hidden, settings? }`. An id is `core.<name>` for the app’s own ' +
      'home sections or `plugin.<plugin slug>.<key>` for a plugin’s, such as `plugin.alice.bgg-news.top-ten`, where ' +
      'a name or key is a lower-case letter then lower-case letters, digits, `_` or `-`, at most ' +
      `${HOME_SECTION_ID_MAX_LENGTH} characters in all. ` +
      `At most ${HOME_LAYOUT_MAX_ENTRIES} home sections, none twice, and at least one: remove the layout instead to ` +
      `follow the default, or, for the default itself, the app’s built-in order. \`hidden\` is a boolean. \`settings\`, if present, is an object of at most ` +
      `${HOME_SECTION_SETTINGS_MAX_BYTES} bytes as JSON with finite numbers, and comes back equal in value, not ` +
      'in text. A home section the server cannot vouch for, such as one from an uninstalled plugin, is kept.',
    type: 'array',
    items: {
      type: 'object',
      required: ['id', 'hidden'],
      properties: {
        id: { type: 'string', example: 'core.upcoming_events', maxLength: HOME_SECTION_ID_MAX_LENGTH },
        hidden: { type: 'boolean', example: false },
        settings: { type: 'object', additionalProperties: true },
      },
    },
    minItems: 1,
    maxItems: HOME_LAYOUT_MAX_ENTRIES,
  })
  // As sent: with implicit conversion on, class-transformer rebuilds each
  // object of an array property as an empty array (#1830).
  @TransformAsSent()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  entries!: unknown[];

  @ApiProperty({
    description:
      'The `version` of the layout this one was made from, as last read, or null when the client expects no ' +
      'layout. A layout at another version is refused with 409 `HOME_LAYOUT_CHANGED` and the current layout, ' +
      'unless its entries already equal these.',
    type: 'integer',
    nullable: true,
    minimum: 1,
    example: 3,
  })
  @TransformAsSent()
  @ValidateIf((_, value) => value !== null)
  @IsInt({ message: i18nValidationMessage('validation.isInt') })
  @Min(1, { message: i18nValidationMessage('validation.min') })
  baseVersion!: number | null;
}
