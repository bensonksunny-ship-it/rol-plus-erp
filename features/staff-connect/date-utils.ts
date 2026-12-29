import {
  STAFF_DAYS,
  type LateLoginPermission,
  type StaffDay,
  type StaffAttendanceStatus,
  type WeeklyOffSchedule,
} from "./types";

export const STAFF_TIME_ZONE = "Asia/Kolkata";
export const OFFICIAL_LOGIN_TIME = "10:30";

function indiaParts(date: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: STAFF_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
  }).formatToParts(date);

  return Object.fromEntries(
    parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]),
  );
}

/** Current calendar date in India, independent of the browser's timezone. */
export function getIndiaDate(date = new Date()): string {
  const parts = indiaParts(date);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function getIndiaWeekday(date = new Date()): StaffDay {
  const weekday = indiaParts(date).weekday;
  return STAFF_DAYS.includes(weekday as StaffDay) ? (weekday as StaffDay) : "Sunday";
}

/** Monday date for the ISO week containing the supplied YYYY-MM-DD date. */
export function getMondayWeekStart(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  const weekday = utc.getUTCDay();
  utc.setUTCDate(utc.getUTCDate() - ((weekday + 6) % 7));
  return [
    utc.getUTCFullYear(),
    String(utc.getUTCMonth() + 1).padStart(2, "0"),
    String(utc.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

/** True when this effective-dated weekly assignment covers the date. */
export function isWeeklyOff(
  date: string,
  weekday: StaffDay,
  schedules: WeeklyOffSchedule[],
): boolean {
  return schedules.some((schedule) =>
    schedule.dayOfWeek === weekday &&
    schedule.effectiveFrom <= date &&
    (!schedule.effectiveTo || schedule.effectiveTo >= date),
  );
}

/**
 * Attendance decision after the server has verified the live photo and
 * supplied the India-local login time. Week-off is checked before photo/login.
 */
export function evaluateStaffLogin(input: {
  date: string;
  weekday: StaffDay;
  loginTime: string;
  schedules: WeeklyOffSchedule[];
  permission?: LateLoginPermission | null;
}): { status: StaffAttendanceStatus; photoRequired: boolean } {
  if (isWeeklyOff(input.date, input.weekday, input.schedules)) {
    return { status: "week_off", photoRequired: false };
  }

  const permission = input.permission;
  if (permission?.status === "approved" && permission.date === input.date) {
    return {
      status: input.loginTime <= permission.permittedTime
        ? "on_time_permission"
        : "late_permission_exceeded",
      photoRequired: true,
    };
  }

  return {
    status: input.loginTime <= OFFICIAL_LOGIN_TIME ? "on_time" : "late",
    photoRequired: true,
  };
}

/** A week is considered overdue after Friday in India. */
export function isPastoralMeetingOverdue(date: string): boolean {
  const [year, month, day] = date.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day));
  return utc.getUTCDay() === 6 || utc.getUTCDay() === 0;
}
