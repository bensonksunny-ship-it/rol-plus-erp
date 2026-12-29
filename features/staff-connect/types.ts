/**
 * ROL Staff Connect domain types.
 * Staff roster and staff attendance are intentionally separate from student
 * class-attendance records used by the existing ERP.
 */

export const STAFF_DAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export type StaffDay = (typeof STAFF_DAYS)[number];
export type StaffRole = "pastor" | "secretary" | "staff";

export interface StaffProfile {
  id: string;
  authUid?: string;
  displayName: string;
  email?: string;
  phone?: string;
  department?: string;
  designation?: string;
  isActive: boolean;
  joiningDate: string; // YYYY-MM-DD, Asia/Kolkata
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface WeeklyOffSchedule {
  id: string;
  staffId: string;
  dayOfWeek: StaffDay;
  effectiveFrom: string; // YYYY-MM-DD, inclusive
  effectiveTo?: string | null; // YYYY-MM-DD, inclusive; null means ongoing
  assignedBy: string;
  createdAt?: unknown;
}

export type StaffAttendanceStatus =
  | "on_time"
  | "late"
  | "on_time_permission"
  | "late_permission_exceeded"
  | "week_off"
  | "leave"
  | "absent";

export interface StaffAttendance {
  id: string;
  staffId: string;
  date: string; // YYYY-MM-DD, Asia/Kolkata
  loginAt?: unknown;
  loginTime?: string; // HH:mm, Asia/Kolkata
  status: StaffAttendanceStatus;
  photoPath?: string;
  permissionId?: string;
  createdAt?: unknown;
}

export type PermissionStatus = "pending" | "approved" | "rejected";

export interface LateLoginPermission {
  id: string;
  staffId: string;
  date: string; // single-date permission
  officialTime: "10:30";
  permittedTime: string; // HH:mm
  reason: string;
  status: PermissionStatus;
  requestedBy?: string;
  approvedBy?: string;
  approvedByRole?: "pastor" | "secretary";
  approvedAt?: unknown;
  createdAt?: unknown;
}

export type PastoralMeetingStatus = "requested" | "scheduled" | "completed" | "missed";

export interface PastoralReviewMeeting {
  id: string;
  staffId: string;
  weekStart: string; // Monday YYYY-MM-DD, Asia/Kolkata
  meetingAt?: unknown;
  status: PastoralMeetingStatus;
  discussionNotes?: string;
  staffFeedback?: string;
  pastorObservations?: string;
  actionPoints?: string[];
  conductedBy?: string;
  approvedBy?: string;
  approvedByRole?: "pastor" | "secretary";
  approvedAt?: unknown;
  createdAt?: unknown;
}
