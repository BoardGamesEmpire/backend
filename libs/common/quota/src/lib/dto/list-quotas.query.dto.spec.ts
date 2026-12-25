import { QuotaScope } from '@bge/database';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { QUOTA_RESOURCES } from '../constants/quota-resource';
import { ListQuotasQueryDto } from './list-quotas.query.dto';

/** Property names that produced at least one validation error for `query`. */
function invalidProps(query: Record<string, unknown>): string[] {
  return validateSync(plainToInstance(ListQuotasQueryDto, query)).map((error) => error.property);
}

/** The filters `GET /quotas` takes beside the shared page contract (#374). */
describe('ListQuotasQueryDto', () => {
  it('accepts no filter at all', () => {
    expect(invalidProps({})).toEqual([]);
  });

  it('accepts both filters beside a page and a limit', () => {
    expect(invalidProps({ page: '2', limit: '10', scope: QuotaScope.User, resource: 'storage_bytes' })).toEqual([]);
  });

  it.each(Object.values(QuotaScope))('accepts the scope %s', (scope) => {
    expect(invalidProps({ scope })).toEqual([]);
  });

  it.each(QUOTA_RESOURCES)('accepts the resource %s', (resource) => {
    expect(invalidProps({ resource })).toEqual([]);
  });

  // A repeated query parameter arrives as an array, even of known values.
  it.each([
    ['an unknown value', 'Nope'],
    ['the wrong case', 'server'],
    ['an empty value', ''],
    ['a repeated parameter', [QuotaScope.User, QuotaScope.Server]],
  ])('refuses %s as the scope', (_name, scope) => {
    expect(invalidProps({ scope })).toEqual(['scope']);
  });

  it.each([
    ['an unknown value', 'nope'],
    ['an empty value', ''],
    ['a repeated parameter', ['storage_bytes', 'plugin_install_count']],
  ])('refuses %s as the resource', (_name, resource) => {
    expect(invalidProps({ resource })).toEqual(['resource']);
  });
});
