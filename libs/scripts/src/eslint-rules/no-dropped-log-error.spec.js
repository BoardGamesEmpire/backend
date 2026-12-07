'use strict';
/**
 * The rule lives in the root `eslint.config.mjs`, beside `no-nested-ceiling`;
 * see that rule's spec for why its spec sits here.
 */
const { RuleTester } = require('eslint');
const tseslint = require('typescript-eslint');

const { bgePlugin } = require('../../../../eslint.config.mjs');

const rule = bgePlugin.rules['no-dropped-log-error'];

const ruleTester = new RuleTester({
  languageOptions: { parser: tseslint.parser, ecmaVersion: 2022, sourceType: 'module' },
});

ruleTester.run('no-dropped-log-error', rule, {
  valid: [
    {
      name: 'a caught error logged through logFailure',
      code: `try {} catch (error) { logFailure(this.logger, 'm', error); }`,
    },
    {
      name: 'a stack that is a parameter of the enclosing method',
      code: `class AttendeeService {
  report(stack: string) {
    this.logger.error('m', stack);
  }
}`,
    },
    {
      name: "a caught error's stack, which nestjs-pino reads at error level",
      code: `try {} catch (error) { this.logger.error('m', error.stack); }`,
    },
    { name: 'a context string after the message', code: `this.logger.log('m', 'Context');` },
    {
      // Only a method named `catch` is handed an exception by Nest.
      name: "the parameter of an exception filter's other method",
      code: `class WsErrorFilter {
  handle(exception: unknown) {
    this.logger.error('m', exception);
  }
}`,
    },
    {
      name: 'an error callback in an object that is not handed to subscribe',
      code: `client.configure({ error: (status) => this.logger.warn('m', status) });`,
    },
    {
      name: "a promise's onFulfilled callback",
      code: `p.then((value) => this.logger.log('m', value));`,
    },
    {
      name: "an rxjs observer's next callback, in both forms",
      code: `source.subscribe((value) => this.logger.log('m', value));
source.subscribe({ next: (value) => this.logger.log('m', value) });`,
    },
    {
      name: 'a receiver that is not named for a logger',
      code: `try {} catch (error) { this.metrics.error('m', error); }`,
    },
    {
      name: 'a map parameter that shadows the catch binding',
      code: `try {} catch (error) { const inner = 1; [1].map((error) => this.logger.error('m', error)); }`,
    },
    {
      // nestjs-pino moves an Error passed as the message into `err`.
      name: 'a caught error passed as the message itself',
      code: `try {} catch (error) { this.logger.error(error); }`,
    },
    {
      // catchError's second parameter is the source observable, not an error.
      name: 'the second parameter of a catchError callback',
      code: `source.pipe(catchError((fault, caught) => { this.logger.warn('m', caught); return caught; }));`,
    },
    {
      // The rule resolves names, not values. Its message names this gap.
      name: 'the known gap: a caught error stored in another variable first',
      code: `try {} catch (error) { const cause = error; this.logger.error('m', cause); }`,
    },
    {
      // Inside the helper the error is a plain parameter, and at the call
      // site nothing is logged.
      name: 'the known gap: a caught error passed to a method that logs it',
      code: `class AttendeeService {
  remove() {
    return this.db.attendee.delete({ where: { id } }).catch((error) => this.report(error));
  }

  report(error: unknown) {
    this.logger.error('m', error);
  }
}`,
    },
    {
      name: 'the known gap: the fallback wrapped in an object',
      code: `try {} catch (err) { this.logger.error('m', { error: err instanceof Error ? err.stack : String(err) }); }`,
    },
  ],
  invalid: [
    {
      name: 'a catch binding after the message',
      code: `try {} catch (error) { this.logger.error('m', error); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a catch binding under another name, on a plain logger',
      code: `try {} catch (e) { logger.warn('m', e); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a multi-line call, reported at the dropped argument',
      code: `try {} catch (error) {
  this.logger.error(
    \`m \${id}\`,
    error,
  );
}`,
      errors: [{ messageId: 'droppedError', line: 4 }],
    },
    {
      // #1426: the better-auth sign-in flow names its cleanup failure this way.
      name: 'a renamed .catch() parameter on a nested logger receiver',
      code: `p.catch((cleanup) => ctx.context.logger.error('m', cleanup));`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a typed .catch() parameter on another receiver',
      code: `handOff.deleteSession(token).catch((error: unknown) => {
  handOff.logger.error('m', error);
});`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a renamed catchError parameter',
      code: `source.pipe(catchError((fault) => { this.logger.error('m', fault); return of(null); }));`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'the String(error) fallback',
      code: `try {} catch (error) { this.logger.error('m', error instanceof Error ? error.stack : String(error)); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      // A thrown non-Error goes in raw, where nestjs-pino drops it.
      name: 'the fallback that passes a non-Error as it is',
      code: `try {} catch (error) { this.logger.error('m', error instanceof Error ? error.stack : error); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      // A thrown non-Error leaves nothing to log at all.
      name: 'the fallback that passes undefined for a non-Error',
      code: `try {} catch (error) { this.logger.error('m', error instanceof Error ? error.stack : undefined); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: "an exception filter's catch(exception, host)",
      code: `class WsErrorFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    this.logger.error('m', exception);
  }
}`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: "an rxjs observer's error callback",
      code: `source.subscribe({
  next: (response) => this.logger.log('m', response),
  error: (err) => this.logger.error('m', err),
});`,
      errors: [{ messageId: 'droppedError', line: 3 }],
    },
    {
      name: "a promise's onRejected callback",
      code: `p.then((value) => this.logger.log('m', value), (reason) => this.logger.error('m', reason));`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a catch binding behind an angle-bracket cast',
      code: `try {} catch (error) { this.logger.error('m', <Error>error); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: "subscribe's positional error callback",
      code: `source.subscribe((response) => this.logger.log('m', response), (err) => this.logger.error('m', err));`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a catch binding between the message and a context',
      code: `try {} catch (error) { this.logger.error('m', error, 'Ctx'); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a catch binding behind a cast',
      code: `try {} catch (error) { this.logger.error('m', error as Error); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a catch binding behind satisfies',
      code: `try {} catch (error) { this.logger.error('m', error satisfies unknown); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a catchError parameter behind a non-null assertion',
      code: `source.pipe(catchError((fault) => { this.logger.warn('m', fault!); return of(null); }));`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'a catch binding reached from a callback inside the catch block',
      code: `try {} catch (error) { setImmediate(() => this.logger.error('m', error)); }`,
      errors: [{ messageId: 'droppedError' }],
    },
    {
      name: 'every Nest level, on a receiver whose name ends in Logger',
      code: `try {} catch (error) {
  this.auditLogger.log('m', error);
  this.auditLogger.debug('m', error);
  this.auditLogger.verbose('m', error);
  this.auditLogger.fatal('m', error);
}`,
      errors: [
        { messageId: 'droppedError', line: 2 },
        { messageId: 'droppedError', line: 3 },
        { messageId: 'droppedError', line: 4 },
        { messageId: 'droppedError', line: 5 },
      ],
    },
  ],
});
