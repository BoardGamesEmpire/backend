import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateEventPolicyDto } from './update-event-policy.dto';

type PlainPayload = Record<string, unknown>;

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
async function propertiesWithErrors(payload: PlainPayload): Promise<string[]> {
  const dto = plainToInstance(UpdateEventPolicyDto, payload, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return errors.map((error) => error.property);
}

async function constraintsByProperty(payload: PlainPayload): Promise<Record<string, string[]>> {
  const dto = plainToInstance(UpdateEventPolicyDto, payload, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return Object.fromEntries(errors.map((error) => [error.property, Object.keys(error.constraints ?? {})]));
}

describe('UpdateEventPolicyDto', () => {
  // The column can't be null, so `null` answers 400 naming the field rather
  // than reaching the write as a 500 (#796).
  it('refuses null on a column that cannot be null (#796)', async () => {
    await expect(propertiesWithErrors({ allowMemberInvites: null })).resolves.toEqual(['allowMemberInvites']);
  });

  it('accepts null on a nullable column, which clears it (#796)', async () => {
    await expect(propertiesWithErrors({ maxAttendees: null })).resolves.toEqual([]);
  });

  it('refuses a game addition mode that does not exist (#796)', async () => {
    await expect(propertiesWithErrors({ gameAdditionMode: 'Nope' })).resolves.toEqual(['gameAdditionMode']);
  });

  it('accepts the allowed lists, empty ones included (#1268)', async () => {
    await expect(
      propertiesWithErrors({
        allowedPlatformTypes: ['Tabletop'],
        allowedPlatformIds: ['plat-1'],
        allowedCategoryIds: [],
      }),
    ).resolves.toEqual([]);
  });

  it('refuses a platform type that does not exist (#1268)', async () => {
    await expect(propertiesWithErrors({ allowedPlatformTypes: ['Nope'] })).resolves.toEqual(['allowedPlatformTypes']);
  });

  // The column can't be null: an event always says how far its dates may go (#796).
  it('accepts each occurrence override scope, and refuses null or one that does not exist (#796)', async () => {
    for (const occurrenceOverrideScope of ['None', 'TightenOnly', 'Any']) {
      await expect(propertiesWithErrors({ occurrenceOverrideScope })).resolves.toEqual([]);
    }

    await expect(propertiesWithErrors({ occurrenceOverrideScope: null })).resolves.toEqual(['occurrenceOverrideScope']);
    await expect(propertiesWithErrors({ occurrenceOverrideScope: 'Loose' })).resolves.toEqual([
      'occurrenceOverrideScope',
    ]);
  });

  // An event always says who may read and post in its chat (#1544).
  it('accepts each chat access level, and refuses null or one that does not exist (#1544)', async () => {
    for (const field of ['chatReadAccess', 'chatPostAccess']) {
      for (const level of ['AllAttendees', 'Responded', 'MaybeOrAttending', 'Attending']) {
        await expect(propertiesWithErrors({ [field]: level })).resolves.toEqual([]);
      }

      await expect(propertiesWithErrors({ [field]: null })).resolves.toEqual([field]);
      await expect(propertiesWithErrors({ [field]: 'Everyone' })).resolves.toEqual([field]);
    }
  });

  // Implicit conversion would make the string "false" true, so a malformed
  // "false" would leave the chat on instead of being refused (#1544).
  it('accepts the chat switches, and refuses null or a string, rather than reading "false" as true (#1544)', async () => {
    for (const field of ['chatEnabled', 'chatSpectatorsMayPost']) {
      await expect(propertiesWithErrors({ [field]: true })).resolves.toEqual([]);
      await expect(propertiesWithErrors({ [field]: false })).resolves.toEqual([]);
      await expect(propertiesWithErrors({ [field]: null })).resolves.toEqual([field]);
      await expect(propertiesWithErrors({ [field]: 'false' })).resolves.toEqual([field]);
    }
  });

  // An event always says who edits its plays (#2008).
  it('accepts each editing level for plays, and refuses null or one that does not exist (#2008)', async () => {
    for (const playEditing of ['Locked', 'Players', 'Everyone']) {
      await expect(propertiesWithErrors({ playEditing })).resolves.toEqual([]);
    }

    await expect(propertiesWithErrors({ playEditing: null })).resolves.toEqual(['playEditing']);
    await expect(propertiesWithErrors({ playEditing: 'Hosts' })).resolves.toEqual(['playEditing']);
  });

  // The lists are not columns, so there is nothing for null to clear (#1268).
  it('refuses null for each list (#1268)', async () => {
    await expect(
      propertiesWithErrors({ allowedPlatformTypes: null, allowedPlatformIds: null, allowedCategoryIds: null }),
    ).resolves.toEqual(['allowedCategoryIds', 'allowedPlatformTypes', 'allowedPlatformIds']);
  });

  // Each column is a 32-bit Int, so a larger number answers 400 naming the
  // field rather than failing the write as a 500 (#1444).
  it.each([
    'maxAttendees',
    'maxTotalParticipants',
    'fillerMaxPlayTime',
    'voteThresholdValue',
    'voteQuorumValue',
    'votingWindowHours',
  ])('refuses %s past the 32-bit column range (#1444)', async (field) => {
    await expect(constraintsByProperty({ [field]: 2 ** 31 })).resolves.toEqual({ [field]: ['max'] });
    await expect(constraintsByProperty({ [field]: 2 ** 31 - 1 })).resolves.toEqual({});
  });
});
