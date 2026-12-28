import { PluginReleaseChannel } from '@bge/database';
import { i18nValidationMessage } from '@bge/i18n';
import { TransformAsSent } from '@bge/shared';
import { ApiProperty } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsEnum } from 'class-validator';

/**
 * The release channels a plugin accepts on top of the set that applies to it
 * (#1099). The field is required, and an empty list clears them.
 */
export class SetPluginReleaseChannelsDto {
  @ApiProperty({
    enum: PluginReleaseChannel,
    enumName: 'PluginReleaseChannel',
    isArray: true,
    description:
      "The release channels this plugin accepts beyond its registry's set, or beyond the server's when the " +
      'registry has none of its own or the plugin came from no registry. They count for this plugin in the ' +
      'registry it follows, for installing from an entry as well. An empty list adds none.',
  })
  // Read as sent: implicit conversion would wrap a lone string in a list.
  @TransformAsSent()
  @IsArray({ message: i18nValidationMessage('validation.isArray') })
  @ArrayUnique({ message: i18nValidationMessage('validation.arrayUnique') })
  @IsEnum(PluginReleaseChannel, { each: true, message: i18nValidationMessage('validation.each.isEnum') })
  extraReleaseChannels!: PluginReleaseChannel[];
}
