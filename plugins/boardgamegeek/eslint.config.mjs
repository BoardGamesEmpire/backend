import baseConfig from '../../eslint.config.mjs';

// No i18n rule here: a plugin DataGateway's messages are wire text it sends
// to the server, as the remote DataGateways' were (#1082).
export default [
  ...baseConfig,
  {
    // What `bundle` and `artifact` write besides `dist`: bundled third-party code is not ours to lint (#1084).
    ignores: ['**/out-tsc', '**/dist-test', '**/dist-meta', '**/bge-artifacts'],
  },
];
