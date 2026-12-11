import eslintComments from '@eslint-community/eslint-plugin-eslint-comments';
import nx from '@nx/eslint-plugin';
import stylistic from '@stylistic/eslint-plugin';
import perfectionist from 'eslint-plugin-perfectionist';

// Repo-wide `no-restricted-imports` paths, keyed so individual libs can compose
// their own narrowly-scoped exceptions (see actor-context-transport) instead of
// blanket-disabling the rule. New restrictions added here flow into every
// project automatically, including those that opt out of a *different* entry.
export const restrictedImportPaths = {
  // Internal CLS populator + raw CLS keys live in the `@bge/actor-context`
  // barrel so the bundler inlines them, but only entry-point interceptors and
  // worker bases may use them. Application code and plugins must use the
  // read-only `AuditContextService` — this enforces "plugins have read-only
  // access to CLS actor; cannot forge" (issue #57).
  auditContextInternal: {
    name: '@bge/actor-context',
    importNames: [
      'AuditContextInternalService',
      'ABILITIES_CLS_KEY',
      'ACTOR_CLS_KEY',
      'CORRELATION_ID_CLS_KEY',
      'LOCALE_CLS_KEY',
      'SOURCE_CLS_KEY',
    ],
    message:
      'Internal CLS populator/keys. Entry-point interceptors and worker bases only — application and plugin code must use the read-only AuditContextService (issue #57).',
  },

  // The composed-scope registry's WRITER. It has to be exported from
  // `@bge/shared` for `ScopeComposer` (a different lib) to reach it, but a
  // service that calls it directly satisfies the `paginated()` guard without
  // composing anything — which turns the assertion into decoration. Same
  // shape, and the same reasoning, as the internal CLS populator above:
  // exported because the module graph requires it, restricted because nothing
  // outside its one sanctioned caller should touch it.
  composedScopeWriter: {
    name: '@bge/shared',
    importNames: ['recordComposedScope'],
    message:
      'Internal writer for the composed-scope registry. ScopeComposer only — a service calling this satisfies the paginated() guard without composing a scope, which is the erosion the guard exists to prevent (#365/#416). Inject ScopeComposer and call compose() instead.',
  },

  // Only the api migrates (#236), and every role now ships in one image with
  // the Prisma CLI (#593). The api's entry point is the one file that may
  // import this, plus the e2e spec that drives the real CLI (each lifts it in
  // its own eslint config). In the image, a migrator built anywhere else would
  // also find no Prisma project, since only the api's bundle has
  // `prisma.config.ts` beside it. In a checkout it would find the root's, so
  // there this rule is the only guard.
  prismaCliMigrator: {
    name: '@bge/bootstrap',
    importNames: ['createPrismaCliMigrator'],
    message:
      "Only the api applies migrations (#236): the other roles wait for the api to bring the schema up. Don't pass a migrator to runBootstrap outside apps/api/src/main.ts.",
  },
};

// #365/#416 guardrail: a collection read must get its `where` from
// `ScopeComposer.compose()`, which ANDs the endpoint's own scope with the
// caller's ability ceiling. Calling `getCurrentResourceConditions` directly in
// a service means the ceiling IS the answer set, so the same route returns a
// different KIND of result to different callers — the defect #365 exists to
// remove. `getResourceConditionsForAbilities`, its twin over an explicit
// ability set, makes the ceiling the answer set the same way, so it is the
// one other way around the composer and is matched too (#513).
//
// A required scope parameter on the composer only binds callers who already
// use it; this is what stops a newly written list from reaching past it. The
// runtime half (the keyed `paginated()` assertion) covers paginated reads —
// this one reaches reads that never build an envelope at all, of which one
// carried the ceiling-only shape until #515: `GET /quotas`.
//
// It catches ONE of the two omissions, and only that one. A ceiling used as
// the answer set is a CALL this selector can name. The inverse — an intrinsic
// filter with no ceiling ANDed onto it — is an ABSENT call, and no
// `no-restricted-syntax` selector can match the absence of something across a
// method body. `GET /webhooks/subscriptions` was that second shape until #515
// converted it (the ScopeComposer class doc walks through what it leaked), and
// neither half reached it: it returns a bare array, so the runtime guard never
// runs for it either. What closes that shape is converting the read — not a
// wider selector, which cannot be written with this rule.
//
// Opt-in PER LIB, exactly like the i18n selectors below: a lib's own
// `eslint.config.mjs` pulls this in once #417/#418 have swept its reads, so the
// guardrail grows with the sweep instead of red-CIing every unconverted lib on
// day one. Single-resource fetches and writes legitimately call the ability
// service directly (#365 binds collection reads only), so a converted lib uses
// an explicit `// eslint-disable-next-line no-restricted-syntax -- <reason>`
// for those rather than staying opted out wholesale.
//
// OPT IN BY EXTENDING THE LIB'S EXISTING ENTRY, never with a second block.
// Most libs already carry `no-restricted-syntax` for the i18n selectors, and in
// flat config a later block setting the same rule REPLACES its options rather
// than merging them — so a second block silently deletes the i18n guardrail,
// and lint still passes. The opt-in is one entry:
//
//   'no-restricted-syntax': ['error', ...i18nHardcodedStringSelectors, ...unscopedListReadSelectors]
//
// A lib with no `no-restricted-syntax` entry yet can take a block of its own.
// `eslint --print-config <file>` shows which selectors actually apply.
export const unscopedListReadSelectors = [
  {
    selector: "CallExpression[callee.property.name='getCurrentResourceConditions']",
    message:
      "Collection reads must compose their intrinsic scope: inject ScopeComposer and call compose(resourceType, action, scope) so the endpoint names its own row set and the ability only clips it. Direct getCurrentResourceConditions in a service makes the caller's ceiling the answer set (#365/#416). Single-resource fetches and writes are exempt — disable this line with a reason.",
  },
  {
    selector: "CallExpression[callee.property.name='getResourceConditionsForAbilities']",
    message:
      'Collection reads must compose their intrinsic scope: inject ScopeComposer and call compose(resourceType, action, scope) so the endpoint names its own row set and the ability only clips it. getResourceConditionsForAbilities makes the ceiling of the abilities it is given the answer set, as getCurrentResourceConditions does (#365/#513). Single-resource fetches and writes are exempt — disable this line with a reason.',
  },
];

// #559: a permission ceiling must sit in its operation's top-level `where`.
// Anywhere else in the query it fails open. For a caller with no rule on a
// type, CASL renders the ceiling as `{ OR: [] }`. Prisma 7.8 drops that from
// the SQL when it sits inside `AND` (prisma/prisma#21856). The CASL extension
// on `DatabaseService` catches it only in the operation's own `where`. So a
// ceiling in an `include` or `select` relation filter, or in a nested write's
// filter under `data`, lets a caller with no rule on that type reach every row
// the filter was meant to clip. #512's first draft of the availability summary
// did exactly this. The fix is a query of its own, with the ceiling in its
// top-level `where`.
//
// A named rule, not a `no-restricted-syntax` selector. In flat config a lib's
// own `no-restricted-syntax` replaces the root's, and most libs set one, so a
// selector here would reach almost none of them. A rule under its own name is
// replaced by nothing, so it covers every project from the start.
//
// It flags the CALL and searches up from it. The search ends at the nearest
// call the ceiling is passed into, which is its own query, so a scoped read
// that is itself the value of a `data` or `select` key (a response payload,
// say) is left alone. It also ends at a function, whose body is a query of its
// own. An include held in a variable counts when the variable is named for
// one: `include`, `ATTENDEE_INCLUDE`, `attendeeSelect`, `updateData`.
//
// What it cannot see is a ceiling that reaches the include through a variable
// or a call: stored first and used by name, passed through a helper such as
// `and(ceiling, filter)`, or returned by one that builds the include. Nothing
// short of type information could follow those. `compose` counts only on a
// receiver named for the scope composer, so a functional `R.compose()` is left
// alone. The spec is `libs/scripts/src/eslint-rules/`.
const CEILING_CALLS = new Set(['getCurrentResourceConditions', 'getResourceConditionsForAbilities', 'accessibleBy']);
const RELATION_KEYS = new Set(['include', 'select', 'data']);
// `include`, `INCLUDE`, `ATTENDEE_INCLUDE`, `attendeeInclude`; not `metadata`.
const RELATION_BINDING = /(?:^|_)(?:include|select|data|INCLUDE|SELECT|DATA)$|[a-z\d](?:Include|Select|Data)$/;
const FUNCTION_NODES = new Set(['ArrowFunctionExpression', 'FunctionDeclaration', 'FunctionExpression']);

/** The name a call's receiver goes by: `scopeComposer` for both `scopeComposer.x()` and `this.scopeComposer.x()`. */
function receiverName(object) {
  if (object.type === 'Identifier') {
    return object.name;
  }

  if (object.type === 'MemberExpression' && !object.computed && object.property.type === 'Identifier') {
    return object.property.name;
  }

  return undefined;
}

/** The ceiling a call computes, or undefined. */
function ceilingCallName(callee) {
  if (callee.type === 'Identifier') {
    return CEILING_CALLS.has(callee.name) ? callee.name : undefined;
  }

  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') {
    return undefined;
  }

  const name = callee.property.name;
  if (CEILING_CALLS.has(name)) {
    return name;
  }

  if (name === 'compose' && /composer$/i.test(receiverName(callee.object) ?? '')) {
    return name;
  }

  return undefined;
}

function propertyKeyName(property) {
  if (property.key.type === 'Identifier' && !property.computed) {
    return property.key.name;
  }

  if (property.key.type === 'Literal' && typeof property.key.value === 'string') {
    return property.key.value;
  }

  return undefined;
}

/** The name a value is bound to: `include` in `const include = ...`, or in `args.include = ...`. */
function bindingName(node) {
  if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
    return node.id.name;
  }

  if (node.type === 'AssignmentExpression') {
    return receiverName(node.left);
  }

  return undefined;
}

/** The relation key or include-named binding that `ancestor` puts the ceiling under, or undefined. */
function relationKey(ancestor) {
  if (ancestor.type === 'Property') {
    const key = propertyKeyName(ancestor);
    return RELATION_KEYS.has(key) ? key : undefined;
  }

  const name = bindingName(ancestor);
  return name && RELATION_BINDING.test(name) ? name : undefined;
}

const noNestedCeiling = {
  meta: {
    type: 'problem',
    docs: { description: "Keep permission ceilings in their operation's top-level where (#559)." },
    schema: [],
    messages: {
      nestedCeiling:
        "`{{ name }}` under `{{ key }}`: a ceiling outside its operation's top-level where fails open. Prisma drops its deny-all inside AND (prisma/prisma#21856) and the CASL extension rewrites only the top-level where, so a caller with no rule on that type reaches every row the filter was meant to clip. Give it a query of its own, with the ceiling in that query's top-level where (#559). Not caught: a ceiling that reaches the include through a variable or a call.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const name = ceilingCallName(node.callee);
        if (!name) {
          return;
        }

        for (let child = node, ancestor = node.parent; ancestor; child = ancestor, ancestor = ancestor.parent) {
          if (FUNCTION_NODES.has(ancestor.type)) {
            return;
          }

          if (ancestor.type === 'CallExpression' && ancestor.arguments.includes(child)) {
            return;
          }

          const key = relationKey(ancestor);
          if (key) {
            context.report({ node, messageId: 'nestedCeiling', data: { name, key } });
            return;
          }
        }
      },
    };
  },
};

// #1426: nestjs-pino drops an error passed after a log call's message. Its
// `Logger` takes the last argument after the message as the context and hands
// the rest to pino as printf values, which a message with no placeholder never
// prints. So `this.logger.error('Could not save', error)` writes a line with
// neither the error's message nor its stack. A fallback such as `error
// instanceof Error ? error.stack : String(error)` loses a throw that isn't an
// Error the same way, whatever its alternate (`String(error)`, `error`,
// `undefined`): nestjs-pino reads a stack only from a string that looks like
// one. A caught error goes to `logFailure(logger, message, error)` from
// @bge/logger instead.
//
// A named rule, not a `no-restricted-syntax` selector, for the reason
// `bge/no-nested-ceiling` gives above: a lib's own `no-restricted-syntax`
// replaces the root's, and a rule under its own name is replaced by nothing. A
// selector could not tell a caught error from any other name, either.
//
// It checks calls at a Nest log level on a receiver named for a logger
// (`logger`, `this.logger`, `ctx.context.logger`), and reports each argument
// after the message that is the fallback above or a caught error, under any
// name: a `catch` binding, or the first parameter of a callback passed to
// `.catch()` or rxjs's `catchError`, of the `onRejected` callback in
// `.then(onFulfilled, onRejected)`, of an rxjs observer's `error` callback
// (`subscribe({ error })` or `subscribe(next, error)`), or of a class method
// named `catch`, which is how a Nest exception filter receives its exception.
// A thenable class's own `catch(onRejected)` method would match as well; no
// class here has one. An `as`, `satisfies`, `!` or `<T>` around the argument
// changes nothing. The name match also takes in better-auth's logger, which
// keeps an Error, so its sites carry a disable that says so.
//
// It reports the dropped argument, not the call, so an
// `eslint-disable-next-line` goes on the line above that argument, which in a
// multi-line call is not the line above the call.
//
// What it cannot see is an error that reaches the call some other way: stored
// in another variable first, or handed to a helper method that logs it, such
// as a `rethrowFailure(error: unknown)` that catch blocks call. In the helper
// the error is a plain parameter like any other. Nothing short of type
// information could follow those. It also leaves alone an object after the
// message, though nestjs-pino drops that the same way. The spec is
// `libs/scripts/src/eslint-rules/`.
const LOG_LEVELS = new Set(['error', 'warn', 'log', 'debug', 'verbose', 'fatal']);
const TYPE_WRAPPERS = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion']);

function isNamed(node, name) {
  return node?.type === 'Identifier' && node.name === name;
}

/** The expression inside any `as`, `satisfies`, `!` or `<T>` around it. */
function withoutTypeWrappers(node) {
  let inner = node;
  while (TYPE_WRAPPERS.has(inner.type)) {
    inner = inner.expression;
  }

  return inner;
}

/** The variable `name` resolves to from `scope`, searching outward. */
function findVariable(scope, name) {
  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(name);
    if (variable) {
      return variable;
    }
  }

  return undefined;
}

/** The name of the method a call invokes: `subscribe` for `source.subscribe(…)`. */
function calledMethodName(call) {
  const { callee } = call;
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier') {
    return undefined;
  }

  return callee.property.name;
}

/** Whether a function is handed a caught error as its first parameter. */
function receivesCaughtError(fn) {
  const parent = fn.parent;

  // A Nest exception filter: `catch(exception, host)`.
  if (parent.type === 'MethodDefinition') {
    return !parent.computed && isNamed(parent.key, 'catch');
  }

  // An rxjs observer: `subscribe({ error: (e) => … })`.
  if (parent.type === 'Property') {
    const call = parent.parent.parent;

    return (
      propertyKeyName(parent) === 'error' &&
      call.type === 'CallExpression' &&
      call.arguments.includes(parent.parent) &&
      calledMethodName(call) === 'subscribe'
    );
  }

  if (parent.type !== 'CallExpression' || !parent.arguments.includes(fn)) {
    return false;
  }

  const method = calledMethodName(parent);
  if (method === 'catch' || isNamed(parent.callee, 'catchError')) {
    return true;
  }

  // `then(onFulfilled, onRejected)` and rxjs's `subscribe(next, error)` take
  // the error handler second.
  return (method === 'then' || method === 'subscribe') && parent.arguments[1] === fn;
}

/** Whether `variable` holds a caught error: a catch binding, or the first parameter of a function handed one. */
function isCaughtError(variable) {
  return (
    variable?.defs.some(
      (def) =>
        def.type === 'CatchClause' ||
        (def.type === 'Parameter' && def.node.params[0] === def.name && receivesCaughtError(def.node)),
    ) ?? false
  );
}

/** Whether `node` is `X instanceof Error ? X.stack : …`, whatever the alternate. */
function isStackFallback(node) {
  if (node.type !== 'ConditionalExpression') {
    return false;
  }

  const { test, consequent } = node;
  if (
    test.type !== 'BinaryExpression' ||
    test.operator !== 'instanceof' ||
    test.left.type !== 'Identifier' ||
    !isNamed(test.right, 'Error')
  ) {
    return false;
  }

  return (
    consequent.type === 'MemberExpression' &&
    !consequent.computed &&
    isNamed(consequent.object, test.left.name) &&
    isNamed(consequent.property, 'stack')
  );
}

const noDroppedLogError = {
  meta: {
    type: 'problem',
    docs: { description: "Keep a logged failure's error where nestjs-pino reads it (#1426)." },
    schema: [],
    messages: {
      droppedError:
        "nestjs-pino drops an error passed after the message: it takes the value as the context or a printf argument, so neither the error's message nor its stack reaches the log. An `error instanceof Error ? error.stack : …` fallback loses a throw that isn't an Error the same way. Log a caught error with logFailure(logger, message, error) from @bge/logger (#1426). Not caught: an error stored in another variable, wrapped in an object, or passed to a helper.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    return {
      CallExpression(node) {
        const name = calledMethodName(node);
        if (!LOG_LEVELS.has(name) || !/logger$/i.test(receiverName(node.callee.object) ?? '')) {
          return;
        }

        const scope = sourceCode.getScope(node);
        for (const argument of node.arguments.slice(1)) {
          const value = withoutTypeWrappers(argument);
          const dropped =
            value.type === 'Identifier' ? isCaughtError(findVariable(scope, value.name)) : isStackFallback(value);

          if (dropped) {
            context.report({ node: argument, messageId: 'droppedError' });
          }
        }
      },
    };
  },
};

// #1260: a refusal that names a code is thrown as `CodedHttpException`, whose
// body is already the error envelope. A `{ code }` body handed to any other
// exception class leaves its `statusCode` and `error` to whichever filter
// renders it, and the WebSocket handshake reads the body as thrown. A gRPC
// status names its code for the transport, not the client, so `RpcException`
// is exempt. A subclass's `super({ code })` is read as a `new` of the class it
// extends. Not caught: a body built in a variable, or a namespaced callee or
// superclass.
const EXCEPTIONS_THAT_MAY_NAME_A_CODE = new Set(['CodedHttpException', 'RpcException']);

const noUncodedExceptionBody = {
  meta: {
    type: 'problem',
    docs: { description: 'Throw a refusal that names a code through CodedHttpException (#1260).' },
    schema: [],
    messages: {
      uncoded:
        'A coded refusal goes through CodedHttpException from @bge/i18n, so its body always carries statusCode and error (#1260).',
    },
  },
  create(context) {
    const check = (node, exceptionClass) => {
      if (exceptionClass?.type !== 'Identifier' || !exceptionClass.name.endsWith('Exception')) {
        return;
      }

      if (EXCEPTIONS_THAT_MAY_NAME_A_CODE.has(exceptionClass.name)) {
        return;
      }

      const [body] = node.arguments;
      if (body?.type !== 'ObjectExpression') {
        return;
      }

      if (body.properties.some((property) => property.type === 'Property' && propertyKeyName(property) === 'code')) {
        context.report({ node, messageId: 'uncoded' });
      }
    };

    return {
      NewExpression(node) {
        check(node, node.callee);
      },
      'CallExpression[callee.type="Super"]'(node) {
        let ancestor = node.parent;
        while (ancestor && ancestor.type !== 'ClassDeclaration' && ancestor.type !== 'ClassExpression') {
          ancestor = ancestor.parent;
        }

        check(node, ancestor?.superClass);
      },
    };
  },
};

// #1318: blank lines between the members of an interface, an object type
// literal, or a class's property list are set by the members alone. A member
// is special when it carries a leading comment of any kind (a line comment
// too, or the fix would pull a `//`-commented member up against the one above)
// or spans more than one line, decorators included. A blank line goes before a
// special member and before the member after one; between two plain one-line
// members there is none. The first member is never checked. With members
// sorted (#1374), the same body always gets the same layout.
//
// In a class body only property pairs are checked: a method on either side
// leaves the pair alone, since class methods are out of scope. Members that
// share a line are Prettier's business, so a gap without a newline is skipped.
const CLASS_PROPERTY_TYPES = new Set(['PropertyDefinition', 'TSAbstractPropertyDefinition', 'TSIndexSignature']);

const memberBlankLines = {
  meta: {
    type: 'layout',
    fixable: 'whitespace',
    schema: [],
    messages: {
      blankLineRequired:
        'Put one blank line before this member: it or the member above carries a comment or spans more than one line (#1318).',
      blankLineForbidden:
        'Remove the blank line before this member: neither it nor the member above carries a comment or spans more than one line (#1318).',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    // Comments before a member that start below the token ahead of it. A
    // comment on that token's own line trails the member above instead.
    const leadingComments = (member) => {
      const tokenBefore = sourceCode.getTokenBefore(member);
      const afterLine = tokenBefore ? tokenBefore.loc.end.line : 0;

      return sourceCode.getCommentsBefore(member).filter((comment) => comment.loc.start.line > afterLine);
    };

    const startLine = (member) => Math.min(member.loc.start.line, member.decorators?.[0]?.loc.start.line ?? Infinity);

    const isSpecial = (member) => leadingComments(member).length > 0 || member.loc.end.line > startLine(member);

    const checkPair = (prev, cur) => {
      const [firstComment] = leadingComments(cur);
      const firstOfCur = firstComment ?? sourceCode.getFirstToken(cur);
      const before = sourceCode.getTokenBefore(firstOfCur, { includeComments: true });
      const gap = sourceCode.text.slice(before.range[1], firstOfCur.range[0]);
      const newlines = gap.split('\n').length - 1;

      if (newlines === 0) {
        return;
      }

      const wanted = isSpecial(prev) || isSpecial(cur) ? 2 : 1;

      if (newlines === wanted) {
        return;
      }

      const indent = gap.slice(gap.lastIndexOf('\n') + 1);

      context.report({
        node: cur,
        messageId: wanted === 2 ? 'blankLineRequired' : 'blankLineForbidden',
        fix: (fixer) => fixer.replaceTextRange([before.range[1], firstOfCur.range[0]], '\n'.repeat(wanted) + indent),
      });
    };

    const checkList = (members, inScope = () => true) => {
      for (let index = 1; index < members.length; index++) {
        const prev = members[index - 1];
        const cur = members[index];

        if (inScope(prev) && inScope(cur)) {
          checkPair(prev, cur);
        }
      }
    };

    return {
      TSInterfaceBody(node) {
        checkList(node.body);
      },
      TSTypeLiteral(node) {
        checkList(node.members);
      },
      ClassBody(node) {
        checkList(node.body, (member) => CLASS_PROPERTY_TYPES.has(member.type));
      },
    };
  },
};

// #1317: a name imported only as a type goes in an `import type` statement of
// its own. `@typescript-eslint/consistent-type-imports` never reports a
// specifier that already says `type`, so this rule moves inline `type`
// specifiers out of a value import into an `import type` statement above it.
// An inline specifier is already erased, so the move is safe even in a file
// whose decorators emit metadata. organize-imports merges a duplicate
// `import type` statement afterwards. A comment inside the braces is reported
// but not fixed, since the rebuilt statements would drop it.
const topLevelTypeImports = {
  meta: {
    type: 'suggestion',
    fixable: 'code',
    schema: [],
    messages: {
      inlineTypeSpecifier:
        'Import types in an `import type { … }` statement of their own, not as inline `type` specifiers (#1317).',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;

    return {
      ImportDeclaration(node) {
        if (node.importKind !== 'value') {
          return;
        }

        const named = node.specifiers.filter((specifier) => specifier.type === 'ImportSpecifier');
        const typeSpecifiers = named.filter((specifier) => specifier.importKind === 'type');

        if (typeSpecifiers.length === 0) {
          return;
        }

        const hasInnerComment = sourceCode.getCommentsInside(node).length > 0;

        context.report({
          node,
          messageId: 'inlineTypeSpecifier',
          fix: hasInnerComment
            ? null
            : (fixer) => {
                // The source, any import attributes and the semicolon, as written.
                const tail = sourceCode.text.slice(node.source.range[0], node.range[1]);
                const withoutType = (specifier) => sourceCode.getText(specifier).replace(/^type\s+/, '');
                const typeStatement = `import type { ${typeSpecifiers.map(withoutType).join(', ')} } from ${tail}`;

                const defaultSpecifier = node.specifiers.find(
                  (specifier) => specifier.type === 'ImportDefaultSpecifier',
                );
                const valueNamed = named.filter((specifier) => specifier.importKind !== 'type');
                const valueParts = [
                  ...(defaultSpecifier ? [sourceCode.getText(defaultSpecifier)] : []),
                  ...(valueNamed.length > 0
                    ? [`{ ${valueNamed.map((specifier) => sourceCode.getText(specifier)).join(', ')} }`]
                    : []),
                ];

                if (valueParts.length === 0) {
                  return fixer.replaceText(node, typeStatement);
                }

                return fixer.replaceText(node, `${typeStatement}\nimport ${valueParts.join(', ')} from ${tail}`);
              },
        });
      },
    };
  },
};

// The decorator settings most tsconfigs here turn on. No ESLint config sets
// `parserOptions.project`, so the parser learns them from `parserOptions` alone.
// Without them `@typescript-eslint/consistent-type-imports` checks files that
// contain a decorator too, and its autofix turns a constructor-injected class
// into `import type`: the emitted metadata becomes `Object`, and Nest DI fails
// at runtime (#1317). With them the rule skips those files entirely.
export const decoratorParserOptions = { emitDecoratorMetadata: true, experimentalDecorators: true };

// Test code may cast; everything else states or drops its casts (#1321). The
// list is spec files, the e2e apps and test support: the image smoke test,
// @bge/testing, the e2e harness in testing-e2e, the DataGateway driver
// contract tests, fixtures, and the live namespace's spec harness (#1534).
export const castExemptFiles = [
  '**/*.spec.ts',
  '**/*.e2e-spec.ts',
  'apps/*-e2e/**',
  'apps/image-smoke/**',
  'libs/common/testing/**',
  'libs/common/testing-e2e/**',
  'libs/gateway/driver/contract-testing/**',
  'apps/api/src/app/gateways/live/testing/**',
  '**/*.fixture.ts',
];

// Interface and type-literal members sort alphabetically (#1374): natural
// order (field2 before field10), case-insensitive, one list per body. Blank
// lines neither partition the sort nor get touched by it; bge/member-blank-lines
// sets them from the sorted order (#1318). The sort is stable, so overloads of
// one name keep their order, and call and construct signatures stay put; the
// rule spec in libs/scripts pins both. Class properties, enums and object
// literals are out of scope: their order reaches runtime or the API's output.
export const sortedMemberOptions = {
  type: 'natural',
  ignoreCase: true,
  partitionByNewLine: false,
  newlinesBetween: 'ignore',
};

export const bgePlugin = {
  meta: { name: 'bge' },
  rules: {
    'member-blank-lines': memberBlankLines,
    'no-dropped-log-error': noDroppedLogError,
    'no-nested-ceiling': noNestedCeiling,
    'no-uncoded-exception-body': noUncodedExceptionBody,
    'top-level-type-imports': topLevelTypeImports,
  },
};

// #145: CI guardrail against NEW hardcoded user-facing strings in libs already
// migrated by #144. These `no-restricted-syntax` selectors flag string/template
// literals passed to a `*Exception(...)` constructor or used as a `message:`
// value — both must instead carry a catalog key via `t()` (exceptions / success
// bodies) or `i18nValidationMessage()` (validators). Opt-in PER LIB: a migrated
// lib's own `eslint.config.mjs` imports this array into a `no-restricted-syntax`
// rule scoped to its source, so the guardrail grows as #144 lands lib-by-lib and
// never red-CIs a lib that hasn't been migrated yet. Genuinely non-user-facing
// cases use an explicit `// eslint-disable-next-line no-restricted-syntax --
// <reason>` escape hatch. A file whose every exception is non-user-facing (the
// transport lib's gRPC interceptors) may instead be listed in that lib's
// `ignores`, with the reason beside it. `raw=/^['"]/` restricts to STRING
// literals (a numeric status code as an exception arg is not flagged);
// namespaced callees (`ns.FooException`) are a known gap — call sites here
// import exceptions directly. `CodedHttpException` is exempt from the two
// exception selectors: its message is typed as a `t()` marker, so `tsc` already
// refuses literal copy there, and the one string it takes is its code (#1260).
//
// The last entry is not about a literal. An `each: true` validator's default
// reads "each value in tags must be a string", and a custom message drops that
// prefix, so such a decorator must name a `validation.each.*` key. Nothing else
// catches a base key there: the copy still reads plausibly.
export const i18nHardcodedStringSelectors = [
  {
    selector: 'NewExpression[callee.name=/Exception$/][callee.name!="CodedHttpException"] > Literal[raw=/^[\'"]/]',
    message:
      "Hardcoded user-facing string in an exception. Use a catalog key: throw new NotFoundException(t('errors.…', { … })). (#144/#145)",
  },
  {
    selector: 'NewExpression[callee.name=/Exception$/][callee.name!="CodedHttpException"] > TemplateLiteral',
    message:
      "Hardcoded user-facing template string in an exception. Move the copy to a catalog key and interpolate via t('errors.…', { … }). (#144/#145)",
  },
  {
    selector: "Property[key.name='message'] > Literal[raw=/^['\"]/]",
    message:
      "Hardcoded user-facing `message:` string. Use a catalog key: t('success.…') for response bodies or i18nValidationMessage('validation.…') on validators. (#144/#145)",
  },
  {
    selector: "Property[key.name='message'] > TemplateLiteral",
    message:
      "Hardcoded user-facing `message:` template string. Move the copy to a catalog key and interpolate via t('…', { … }). (#144/#145)",
  },
  {
    selector:
      "ObjectExpression:has(> Property[key.name='each'][value.value=true]) > Property[key.name='message'] > CallExpression[callee.name='i18nValidationMessage'] > Literal:not([value=/^validation\\.each\\./])",
    message:
      'An `each: true` validator needs a `validation.each.*` key: a custom message drops the "each value in " prefix of the class-validator default. Add the key beside its base one in validation.json. (#144)',
  },
];

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: [
      '**/dist',
      '**/out-tsc',
      // Jest's coverage report and other test runs write here, and it's
      // gitignored. CI runs the tests before lint, so the report's scripts,
      // which open with a bare `/* eslint-disable */`, would reach ESLint (#1321).
      '**/test-output',
      // Generated by the nestjs-i18n CLI and gitignored as of #260 — but still on
      // disk in any workspace that has typechecked or built, so it still reaches
      // ESLint and this entry is still required. Carries its own
      // `/* eslint-disable */`; ignore it here so the unused-disable-directive
      // rule doesn't warn on the generated header.
      '**/i18n.generated.ts',
    ],
  },
  {
    // Must follow the Nx spreads, which set the parser (#1317).
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts'],
    languageOptions: { parserOptions: decoratorParserOptions },
    rules: {
      // A name imported only as a type goes in an `import type` statement of
      // its own (#1317). Files with a decorator are skipped, per the flags above.
      // `typeof import('x')` annotations stay allowed: #1317 is about import
      // statements, and specs use them in `jest.requireActual<…>()`.
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'separate-type-imports', disallowTypeAnnotations: false },
      ],
      'bge/top-level-type-imports': 'error',
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          allow: ['^.*/eslint(\\.base)?\\.config\\.[cm]?[jt]s$'],
          depConstraints: [
            {
              sourceTag: '*',
              onlyDependOnLibsWithTags: ['*'],
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts', '**/*.js', '**/*.jsx', '**/*.cjs', '**/*.mjs'],
    // Override or add rules here
    rules: {
      'no-restricted-imports': ['error', { paths: Object.values(restrictedImportPaths) }],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts', '**/*.js', '**/*.jsx', '**/*.cjs', '**/*.mjs'],
    plugins: {
      bge: bgePlugin,
      '@stylistic': stylistic,
      perfectionist,
      '@eslint-community/eslint-comments': eslintComments,
    },
    rules: {
      // Every if/else/for/while/do body takes braces (#1320). This block comes
      // after the Nx spreads, which pull in eslint-config-prettier's `curly: 0`,
      // so it wins; the 'all' option is one Prettier can print.
      curly: ['error', 'all'],
      // A blank line after every block-like statement, so the end of a block
      // reads as the end of a step (#1319).
      '@stylistic/padding-line-between-statements': ['error', { blankLine: 'always', prev: 'block-like', next: '*' }],
      'perfectionist/sort-interfaces': ['error', sortedMemberOptions],
      'perfectionist/sort-object-types': ['error', sortedMemberOptions],
      // Every eslint-disable comment says why, after ` -- ` (#1321).
      '@eslint-community/eslint-comments/require-description': ['error', { ignore: [] }],
      'bge/member-blank-lines': 'error',
      'bge/no-dropped-log-error': 'error',
      'bge/no-nested-ceiling': 'error',
      'bge/no-uncoded-exception-body': 'error',
    },
  },
  {
    // Outside tests, a value is made to match a type with `satisfies` or an
    // annotation, which the compiler checks, not a cast (#1321). `as const` is
    // not a cast and stays allowed. A cast that has to stay carries a disable
    // comment with its reason.
    //
    // Each project lints through its own config, which spreads this one, and a
    // glob matches relative to the config that loads it. `basePath` anchors this
    // block's globs at the repo root, so `apps/*-e2e/**` means the same thing
    // from every project.
    basePath: import.meta.dirname,
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts'],
    ignores: castExemptFiles,
    rules: { '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }] },
  },
  {
    // Generated and gitignored: Prisma's client and the proto stubs open with a
    // bare `/* eslint-disable */` that every generate rewrites, so they can't
    // carry a reason (#1321). Last, so it wins over the block that turns the rule on.
    files: ['**/src/lib/generated/**', '**/src/gen/**'],
    rules: { '@eslint-community/eslint-comments/require-description': 'off' },
  },
];
