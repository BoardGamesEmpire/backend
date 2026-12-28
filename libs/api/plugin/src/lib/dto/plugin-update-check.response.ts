import { ApiProperty } from '@nestjs/swagger';
import { PluginUpdateCheckReadingDto } from './plugin-inventory.response';

/** The answer to "check now": what the check left, read as the inventory reads it (#1099). */
export class PluginUpdateCheckResponseDto {
  @ApiProperty({ description: 'Plain-language result of the check, localized' })
  message!: string;

  @ApiProperty({
    type: PluginUpdateCheckReadingDto,
    description: 'What the check left on the plugin. Its problems say which sources could not be fully read',
  })
  updateCheck!: PluginUpdateCheckReadingDto;
}
