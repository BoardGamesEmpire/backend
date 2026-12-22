import { validateSync } from 'class-validator';
import { IsInstantWithOffset } from './is-instant-with-offset';

class Subject {
  @IsInstantWithOffset()
  at: unknown;
}

const failures = (at: unknown): string[] => {
  const subject = Object.assign(new Subject(), { at });

  return validateSync(subject).flatMap((error) => Object.keys(error.constraints ?? {}));
};

describe('IsInstantWithOffset (#1552)', () => {
  it.each(['2026-12-18T12:00:00Z', '2026-12-18T12:00:00.250+02:00'])('passes %s', (at) => {
    expect(failures(at)).toEqual([]);
  });

  it.each(['2026-12-18T12:00:00', '2026-W51-1T12:00Z', 'tomorrow', 5, undefined])('refuses %p', (at) => {
    expect(failures(at)).toEqual(['isInstantWithOffset']);
  });
});
