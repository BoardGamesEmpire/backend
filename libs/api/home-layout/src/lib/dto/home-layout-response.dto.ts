import { ApiProperty } from '@nestjs/swagger';
import type { HomeLayoutEntry } from '../home-layout-entries';
import type { HomeLayoutView } from '../home-layout.view';

/** A home layout as the API returns it (#1830). */
export class HomeLayoutViewDto implements HomeLayoutView {
  @ApiProperty({
    description: 'The home sections in order, each `{ id, hidden, settings? }`, as they were saved.',
    type: 'array',
    items: {
      type: 'object',
      required: ['id', 'hidden'],
      properties: {
        id: { type: 'string', example: 'core.upcoming_events' },
        hidden: { type: 'boolean', example: false },
        settings: { type: 'object', additionalProperties: true },
      },
    },
  })
  entries!: HomeLayoutEntry[];

  @ApiProperty({ description: 'When the layout was last saved.', format: 'date-time' })
  updatedAt!: string;

  @ApiProperty({ description: 'Send this back as `baseVersion` with the next write.', type: 'integer', example: 3 })
  version!: number;
}

/** `GET /users/me/home-layout` (#1830). */
export class OwnHomeLayoutResponseDto {
  @ApiProperty({
    description:
      'The default home layout, or null when no server admin has designed one and the app’s built-in order applies.',
    type: HomeLayoutViewDto,
    nullable: true,
  })
  default!: HomeLayoutViewDto | null;

  @ApiProperty({
    description: 'The caller’s own home layout, or null when they follow the default.',
    type: HomeLayoutViewDto,
    nullable: true,
  })
  layout!: HomeLayoutViewDto | null;
}

/** `PUT /users/me/home-layout` (#1830). */
export class PutOwnHomeLayoutResponseDto {
  @ApiProperty({ type: HomeLayoutViewDto })
  layout!: HomeLayoutViewDto;
}

/** `GET /home-layout/default` (#1830). */
export class DefaultHomeLayoutResponseDto {
  @ApiProperty({
    description:
      'The default home layout, or null when no server admin has designed one and the app’s built-in order applies.',
    type: HomeLayoutViewDto,
    nullable: true,
  })
  default!: HomeLayoutViewDto | null;
}

/** `PUT /home-layout/default` (#1830). */
export class PutDefaultHomeLayoutResponseDto {
  @ApiProperty({ type: HomeLayoutViewDto })
  default!: HomeLayoutViewDto;
}
