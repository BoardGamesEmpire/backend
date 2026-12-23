import { Transform } from 'class-transformer';

/**
 * Property decorator that cuts a list longer than `max` to one entry past it
 * (#49). Every validator on a property runs whatever the others say, so
 * `ArrayMaxSize` refuses a list that is too long but doesn't stop the checks
 * beside it: a request body full of entries is still compared pair by pair by
 * `ArrayUnique`, or entered one by one by `ValidateNested`, and holds up the
 * whole process meanwhile. The entry past `max` keeps `ArrayMaxSize` failing,
 * so give both the same `max`.
 *
 * Below `TransformAsSent` or `TransformList`, never above: the highest
 * transform runs first, and those read or build the whole list.
 *
 * @example
 *   @TransformAsSent()
 *   @TransformCutPast(MAX_IDS)
 *   @ArrayMaxSize(MAX_IDS)
 *   @ArrayUnique()
 *   ids!: string[];
 */
export const TransformCutPast = (max: number): PropertyDecorator =>
  Transform(({ value }: { value: unknown }): unknown =>
    Array.isArray(value) && value.length > max ? value.slice(0, max + 1) : value,
  );
