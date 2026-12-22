/**
 * Stands in for `@nestjs/microservices` when a plugin is bundled. The
 * generated DataGateway protos import its gRPC decorators for the controllers
 * a NestJS server mounts, and a plugin mounts none: it reaches that code only
 * for the proto enums. A plugin carries everything it runs, so the real
 * package, and the NestJS it requires, would otherwise be bundled whole.
 *
 * Each export is a decorator factory. The generated code calls a factory only
 * inside its `...ControllerMethods` functions, when a controller class is
 * decorated, so importing the protos never reaches here. A plugin that did
 * decorate a controller would get a decorator that does nothing, and a server
 * that never answers. So the decorator these factories return throws when it
 * is applied: shipped code that really uses a stub fails where it does so,
 * not silently (#1084).
 *
 * Each export here is one the generated code imports. esbuild fails the
 * build on an import this file doesn't export, which is the cue to add it.
 */
const throwingDecorator = (): MethodDecorator => () => {
  throw new Error('@nestjs/microservices is not bundled into plugins (#1084)');
};

export const GrpcMethod = throwingDecorator;
export const GrpcStreamMethod = throwingDecorator;
