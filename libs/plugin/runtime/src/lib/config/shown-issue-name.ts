import { cutText } from '../cut-text';

/**
 * The longest name a settings issue repeats back (#581, #1173). A declared
 * name is short, but an unknown one is whatever key the client sent, at any
 * length, and the issue reaches the response and the logs.
 */
const ISSUE_NAME_MAX_LENGTH = 64;

/** A name as an issue repeats it: cut to {@link ISSUE_NAME_MAX_LENGTH} characters, marked with `…`. */
export function shownIssueName(name: string): string {
  return name.length > ISSUE_NAME_MAX_LENGTH ? `${cutText(name, ISSUE_NAME_MAX_LENGTH)}…` : name;
}
