import { QuotaPeriod, QuotaScope } from '@bge/database';
import type { QuotaKind, QuotaResource, QuotaResourceDefinition, QuotaUnit } from '@bge/quota';
import { QUOTA_KINDS, QUOTA_RESOURCES, QUOTA_UNITS } from '@bge/quota';
import { ApiProperty } from '@nestjs/swagger';

/** What a client needs to offer a quota on one resource, and to show its limit (#1922). */
export class QuotaResourceDto {
  @ApiProperty({ enum: QUOTA_RESOURCES, description: 'The quota resource, as `GET /quotas` and a refusal name it' })
  resource!: QuotaResource;

  @ApiProperty({
    enum: QuotaScope,
    enumName: 'QuotaScope',
    isArray: true,
    description: 'The scopes a quota on it can be set at. Any other is refused with 400.',
  })
  scopes!: QuotaScope[];

  @ApiProperty({ enum: QUOTA_UNITS, description: 'What the limit is a number of' })
  unit!: QuotaUnit;

  @ApiProperty({
    enum: QUOTA_KINDS,
    description:
      '`Total` limits how much exists, so deleting some makes room. `Rolling` limits how much is made over a period ' +
      'looking back from now, so room comes back with time.',
  })
  kind!: QuotaKind;

  @ApiProperty({
    enum: QuotaPeriod,
    enumName: 'QuotaPeriod',
    isArray: true,
    description: 'The periods a rolling quota can count over, shortest first. Empty for a total, which takes none.',
  })
  periods!: QuotaPeriod[];

  @ApiProperty({
    enum: QuotaPeriod,
    enumName: 'QuotaPeriod',
    nullable: true,
    description: 'The period a rolling quota gets when it is set without one. Null for a total.',
  })
  defaultPeriod!: QuotaPeriod | null;

  @ApiProperty({ description: 'False while nothing can measure it yet: a quota on it can be set, but limits nothing' })
  enforced!: boolean;
}

export class QuotaResourcesDto {
  @ApiProperty({ type: [QuotaResourceDto] })
  resources!: QuotaResourceDto[];
}

export function toQuotaResourceDto(definition: QuotaResourceDefinition): QuotaResourceDto {
  return {
    resource: definition.key,
    scopes: [...definition.applicableScopes],
    unit: definition.unit,
    kind: definition.kind,
    periods: definition.kind === 'Rolling' ? Object.values(QuotaPeriod) : [],
    defaultPeriod: definition.defaultPeriod,
    enforced: definition.usage !== undefined,
  };
}
