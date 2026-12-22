import * as jestGlobals from './jest-globals';
import * as nestjsMicroservices from './nestjs-microservices';

/**
 * A stub swaps a package the shipped code imports but must never use. If the
 * code does use one, it has to fail where it does, not return nothing (#1084).
 */
describe('plugin bundle stubs', () => {
  it('lets the gRPC decorator factories be called, as the generated protos only call them when decorating a controller', () => {
    expect(() => nestjsMicroservices.GrpcMethod()).not.toThrow();
    expect(() => nestjsMicroservices.GrpcStreamMethod()).not.toThrow();
  });

  it.each(['GrpcMethod', 'GrpcStreamMethod'] as const)('throws when the %s decorator is applied (#1084)', (name) => {
    const decorator = nestjsMicroservices[name]();

    expect(() => (decorator as (...args: unknown[]) => void)({}, 'method', {})).toThrow(
      '@nestjs/microservices is not bundled into plugins (#1084)',
    );
  });

  it.each(['afterEach', 'beforeEach', 'describe', 'expect', 'it'] as const)(
    'throws when the Jest global %s is called (#1084)',
    (name) => {
      expect(() => (jestGlobals[name] as () => void)()).toThrow('outside Jest');
    },
  );
});
