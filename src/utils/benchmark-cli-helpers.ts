export const MAX_RELATIVE_TIME_VALUE = 36_500;
export const MAX_DAYS_VALUE = 3_650;
const MAX_TIME_FILTER_LENGTH = 64;

const POSITIVE_INT_RE = /^\d{1,16}$/;
const RELATIVE_TIME_RE = /^(\d{1,5})([mhdw])$/i;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](.+))?$/i;
const ISO_TIME_PART_RE =
  /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?: ?(?:(z)|([+-])(\d{2}):?(\d{2})))?$/i;

export interface ParseTimeFilterOptions {
  endOfDayIfDateOnly?: boolean;
  nowMs?: number;
}

export function hasUnsafeControlChars(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

export function parsePositiveInt(
  raw: string,
  max = Number.MAX_SAFE_INTEGER,
): number | null {
  if (!POSITIVE_INT_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) return null;
  return n;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

export function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return false;
  }
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

export function parseTimeFilter(
  raw: string,
  opts: ParseTimeFilterOptions = {},
): number | null {
  if (typeof raw !== "string" || hasUnsafeControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TIME_FILTER_LENGTH) return null;

  const nowMs = opts.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) return null;
  const endOfDayIfDateOnly = opts.endOfDayIfDateOnly ?? false;

  const lower = trimmed.toLowerCase();
  if (lower === "now") {
    return nowMs;
  }
  if (lower === "today" || lower === "yesterday") {
    const d = new Date(nowMs);
    const year = d.getFullYear();
    const month = d.getMonth();
    const day = d.getDate() - (lower === "yesterday" ? 1 : 0);
    const boundary = endOfDayIfDateOnly
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
    const ms = boundary.getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  const relMatch = RELATIVE_TIME_RE.exec(trimmed);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    if (
      !Number.isSafeInteger(amount) ||
      amount < 1 ||
      amount > MAX_RELATIVE_TIME_VALUE
    ) {
      return null;
    }
    const unit = relMatch[2]!.toLowerCase();
    const unitMs =
      unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 7 * 86_400_000;
    const ms = nowMs - amount * unitMs;
    return Number.isFinite(ms) ? ms : null;
  }

  const isoMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!isoMatch) return null;

  const yearStr = isoMatch[1]!;
  const monthStr = isoMatch[2]!;
  const dayStr = isoMatch[3]!;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!isValidCalendarDate(year, month, day)) return null;

  const timePart = isoMatch[4];
  if (timePart === undefined) {
    const normalized = endOfDayIfDateOnly
      ? `${yearStr}-${monthStr}-${dayStr}T23:59:59.999Z`
      : `${yearStr}-${monthStr}-${dayStr}T00:00:00.000Z`;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : null;
  }

  const timeMatch = ISO_TIME_PART_RE.exec(timePart);
  if (!timeMatch) return null;

  const hourStr = timeMatch[1]!;
  const minStr = timeMatch[2]!;
  const secStr = timeMatch[3] ?? "00";
  const fracStr = timeMatch[4];
  const zFlag = timeMatch[5];
  const tzSign = timeMatch[6];
  const tzHourStr = timeMatch[7];
  const tzMinStr = timeMatch[8];

  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  if (hour > 23 || min > 59 || sec > 59) return null;

  let tzPart = "";
  if (zFlag) {
    tzPart = "Z";
  } else if (tzSign && tzHourStr && tzMinStr) {
    const tzHour = Number(tzHourStr);
    const tzMin = Number(tzMinStr);
    if (tzHour > 23 || tzMin > 59) return null;
    tzPart = `${tzSign}${tzHourStr}:${tzMinStr}`;
  }

  const msPart = fracStr ? `.${fracStr.padEnd(3, "0").slice(0, 3)}` : "";
  const normalized = `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minStr}:${secStr}${msPart}${tzPart}`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}
