import type { Permission } from '@bge/database';
import { CONSENT_UNIT_BINDING_REFUSAL, PERMISSION_CATALOG, RiskLevel } from '@bge/database';
import { UNIT_BOUND_RULES, UNIT_ID_OFF_ID_COLUMN_RULES } from '@bge/testing';
import type { StaticAnalysisFinding } from '@boardgamesempire/plugin-analysis';
import { buildPluginManifest, validatePluginManifest } from '@boardgamesempire/plugin-manifest';
import {
  collectAttendanceOnlyViolations,
  collectPlayNoteViolations,
  collectUnboundedUnitConsentViolations,
  collectWildcardSubjectViolations,
  compareExactReentry,
  criticalConfirmationExpectation,
  resolveForbiddenSpecifierAcknowledgement,
} from './consent-gates';

/**
 * The extracted consent-gate helpers shared by install (C2) and update
 * (C3). Gate BEHAVIOR under each pipeline's errors stays in the service
 * specs; this covers the shared classification logic itself.
 */
describe('consent-gates', () => {
  const validate = (manifest: unknown) =>
    validatePluginManifest(manifest, { bgeVersion: '0.3.0', defaultLocale: 'en' });

  describe('collectWildcardSubjectViolations', () => {
    it('flags a core check whose Permission row carries the wildcard subject', () => {
      const validated = validate(buildPluginManifest());
      const corePermissions = new Map<string, Permission>([
        ['feedback:read', { slug: 'feedback:read', subject: 'all', riskLevel: RiskLevel.High } as Permission],
      ]);

      expect(collectWildcardSubjectViolations(validated, corePermissions)).toEqual([
        expect.objectContaining({ permissionSlug: 'feedback:read' }),
      ]);
    });

    it('accepts subject-scoped rows', () => {
      const validated = validate(buildPluginManifest());
      const corePermissions = new Map<string, Permission>([
        ['feedback:read', { slug: 'feedback:read', subject: 'feedback', riskLevel: RiskLevel.Medium } as Permission],
      ]);

      expect(collectWildcardSubjectViolations(validated, corePermissions)).toEqual([]);
    });
  });

  // Only event attendance reaches an event chat, and a plugin's ability
  // denies the type after every allow, so the install refuses to ask.
  describe('collectAttendanceOnlyViolations (#1543)', () => {
    it('flags a core check whose Permission row is on an attendance-only type', () => {
      const validated = validate(buildPluginManifest());
      const corePermissions = new Map<string, Permission>([
        [
          'feedback:read',
          { slug: 'feedback:read', subject: 'EventChatMessage', riskLevel: RiskLevel.Medium } as Permission,
        ],
      ]);

      expect(collectAttendanceOnlyViolations(validated, corePermissions)).toEqual([
        expect.objectContaining({ permissionSlug: 'feedback:read' }),
      ]);
    });

    it('accepts a row on any other type', () => {
      const validated = validate(buildPluginManifest());
      const corePermissions = new Map<string, Permission>([
        ['feedback:read', { slug: 'feedback:read', subject: 'Event', riskLevel: RiskLevel.Medium } as Permission],
      ]);

      expect(collectAttendanceOnlyViolations(validated, corePermissions)).toEqual([]);
    });
  });

  // A plugin's ability denies play notes after every allow, whoever wrote them,
  // so the install refuses to ask.
  describe('collectPlayNoteViolations (#2011)', () => {
    it.each(['server', 'household', 'user'] as const)(
      'flags a core check at %s scope whose Permission row is on play notes',
      (consentScope) => {
        const manifest = buildPluginManifest({ scope: 'household' });
        manifest.permissions.checks = [
          ...manifest.permissions.checks,
          { slug: 'read:play_note:own', required: false, reason: { en: 'Reads play notes.' }, consentScope },
        ];
        const corePermissions = new Map<string, Permission>([
          ['feedback:read', { slug: 'feedback:read', subject: 'Event', riskLevel: RiskLevel.Medium } as Permission],
          [
            'read:play_note:own',
            { slug: 'read:play_note:own', subject: 'PlayNote', riskLevel: RiskLevel.Low } as Permission,
          ],
        ]);

        expect(collectPlayNoteViolations(validate(manifest), corePermissions)).toEqual([
          expect.objectContaining({ permissionSlug: 'read:play_note:own' }),
        ]);
      },
    );
  });

  describe('collectUnboundedUnitConsentViolations', () => {
    const withHouseholdCheck = () => {
      const manifest = buildPluginManifest({ scope: 'household' });
      manifest.permissions.checks = [
        ...manifest.permissions.checks,
        {
          slug: 'update:calendar',
          required: false,
          reason: { en: 'Writes digest reminders to the household calendar.' },
          consentScope: 'household',
        },
      ];

      return validate(manifest);
    };

    it('flags a household-consented core check whose Permission row is condition-free', () => {
      const corePermissions = new Map<string, Permission>([
        ['update:calendar', { slug: 'update:calendar', subject: 'calendar', riskLevel: RiskLevel.Low } as Permission],
      ]);

      expect(collectUnboundedUnitConsentViolations(withHouseholdCheck(), corePermissions)).toEqual([
        expect.objectContaining({ permissionSlug: 'update:calendar' }),
      ]);
    });

    it('accepts a unit-consented check whose row carries a bounding clause', () => {
      const corePermissions = new Map<string, Permission>([
        [
          'update:calendar',
          {
            slug: 'update:calendar',
            ...UNIT_BOUND_RULES.Household,
            riskLevel: RiskLevel.Low,
          } as unknown as Permission,
        ],
      ]);

      expect(collectUnboundedUnitConsentViolations(withHouseholdCheck(), corePermissions)).toEqual([]);
    });

    it('never flags server-consented checks — server consent IS server-wide authority', () => {
      // The default fixture's core check (feedback:read) is server-consented
      // and its row is condition-free; that is the normal, legitimate case.
      const corePermissions = new Map<string, Permission>([
        ['feedback:read', { slug: 'feedback:read', subject: 'feedback', riskLevel: RiskLevel.Medium } as Permission],
      ]);

      expect(collectUnboundedUnitConsentViolations(validate(buildPluginManifest()), corePermissions)).toEqual([]);
    });

    it('ignores plugin-origin checks — enveloped subjects are scoped by construction', () => {
      const manifest = buildPluginManifest({ scope: 'household' });
      manifest.permissions.checks = [
        {
          slug: 'manage:digest',
          required: true,
          reason: { en: 'Owns the digest data it stores.' },
          consentScope: 'household',
        },
      ];

      expect(collectUnboundedUnitConsentViolations(validate(manifest), new Map())).toEqual([]);
    });

    describe('a core permission requested at unit scope must bind the consenting unit (#591)', () => {
      const withUnitRequest = (slug: string, consentScope: 'household' | 'user') => {
        const manifest = buildPluginManifest({ scope: 'household' });
        manifest.permissions.checks = [
          ...manifest.permissions.checks,
          { slug, required: false, reason: { en: 'Reads what the digest summarises.' }, consentScope },
        ];

        return validate(manifest);
      };

      const permissionsWith = (slug: string, conditions: unknown) =>
        new Map<string, Permission>([
          [slug, { slug, subject: 'household', riskLevel: RiskLevel.Low, conditions } as unknown as Permission],
        ]);

      const catalogEntry = (slug: string) => {
        const entry = PERMISSION_CATALOG.find((permission) => permission.slug === slug);

        if (!entry) {
          throw new Error(`'${slug}' is not in the permission catalog`);
        }

        return entry;
      };

      /** `slug`'s row as the catalog seeds it: a public read binds only while its row holds the catalog's rule. */
      const seededPermissions = (slug: string) => {
        const { action, subject, fields = [], conditions, riskLevel } = catalogEntry(slug);

        return new Map<string, Permission>([
          [
            slug,
            {
              slug,
              action,
              subject,
              fields: [...fields],
              conditions,
              inverted: false,
              riskLevel,
            } as unknown as Permission,
          ],
        ]);
      };

      it.each([
        ['update:household:restore', 'household'],
        ['update:household:restore', 'user'],
        ['update:household:restore:administer', 'household'],
        ['update:household:restore:administer', 'user'],
        ['create:event', 'household'],
        ['create:event', 'user'],
      ] as const)('flags %s, whose fixed conditions bind no unit, at %s scope', (slug, consentScope) => {
        expect(
          collectUnboundedUnitConsentViolations(
            withUnitRequest(slug, consentScope),
            permissionsWith(slug, catalogEntry(slug).conditions),
          ),
        ).toEqual([expect.objectContaining({ permissionSlug: slug })]);
      });

      it.each([
        [{ householdId: '{{ householdId }}' }, 'household'],
        [{ householdId: '{{ householdId }}' }, 'user'],
        [{ userId: '{{ user.id }}' }, 'household'],
        [{ userId: '{{ user.id }}' }, 'user'],
      ] as const)(
        'flags a template naming %j, outside the plugin render context, at %s scope',
        (conditions, consentScope) => {
          expect(
            collectUnboundedUnitConsentViolations(
              withUnitRequest('read:household_member', consentScope),
              permissionsWith('read:household_member', conditions),
            ),
          ).toEqual([expect.objectContaining({ permissionSlug: 'read:household_member' })]);
        },
      );

      it.each(['household', 'user'] as const)('accepts an allowlisted public read at %s scope', (consentScope) => {
        expect(
          collectUnboundedUnitConsentViolations(
            withUnitRequest('read:game:public', consentScope),
            seededPermissions('read:game:public'),
          ),
        ).toEqual([]);
      });

      // The unit's id on a field that holds no unit id binds nothing, directly
      // or through a relation filter: a row whose text is set to the id would
      // fall inside the unit's consent (#994).
      it.each(
        (['household', 'user'] as const).flatMap((consentScope) =>
          UNIT_ID_OFF_ID_COLUMN_RULES[consentScope === 'household' ? 'Household' : 'User'].map((rule) => ({
            consentScope,
            ...rule,
          })),
        ),
      )(
        "refuses the consent unit's id on $label at $consentScope scope (#994)",
        ({ consentScope, subject, conditions }) => {
          const slug = 'read:household_member';
          const permissions = new Map<string, Permission>([
            [slug, { slug, subject, riskLevel: RiskLevel.Low, conditions } as unknown as Permission],
          ]);

          expect(collectUnboundedUnitConsentViolations(withUnitRequest(slug, consentScope), permissions)).toEqual([
            expect.objectContaining({
              permissionSlug: slug,
              detail: expect.stringContaining(CONSENT_UNIT_BINDING_REFUSAL),
            }),
          ]);
        },
      );
    });
  });

  describe('criticalConfirmationExpectation', () => {
    it('returns only Critical CORE checks, sorted — plugin-declared slugs never qualify', () => {
      const validated = validate(buildPluginManifest());
      const corePermissions = new Map<string, Permission>([
        ['feedback:read', { slug: 'feedback:read', subject: 'feedback', riskLevel: RiskLevel.Critical } as Permission],
      ]);

      expect(criticalConfirmationExpectation(validated.permissionChecks, corePermissions)).toEqual(['feedback:read']);
    });
  });

  describe('compareExactReentry', () => {
    it.each([
      { expected: ['a', 'b'], received: ['b', 'a'], exact: true },
      { expected: [], received: [], exact: true },
      { expected: ['a', 'b'], received: ['a'], exact: false },
      { expected: ['a'], received: ['a', 'b'], exact: false },
      { expected: [], received: ['a'], exact: false },
    ])('$expected vs $received → exact=$exact', ({ expected, received, exact }) => {
      expect(compareExactReentry(expected, received).exact).toBe(exact);
    });
  });

  describe('resolveForbiddenSpecifierAcknowledgement', () => {
    const finding = (specifier: string | null): StaticAnalysisFinding => ({
      kind: specifier === null ? 'non-literal-import' : 'esm-import',
      specifier,
      file: 'dist/index.js',
      severity: 'forbidden',
      scanScope: 'default',
    });

    it('deduplicates per SPECIFIER — nine files importing one module is one decision', () => {
      const resolution = resolveForbiddenSpecifierAcknowledgement(
        [finding('child_process'), finding('child_process'), finding('net')],
        ['child_process'],
      );

      expect(resolution.reported).toEqual(['child_process', 'net']);
      expect(resolution.unacknowledged).toEqual(['net']);
      expect(resolution.unexpected).toEqual([]);
    });

    it('reports acknowledged specifiers analysis never found', () => {
      const resolution = resolveForbiddenSpecifierAcknowledgement([finding('net')], ['net', 'dns']);

      expect(resolution.unexpected).toEqual(['dns']);
    });

    it('ignores specifier-less findings', () => {
      const resolution = resolveForbiddenSpecifierAcknowledgement([finding(null)], []);

      expect(resolution.reported).toEqual([]);
      expect(resolution.unacknowledged).toEqual([]);
    });
  });
});
