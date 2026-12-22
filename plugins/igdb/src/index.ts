import { createIgdbPlugin } from './plugin.js';

export default createIgdbPlugin({
  version: __PLUGIN_VERSION__,
  fetchOf: (context) => context.http.fetch,
});
