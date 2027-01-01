import { buildBasePinoOptions, logTap } from '@bge/logger';
import type { Span, SpanContext } from '@opentelemetry/api';
import type { LoggerOptions, TransportTargetOptions } from 'pino';

jest.mock('@opentelemetry/api', () => {
  const actual = jest.requireActual<typeof import('@opentelemetry/api')>('@opentelemetry/api');
  return {
    ...actual,
    trace: {
      ...actual.trace,
      getSpan: jest.fn(),
    },
    context: {
      ...actual.context,
      active: jest.fn(() => ({})),
    },
  };
});

import { trace } from '@opentelemetry/api';
import { buildOtelPinoOptions, otelTraceMixin } from './otel-pino.options';

const getSpanMock = trace.getSpan as jest.Mock;

// Passed explicitly so no assertion depends on whether Jest itself runs on a terminal.
const TERMINAL = { isTTY: true };

const buildSpanContext = (overrides: Partial<SpanContext> = {}): SpanContext => ({
  traceId: 'a'.repeat(32),
  spanId: 'b'.repeat(16),
  traceFlags: 0x01,
  isRemote: false,
  ...overrides,
});

const buildSpan = (spanContext: SpanContext): Span => ({ spanContext: () => spanContext }) as Span;

/**
 * Narrows the loose `LoggerOptions['transport']` to the multi-target
 * shape that {@link buildOtelPinoOptions} always produces. Lets every
 * assertion in this file address `targets` without `any` casts.
 */
const getTargets = (options: LoggerOptions): TransportTargetOptions[] => {
  const transport = options.transport;
  if (transport && typeof transport === 'object' && 'targets' in transport) {
    return transport.targets as TransportTargetOptions[];
  }

  throw new Error('expected transport to expose targets[]');
};

describe('otelTraceMixin', () => {
  beforeEach(() => {
    getSpanMock.mockReset();
  });

  it('returns empty object when no active span', () => {
    getSpanMock.mockReturnValue(undefined);

    expect(otelTraceMixin()).toEqual({});
  });

  it('emits trace_id, span_id, and trace_flags when a span is active', () => {
    getSpanMock.mockReturnValue(buildSpan(buildSpanContext()));

    expect(otelTraceMixin()).toEqual({
      trace_id: 'a'.repeat(32),
      span_id: 'b'.repeat(16),
      trace_flags: '01',
    });
  });

  it('zero-pads trace_flags to two hex characters', () => {
    getSpanMock.mockReturnValue(buildSpan(buildSpanContext({ traceFlags: 0x00 })));

    expect(otelTraceMixin().trace_flags).toBe('00');
  });

  it('renders the full trace_flags byte (0xff)', () => {
    getSpanMock.mockReturnValue(buildSpan(buildSpanContext({ traceFlags: 0xff })));

    expect(otelTraceMixin().trace_flags).toBe('ff');
  });
});

describe('buildOtelPinoOptions', () => {
  describe('composition with @bge/logger base options', () => {
    it('preserves the pino-pretty target inherited from buildBasePinoOptions', () => {
      const targets = getTargets(buildOtelPinoOptions({}, TERMINAL));

      expect(targets.some((t) => t.target === 'pino-pretty')).toBe(true);
    });

    it('passes stdout to the base options (#627)', () => {
      const targets = getTargets(buildOtelPinoOptions({}, { isTTY: false }));

      expect(targets[0].target).toBe('pino/file');
    });

    it('inherits the resolved level from base options at the top level', () => {
      const options = buildOtelPinoOptions({ LOG_LEVEL: 'warn' });

      expect(options.level).toBe('warn');
    });

    it('keeps the base credential redaction (#748)', () => {
      const options = buildOtelPinoOptions({});

      // Asserting the shape too: without it, two undefined values would compare equal.
      expect(options.redact).toEqual(
        expect.objectContaining({ paths: expect.arrayContaining(['req.headers.authorization']) }),
      );
      expect(options.redact).toEqual(buildBasePinoOptions({}).redact);
    });
  });

  // Every process role builds its logger from these options, so without the
  // hook none of them would have a log to follow.
  it("keeps the base options' tap on each log line (#876)", () => {
    const listener = jest.fn();
    const detach = logTap.attach(listener);
    const line = '{"level":30}\n';

    const written = buildOtelPinoOptions({}).hooks?.streamWrite?.(line);
    detach();

    expect(written).toBe(line);
    expect(listener).toHaveBeenCalledWith(line);
  });

  describe('OTel trace correlation', () => {
    it('always sets the trace correlation mixin', () => {
      const options = buildOtelPinoOptions({});

      expect(options.mixin).toBe(otelTraceMixin);
    });
  });

  describe('pino-opentelemetry-transport', () => {
    it('omits the OTLP transport target when OTEL_EXPORTER_OTLP_ENDPOINT is unset', () => {
      const targets = getTargets(buildOtelPinoOptions({}));

      expect(targets.some((t) => t.target === 'pino-opentelemetry-transport')).toBe(false);
    });

    it('appends pino-opentelemetry-transport when OTLP endpoint is set', () => {
      const targets = getTargets(
        buildOtelPinoOptions({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' }, TERMINAL),
      );

      expect(targets.some((t) => t.target === 'pino-opentelemetry-transport')).toBe(true);
    });

    it('appends after the inherited base targets (does not replace them)', () => {
      const targets = getTargets(
        buildOtelPinoOptions({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' }, TERMINAL),
      );

      expect(targets).toHaveLength(2);
      expect(targets[0].target).toBe('pino-pretty');
      expect(targets[1].target).toBe('pino-opentelemetry-transport');
    });

    // The transport spreads `resourceAttributes` as an object, so the raw
    // string became one attribute per character. Its env resource detector
    // already reads OTEL_RESOURCE_ATTRIBUTES, as the span side does (#2108).
    it('leaves OTEL_RESOURCE_ATTRIBUTES to the transport env detector, not resourceAttributes (#2108)', () => {
      const targets = getTargets(
        buildOtelPinoOptions(
          {
            OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
            OTEL_RESOURCE_ATTRIBUTES: 'service.name=bge-api,service.version=1.0.0',
          },
          TERMINAL,
        ),
      );

      const otelTransport = targets.find((t) => t.target === 'pino-opentelemetry-transport');
      expect(otelTransport).toBeDefined();
      expect(otelTransport).not.toHaveProperty('options.resourceAttributes');
    });

    it('applies the resolved level to the OTLP transport target', () => {
      const targets = getTargets(
        buildOtelPinoOptions(
          {
            LOG_LEVEL: 'warn',
            OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
          },
          TERMINAL,
        ),
      );

      for (const target of targets) {
        expect(target.level).toBe('warn');
      }
    });
  });

  describe('env defaulting', () => {
    it('defaults env to process.env when no argument is supplied', () => {
      const originalEndpoint = process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];
      delete process.env['OTEL_EXPORTER_OTLP_ENDPOINT'];

      try {
        const targets = getTargets(buildOtelPinoOptions(undefined, TERMINAL));
        expect(targets).toHaveLength(1);
        expect(targets[0].target).toBe('pino-pretty');
      } finally {
        if (originalEndpoint !== undefined) {
          process.env['OTEL_EXPORTER_OTLP_ENDPOINT'] = originalEndpoint;
        }
      }
    });
  });
});
