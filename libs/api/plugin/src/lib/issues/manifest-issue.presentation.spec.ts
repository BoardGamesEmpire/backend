import { isI18nMessage } from '@bge/i18n';
import {
  issuesRaisedBy,
  ManifestErrorCode,
  manifestIssueCases,
  manifestWarningCases,
  ManifestWarningCode,
  warningsRaisedBy,
} from '@boardgamesempire/plugin-manifest';
import { presentManifestIssues, presentManifestWarnings } from './manifest-issue.presentation';

const issue = (code: ManifestErrorCode, params = {}) => ({ code, params, path: 'a', message: 'English' });

describe('presentManifestIssues (#1173)', () => {
  it('swaps the message for a marker and leaves every other field as it was', () => {
    const params = { range: '>=2.0.0', bgeVersion: '1.0.0' };
    const [presented] = presentManifestIssues([issue(ManifestErrorCode.BGE_COMPAT_UNSATISFIED, params)]);

    expect(presented).toEqual({
      code: ManifestErrorCode.BGE_COMPAT_UNSATISFIED,
      path: 'a',
      params,
      message: expect.objectContaining({ key: 'errors.plugin_manifest.bge_compat_unsatisfied', args: params }),
    });
  });

  it.each([
    [
      ManifestErrorCode.PERMISSION_CHECK_SHAPE,
      { reason: 'prefixed', slug: 'read:game|write:game' },
      'permission_check_shape_prefixed',
    ],
    [
      ManifestErrorCode.PERMISSION_CHECK_SHAPE,
      { reason: 'prefixed', slug: 'plugin:acme.demo-sink:read' },
      'permission_check_shape_old_prefix',
    ],
    [ManifestErrorCode.PERMISSION_CHECK_SHAPE, { reason: 'malformed' }, 'permission_check_shape_malformed'],
    [ManifestErrorCode.REASON_TRIVIAL, { minLength: 12 }, 'reason_trivial'],
    [ManifestErrorCode.REASON_TRIVIAL, { minLength: 12, locale: 'de' }, 'reason_trivial_localized'],
    [ManifestErrorCode.SCOPE_INCOHERENT, { reason: 'household-settings' }, 'scope_incoherent_household_settings'],
    [ManifestErrorCode.SCOPE_INCOHERENT, { reason: 'user-settings' }, 'scope_incoherent_user_settings'],
    [ManifestErrorCode.SCOPE_INCOHERENT, { reason: 'household-consent' }, 'scope_incoherent_household_consent'],
    [ManifestErrorCode.VERSION_NOT_CANONICAL, { reason: 'rewritten' }, 'version_not_canonical_rewritten'],
    [ManifestErrorCode.VERSION_NOT_CANONICAL, { reason: 'build-metadata' }, 'version_not_canonical_build_metadata'],
    [
      ManifestErrorCode.VERSION_NOT_CANONICAL,
      { reason: 'build-metadata', suggestion: '1.2.1-dev.1' },
      'version_not_canonical_build_metadata_suggestion',
    ],
  ])('%s with %j says %s', (code, params, key) => {
    expect(presentManifestIssues([issue(code, params)])[0]?.message.key).toBe(`errors.plugin_manifest.${key}`);
  });

  it('says what kind of problem a schema issue is', () => {
    const [presented] = presentManifestIssues([issue(ManifestErrorCode.SCHEMA_INVALID, { problem: 'required' })]);

    expect(presented?.message.key).toBe('errors.invalid_value.required');
  });
});

describe('presentManifestWarnings (#1173)', () => {
  it.each([
    [true, 'required_unit_scope_permission_introduced_major'],
    [false, 'required_unit_scope_permission_introduced_minor'],
  ])('says whether the version number signals a new requirement (major bumped: %p)', (majorBumped, key) => {
    const [presented] = presentManifestWarnings([
      {
        code: ManifestWarningCode.REQUIRED_UNIT_SCOPE_PERMISSION_INTRODUCED,
        params: { slug: 'read:game', majorBumped },
        path: 'a',
        message: 'English',
      },
    ]);

    expect(presented?.message.key).toBe(`errors.plugin_manifest.${key}`);
  });
});

describe('what a plugin manifest puts in params (#1173)', () => {
  const presented = [
    ...presentManifestIssues(manifestIssueCases().flatMap(issuesRaisedBy)),
    ...presentManifestWarnings(manifestWarningCases().flatMap(warningsRaisedBy)),
  ];

  it('is never an object, whatever the code', () => {
    const values = presented.flatMap(({ params }) => Object.values(params).flat());

    expect(presented.every(({ message }) => isI18nMessage(message))).toBe(true);
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((value) => typeof value === 'object')).toEqual([]);
  });
});
