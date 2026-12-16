import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCheckInDto } from './create-check-in.dto';

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
async function parse(payload: Record<string, unknown>) {
  const dto = plainToInstance(CreateCheckInDto, payload, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return { dto, failed: errors.map((error) => error.property) };
}

describe('CreateCheckInDto (#1748)', () => {
  // No attendee named means checking yourself in, so an empty body is the
  // ordinary request.
  it('takes an empty body, which checks the acting user in (#1748)', async () => {
    const { dto, failed } = await parse({});

    expect(failed).toEqual([]);
    expect(dto.attendeeId).toBeUndefined();
  });

  it('takes the attendee a host checks in (#1748)', async () => {
    const { dto, failed } = await parse({ attendeeId: 'att-1' });

    expect(failed).toEqual([]);
    expect(dto.attendeeId).toBe('att-1');
  });

  // One check-in names one attendee. The pipe's implicit conversion turns any
  // other value into a string before the check runs, and a string that names
  // no attendee of the event answers 404.
  it('refuses a list of attendees (#1748)', async () => {
    await expect(parse({ attendeeId: ['att-1', 'att-2'] })).resolves.toEqual(
      expect.objectContaining({ failed: ['attendeeId'] }),
    );
  });

  // Leaving the attendee out is the only way to check yourself in. A `null`
  // would otherwise be taken for one left out, and check in the caller
  // instead of the attendee they meant (#1748).
  it('refuses a null attendee id (#1748)', async () => {
    await expect(parse({ attendeeId: null })).resolves.toEqual(expect.objectContaining({ failed: ['attendeeId'] }));
  });

  it('refuses an empty attendee id (#1748)', async () => {
    await expect(parse({ attendeeId: '' })).resolves.toEqual(expect.objectContaining({ failed: ['attendeeId'] }));
  });

  // A check-in records when it was made and who made it from the request
  // itself, so neither can be sent (#1748).
  it.each(['checkedInAt', 'checkedInById', 'occurrenceId'])('refuses a body that sends %s (#1748)', async (key) => {
    await expect(parse({ [key]: 'x' })).resolves.toEqual(expect.objectContaining({ failed: [key] }));
  });
});
