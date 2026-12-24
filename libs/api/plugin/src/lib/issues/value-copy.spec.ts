import type { DiagnosticParams } from '@boardgamesempire/plugin-manifest';
import { VALUE_PROBLEMS } from '@boardgamesempire/plugin-manifest';
import { diagnosticMessage, typeCopy, valueProblemCopy } from './value-copy';

describe('diagnosticMessage (#1173)', () => {
  it('shows a list as one line of text, and passes the other values on', () => {
    expect(
      diagnosticMessage('errors.invalid_value.not_allowed', { allowedValues: ['a', 'b'], limit: 2, on: true }),
    ).toMatchObject({ key: 'errors.invalid_value.not_allowed', args: { allowedValues: 'a, b', limit: 2, on: true } });
  });
});

describe('typeCopy (#1173)', () => {
  it.each([
    [['string'], 'type_text'],
    [['number'], 'type_number'],
    [['int'], 'type_integer'],
    [['integer'], 'type_integer'],
    [['boolean'], 'type_boolean'],
    [['array'], 'type_list'],
    [['object'], 'type_object'],
    [['record'], 'type_object'],
    [['null'], 'type_other'],
    [['string', 'null'], 'type_other'],
    [[], 'type_other'],
  ])('%j is %s', (types, key) => {
    expect(typeCopy(types)).toBe(`errors.invalid_value.${key}`);
  });
});

describe('valueProblemCopy (#1173)', () => {
  it.each<[DiagnosticParams, string]>([
    [{ problem: 'type', expected: 'string' }, 'type_text'],
    [{ problem: 'too_small', limit: 1 }, 'minimum'],
    [{ problem: 'too_large', limit: 1 }, 'maximum'],
    [{ problem: 'not_allowed', allowedValues: ['a'] }, 'not_allowed'],
    [{ problem: 'not_allowed', allowedValues: ['a', ''] }, 'other'],
    [{ problem: 'not_allowed' }, 'other'],
    [{ problem: 'something newer' }, 'other'],
    [{}, 'other'],
  ])('%j is %s', (params, key) => {
    expect(valueProblemCopy(params)).toBe(`errors.invalid_value.${key}`);
  });

  it('says something of its own for every problem but the general one', () => {
    const general = VALUE_PROBLEMS.filter(
      (problem) => valueProblemCopy({ problem, allowedValues: ['a'] }) === 'errors.invalid_value.other',
    );

    expect(general).toEqual(['other']);
  });
});
