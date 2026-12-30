import { Transform } from 'class-transformer';

/** The longest DataGateway or external id an import request may name. */
export const EXTERNAL_ID_MAX_LENGTH = 128;

export const trim = (value: unknown): unknown => (typeof value === 'string' ? value.trim() : value);

/** Trims an id as it is read from the request. */
export const trimmed = Transform(({ value }) => trim(value));
