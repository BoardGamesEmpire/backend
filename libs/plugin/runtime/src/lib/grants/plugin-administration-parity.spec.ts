import { PLUGIN_ADMINISTRATION_SLUG_PATTERN } from '@bge/database';
import { PLUGIN_ADMIN_PERMISSION_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';

// Install refuses plugin administration through the manifest lib's pattern,
// and every consent reader refuses it through the database's, which cannot
// import the manifest lib. The two must match, or a permission refused at
// install could confer on read, or the reverse (#1206).
describe('the plugin-administration slug pattern (#1206)', () => {
  it('is the same in the database and the manifest lib', () => {
    expect(PLUGIN_ADMINISTRATION_SLUG_PATTERN.source).toBe(PLUGIN_ADMIN_PERMISSION_SLUG_PATTERN.source);
    expect(PLUGIN_ADMINISTRATION_SLUG_PATTERN.flags).toBe(PLUGIN_ADMIN_PERMISSION_SLUG_PATTERN.flags);
  });
});
