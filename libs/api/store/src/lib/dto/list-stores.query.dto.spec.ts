import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListStoresQueryDto } from './list-stores.query.dto';

describe('ListStoresQueryDto', () => {
  // The global ValidationPipe converts implicitly (apps/api/src/main.ts); a
  // transform spec without it passes vacuously (#933).
  const toDto = (plain: Record<string, unknown>): ListStoresQueryDto =>
    plainToInstance(ListStoresQueryDto, plain, { enableImplicitConversion: true });

  it('leaves includeRetired undefined when the parameter is absent (#933)', async () => {
    const dto = toDto({});

    expect(dto.includeRetired).toBeUndefined();
    expect(await validate(dto)).toHaveLength(0);
  });

  it('reads includeRetired=true as true and includeRetired=false as false, not as a truthy string (#933)', async () => {
    expect(toDto({ includeRetired: 'true' }).includeRetired).toBe(true);
    expect(toDto({ includeRetired: 'false' }).includeRetired).toBe(false);
    expect(await validate(toDto({ includeRetired: 'false' }))).toHaveLength(0);
  });
});
