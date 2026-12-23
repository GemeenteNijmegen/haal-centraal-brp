export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export const HOUR_SECONDS = HOUR_MS / SECOND_MS;
export const DAY_SECONDS = DAY_MS / SECOND_MS;

/**
 * Date relative to now.
 * @param days number of days from now, negative for the past
 * @returns the resulting date
 */
export function daysFromNow(days: number): Date {
  return new Date(Date.now() + days * DAY_MS);
}

/**
 * Date relative to now.
 * @param hours number of hours from now, negative for the past
 * @returns the resulting date
 */
export function hoursFromNow(hours: number): Date {
  return new Date(Date.now() + hours * HOUR_MS);
}

/**
 * Convert a date to epoch seconds (as used by DynamoDB ttl and validUntil attributes).
 * @param date the date
 * @returns whole seconds since the epoch
 */
export function toEpochSeconds(date: Date): number {
  return Math.floor(date.getTime() / SECOND_MS);
}
