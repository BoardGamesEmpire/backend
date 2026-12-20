import { createBoardGameGeekPlugin } from './plugin.js';

export default createBoardGameGeekPlugin({
  version: __PLUGIN_VERSION__,
  fetchOf: (context) => context.http.fetch,
});
