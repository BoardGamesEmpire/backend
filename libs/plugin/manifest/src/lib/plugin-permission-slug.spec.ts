import {
  expandPluginPermissionSlug,
  isPluginPermissionSlug,
  parsePluginPermissionSlug,
  pluginPermissionCaslSubject,
} from './plugin-permission-slug.js';

describe('plugin permission slug envelope', () => {
  describe('expandPluginPermissionSlug', () => {
    it('wraps a bare slug in the generated envelope', () => {
      expect(expandPluginPermissionSlug('acme.demo-sink', 'manage:digest')).toBe('plugin|acme.demo-sink|manage:digest');
    });

    it('round-trips through parse, with the author part (#1102)', () => {
      const canonical = expandPluginPermissionSlug('alice.s3-storage', 'read:storage:cloud');

      expect(canonical).toBe('plugin|alice.s3-storage|read:storage:cloud');
      expect(parsePluginPermissionSlug(canonical)).toEqual({
        pluginSlug: 'alice.s3-storage',
        bareSlug: 'read:storage:cloud',
        action: 'read',
        subjectPath: 'storage:cloud',
      });
    });

    it("two authors' plugins of one name declaring the same bare slug expand to distinct canonical forms (#1102)", () => {
      expect(expandPluginPermissionSlug('acme.s3-storage', 'read:storage:cloud')).not.toBe(
        expandPluginPermissionSlug('someone-else.s3-storage', 'read:storage:cloud'),
      );
    });

    it.each(['plugin:demo:thing', 'notaverb:thing', 'read', 'Read:thing', 'read:Thing', 'read:thing|x'])(
      "throws on non-bare input '%s' — callers hold validated values",
      (bare) => {
        expect(() => expandPluginPermissionSlug('acme.demo-sink', bare)).toThrow(RangeError);
      },
    );

    it('throws on an invalid plugin slug', () => {
      expect(() => expandPluginPermissionSlug('Not A Slug', 'read:thing')).toThrow(RangeError);
    });
  });

  describe('parsePluginPermissionSlug', () => {
    it.each([
      'read:game', // core slug — no envelope
      'plugin|acme.demo-sink', // missing bare segment
      'plugin|acme.demo-sink|manage:digest|extra', // too many segments
      'plugin|Bad Slug|manage:digest', // invalid namespace segment
      'plugin|acme.demo-sink|notaverb:thing', // bare segment without an Action verb
      'plugins|acme.demo-sink|manage:digest', // wrong leading segment
    ])("fails loudly on malformed at-rest slug '%s'", (slug) => {
      expect(() => parsePluginPermissionSlug(slug)).toThrow(RangeError);
    });
  });

  describe('isPluginPermissionSlug', () => {
    it('discriminates the envelope from core slugs mechanically', () => {
      expect(isPluginPermissionSlug('plugin|acme.demo-sink|manage:digest')).toBe(true);
      expect(isPluginPermissionSlug('read:game')).toBe(false);
      // the retired Phase A prefix is NOT the envelope
      expect(isPluginPermissionSlug('plugin:acme.demo-sink:digest:manage')).toBe(false);
    });
  });

  describe('pluginPermissionCaslSubject (#60)', () => {
    it('is the canonical envelope minus the verb', () => {
      const parsed = parsePluginPermissionSlug('plugin|acme.demo-sink|manage:digest');

      expect(pluginPermissionCaslSubject(parsed)).toBe('plugin|acme.demo-sink|digest');
    });

    it('preserves multi-segment subject paths', () => {
      const parsed = parsePluginPermissionSlug('plugin|acme.demo-sink|read:storage:cloud');

      expect(pluginPermissionCaslSubject(parsed)).toBe('plugin|acme.demo-sink|storage:cloud');
    });

    it('keeps identical bare subjects distinct across plugins', () => {
      const a = pluginPermissionCaslSubject(parsePluginPermissionSlug('plugin|acme.demo-sink|manage:digest'));
      const b = pluginPermissionCaslSubject(parsePluginPermissionSlug('plugin|someone-else.demo-sink|manage:digest'));

      expect(a).not.toBe(b);
    });
  });
});
