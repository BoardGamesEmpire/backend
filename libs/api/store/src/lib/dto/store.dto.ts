import { ApiProperty } from '@nestjs/swagger';

/**
 * A store as every reader sees it (#933). It leaves out the fixed key a
 * seeded store carries: that is how the server finds its own stores, not
 * something a client may rely on. It leaves out who added the store too.
 */
export class StoreDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The client request id the add was sent with, or null for a seeded store and one added without it. A ' +
      'client whose add lost its answer finds the store it made by it.',
  })
  clientRequestId!: string | null;

  @ApiProperty({ description: 'The store id' })
  id!: string;

  @ApiProperty({ description: 'The store name, such as `Steam`. No two stores share a name, whatever its case.' })
  name!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When a server admin retired the store, in ISO 8601, or null while it can be chosen. A retired store can ' +
      'no longer be newly chosen for a copy.',
  })
  retiredAt!: Date | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The store’s website, an https address, or null when it has none. The server never fetches it.',
    example: 'https://store.steampowered.com/',
  })
  siteUrl!: string | null;
}

/** The stores `GET /stores` answers. */
export class ListStoresResponseDto {
  @ApiProperty({ type: () => [StoreDto], description: 'The stores, A to Z by name, ignoring case.' })
  stores!: StoreDto[];
}

/** The body every store write answers: the store as it now stands (#933). */
export class StoreResponseDto {
  @ApiProperty({ type: () => StoreDto })
  store!: StoreDto;
}
