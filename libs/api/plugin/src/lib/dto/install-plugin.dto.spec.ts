import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { InstallPluginDto } from './install-plugin.dto';

describe('InstallPluginDto', () => {
  // Mirrors the global pipe (apps/api/src/main.ts), which converts implicitly.
  const toDto = (plain: Record<string, unknown>): InstallPluginDto =>
    plainToInstance(InstallPluginDto, plain, { enableImplicitConversion: true });

  const invalidProperties = async (plain: Record<string, unknown>): Promise<string[]> =>
    (await validate(toDto(plain))).map((error) => error.property);

  const shownRisks = [{ permissionSlug: 'feedback:read', riskLevel: 'Medium' }];
  const body = { sha256: 'a'.repeat(64), shownRisks };

  it('accepts a checksum and the risks the artifact read showed (#1336)', async () => {
    await expect(invalidProperties(body)).resolves.toEqual([]);
  });

  it('accepts the advisory confirmations (#1095)', async () => {
    await expect(
      invalidProperties({ ...body, acknowledgeAdvisoryPackages: ['left-pad', '@scope/name'] }),
    ).resolves.toEqual([]);
    await expect(invalidProperties({ ...body, confirmAdvisorySkip: true })).resolves.toEqual([]);
  });

  it.each([
    ['that is not a list', 'left-pad'],
    ['with a value that is not a name', [{}]],
    ['with a name longer than npm allows', ['a'.repeat(215)]],
    ['with more than 1000 names', Array.from({ length: 1001 }, (_, index) => `package-${index}`)],
  ])('refuses retyped packages %s (#1095)', async (_case, acknowledgeAdvisoryPackages) => {
    await expect(invalidProperties({ ...body, acknowledgeAdvisoryPackages })).resolves.toEqual([
      'acknowledgeAdvisoryPackages',
    ]);
  });

  it("reads a form-encoded 'false' skip as false, not true (#1095)", async () => {
    const dto = toDto({ ...body, confirmAdvisorySkip: 'false' });

    expect(dto.confirmAdvisorySkip).toBe(false);
    await expect(validate(dto)).resolves.toEqual([]);
  });

  it("requires the risks the read showed: installing grants at today's risk (#1336)", async () => {
    await expect(invalidProperties({ sha256: body.sha256 })).resolves.toEqual(['shownRisks']);
  });

  it('refuses a risk named twice for one permission, or one with no slug (#1336)', async () => {
    await expect(
      invalidProperties({
        ...body,
        shownRisks: [...shownRisks, { permissionSlug: 'feedback:read', riskLevel: 'Low' }],
      }),
    ).resolves.toEqual(['shownRisks']);
    await expect(invalidProperties({ ...body, shownRisks: [{ riskLevel: 'Low' }] })).resolves.toEqual(['shownRisks']);
  });
});
