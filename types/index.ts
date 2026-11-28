import type {
  ROLES,
  WINGS,
  USER_STATUS,
  STUDENT_STATUS,
  CENTER_STATUS,
  APPROVAL_STATUS,
  ATTENDANCE_MODE,
} from "@/config/constants";

// ─── Wing ─────────────────────────────────────────────────────────────────────

/**
 * Wing — which of the two music schools a record belongs to.
 *  - "rol_plus"        : ROL+ Music Academy (the original)
 *  - "school_of_music" : Rol's School of Music
 * Documents created before wings existed have no `wing` field and are read as
 * "rol_plus" (see lib/wing.ts wingOf()).
 */
export type Wing = (typeof WINGS)[keyof typeof WINGS];

// ─── Class Type ───────────────────────────────────────────────────────────────

/**
 * Distinguishes how a student attends classes at a center.
 *  - "group"    : student is part of a batch/group class at the center
 *  - "personal" : student has one-on-one / private classes (at the center or elsewhere)
 */
export type ClassType = "group" | "personal";

// ─── Billing Mode ─────────────────────────────────────────────────────────────

/**
 * billingMode — controls how fee collection flows for a student.
 *  - "postpay" : billed first, pays after.
 *                currentBalance > 0  → student owes money.
 *  - "prepay"  : student deposits advance; fee is deducted from that credit.
 *                currentBalance < 0  → credit remaining (shown as advance).
 *                currentBalance > 0  → advance exhausted, now owes.
 */
export type BillingMode = "postpay" | "prepay";

// ─── Primitives ───────────────────────────────────────────────────────────────

export type Role = (typeof ROLES)[keyof typeof ROLES];
export type UserStatus = (typeof USER_STATUS)[keyof typeof USER_STATUS];
export type StudentStatus = (typeof STUDENT_STATUS)[keyof typeof STUDENT_STATUS];
export type CenterStatus = (typeof CENTER_STATUS)[keyof typeof CENTER_STATUS];
export type ApprovalStatus = (typeof APPROVAL_STATUS)[keyof typeof APPROVAL_STATUS];
export type AttendanceMode = (typeof ATTENDANCE_MODE)[keyof typeof ATTENDANCE_MODE];

export type AuditTargetType =
  | "student"
  | "teacher"
  | "center"
  | "finance"
  | "attendance";

// ─── User base (shared fields across all roles) ───────────────────────────────

interface UserBase {
  uid: string;
  email: string;
  displayName: string;
  status: UserStatus;
  /**
   * wing — which music school this account belongs to. Optional in the type
   * because legacy docs predate it; readers should treat a missing value as
   * "rol_plus" (lib/wing.ts wingOf()). Founder accounts are wing-agnostic — the
   * value is a home wing only; cross-wing access comes from the wing.switch
   * capability + useWing().
   */
  wing?: Wing;
  /**
   * roles — per-wing role assignments, e.g. { rol_plus: ["admin", "teacher"], school_of_music: ["teacher"] }.
   * Lets one account hold one or more roles (or none at all) in each wing — e.g. Admin
   * and Teacher at once in the same wing, each granting its own hub/capabilities. Falls
   * back to the legacy scalar `role` (for the account's home `wing`) when a wing has no
   * entry here — see lib/wing.ts getRolesForWing() / getRoleForWing() / getUserWings().
   * A value written before multi-role support (a bare Role string, not an array) is read
   * as a single-role list. Populated going forward by the Founder Users page's "Manage
   * Roles" action; pre-existing accounts have no entries here at all and keep working
   * purely off `role`/`wing`.
   */
  roles?: Partial<Record<Wing, Role[] | Role>>;
  /**
   * createdVia — how this account came to exist:
   *  - "manual" : deliberately added as a system user (Users "+ Add User",
   *               the Teachers "+ Add Teacher" form, or the New Student form).
   *  - "import" : an auto-generated placeholder from a bulk import or an
   *               enrollment/screening wizard (registry import, admissions
   *               wizard, screening "complete admission" enroll) — a business
   *               record in its own module, not a Users-page system user.
   * Absent on docs created before this field existed; treated as "manual" so
   * existing accounts stay visible (see app/dashboard/users/page.tsx).
   */
  createdVia?: "manual" | "import";
  /**
   * loginId — School of Music accounts sign in with this instead of an email.
   * The email stored in Firebase Auth is a synthetic `${loginId}@<domain>`
   * (see config/constants loginIdToAuthEmail); `email` on the doc stays the
   * real contact address. Absent for email-login (ROL+) accounts.
   */
  loginId?: string;
  /**
   * plainPassword — the password last set for this account, stored in clear so
   * the Founder-only Users page can display working credentials for staff.
   * Written on account creation (member / staff / teacher / admin) and on an
   * admin password reset. Absent for accounts created before this field existed
   * and for students (whose password is their admission number). Never exposed
   * outside the Founder Users view.
   */
  plainPassword?: string;
  /**
   * mustResetPassword — the account should be prompted to change its password
   * at next sign-in. Set true when a login is created with a system-assigned
   * initial password (e.g. a student's admission number).
   */
  mustResetPassword?: boolean;
  /**
   * hasLogin — whether this account has a real Firebase Auth account (can
   * sign in). Every account creation flow outside the Users page now creates
   * a profile-only record (this false/absent); a login is provisioned only
   * via the Users page's "Create login" action, which also migrates the doc
   * to a new id equal to the new Auth uid — see
   * services/member/member.service.ts createLoginForUser().
   */
  hasLogin?: boolean;
  lastActivity: string | null;   // ISO — last login or action timestamp
  qrCodeURL: string | null;      // generated QR for identity / attendance scanning
  photoURL?: string | null;      // uploaded profile picture (Firebase Storage download URL)
  createdAt: string;
  updatedAt: string;
}

// ─── Role-discriminated User variants ────────────────────────────────────────

/**
 * StudentUser — centerId and currentBalance are required (non-null).
 * Enforces the 1 student → 1 center rule at the type level.
 */
export interface StudentUser extends UserBase {
  role: typeof ROLES.STUDENT;
  centerId: string;              // required — cannot be null for a student
  currentBalance: number;        // finance source of truth — required
  studentID: string;             // auto-generated: ROL20260001 — system identifier
  admissionNo: string | null;    // optional external/legacy admission number
  studentStatus: StudentStatus;
  /**
   * classType — how the student attends:
   *   "group"    → part of a batch/group class at the center
   *   "personal" → private / one-on-one class (teacher-to-student directly)
   * Both group and personal students can use "monthly" or "per_class" billing.
   * School of Music (wing 2) students are always "group".
   */
  classType: ClassType;
  /**
   * billingMode — how fees are collected for this student.
   * Defaults to "postpay" for existing students without this field.
   * School of Music (wing 2) students are always "prepay".
   */
  billingMode: BillingMode;
  /**
   * monthlyFee — ₹ charged per month when feeCycle === "monthly". Captured at
   * enrolment for School of Music (wing 2); on ROL+ it is set/edited via
   * Finance → "Adjust fee". `feePerClass` is used instead for per-class billing.
   */
  monthlyFee?: number;
  /**
   * batchId — which of the student's centre's named batches (Center.batches)
   * they belong to, e.g. "Batch A" / "Weekend Morning". Null/absent when the
   * centre has no batches defined or the student predates batch tracking —
   * see Registry's Batch column, which falls back to the legacy free-text
   * `batch` field captured at import when this is unset.
   */
  batchId?: string | null;
  /**
   * assignedTeacherUid — only relevant when classType === "personal".
   * Points to the TeacherUser.uid responsible for this student's one-on-one sessions.
   * Null for group students (or when unassigned).
   */
  assignedTeacherUid: string | null;
  /**
   * classDays / classTime — scheduling for personal one-on-one sessions.
   * e.g. classDays: ["Mon","Wed"], classTime: "17:00"
   * Empty array / null for group students.
   */
  classDays: string[];
  classTime: string | null;
  deactivationReason: string | null;
  deactivationRequestedBy: string | null;  // uid of requesting teacher
  deactivationApprovalStatus: ApprovalStatus | null;
  // Break fields — mirrors deactivation pattern
  breakRequestedBy: string | null;        // uid of requesting teacher
  breakRequestedAt: string | null;        // ISO timestamp of request
  breakStartDate: string | null;          // YYYY-MM-DD — date break begins (set on approval)
  breakReason: string | null;
  breakApprovalStatus: ApprovalStatus | null;
  screening?: ScreeningResult | null;
  // Teacher-specific fields excluded entirely
  centerIds?: never;
}

/**
 * TeacherUser — centerIds is required (non-null, managed via centers module).
 */
export interface TeacherUser extends UserBase {
  role: typeof ROLES.TEACHER;
  centerIds: string[];           // required — managed exclusively via centers module
  /** Optional alias shown across the app; `displayName` stays the official full name. See lib/teacherName.ts. */
  preferredName?: string;
  // Student-specific fields excluded entirely
  centerId?: never;
  currentBalance?: never;
  studentStatus?: never;
  deactivationReason?: never;
  deactivationRequestedBy?: never;
  deactivationApprovalStatus?: never;
  breakRequestedBy?: never;
  breakRequestedAt?: never;
  breakStartDate?: never;
  breakReason?: never;
  breakApprovalStatus?: never;
}

/**
 * AdminUser — staff/leadership accounts with no center or student fields.
 * Covers the ROL+ `admin` role and the School of Music `founder` / `director` /
 * `chief_teacher` roles (all share the same shape). `founder` is also the value
 * ROLES.SUPER_ADMIN resolves to.
 */
export interface AdminUser extends UserBase {
  role:
    | typeof ROLES.ADMIN
    | typeof ROLES.FOUNDER
    | typeof ROLES.DIRECTOR
    | typeof ROLES.CHIEF_TEACHER
    | typeof ROLES.OFFICE_MANAGER;   // School of Music office (admissions + finance)
  centerId?: never;
  currentBalance?: never;
  studentStatus?: never;
  deactivationReason?: never;
  deactivationRequestedBy?: never;
  deactivationApprovalStatus?: never;
  breakRequestedBy?: never;
  breakRequestedAt?: never;
  breakStartDate?: never;
  breakReason?: never;
  breakApprovalStatus?: never;
  centerIds?: never;
  childUids?: never;
}

/**
 * ParentUser — Rol's School of Music parent portal. Read-only; sees only the
 * students listed in childUids.
 */
export interface ParentUser extends UserBase {
  role: typeof ROLES.PARENT;
  childUids: string[];           // uids of StudentUser docs this parent may view
  centerId?: never;
  currentBalance?: never;
  studentStatus?: never;
  deactivationReason?: never;
  deactivationRequestedBy?: never;
  deactivationApprovalStatus?: never;
  breakRequestedBy?: never;
  breakRequestedAt?: never;
  breakStartDate?: never;
  breakReason?: never;
  breakApprovalStatus?: never;
  centerIds?: never;
}

/**
 * MemberUser — Rol's School of Music generic account (login-id sign-in).
 * No centre / student / leadership fields.
 */
export interface MemberUser extends UserBase {
  role: typeof ROLES.MEMBER;
  centerId?: never;
  currentBalance?: never;
  studentStatus?: never;
  centerIds?: never;
  childUids?: never;
}

/**
 * Discriminated union — use this as the canonical User type everywhere.
 * TypeScript narrows fields automatically on role check:
 *   if (user.role === "student") → user.centerId is string (not null)
 */
export type User = StudentUser | TeacherUser | AdminUser | ParentUser | MemberUser;

// ─── Center (atomic unit: location + time slot) ───────────────────────────────

export interface Center {
  id: string;
  centerCode: string;            // auto-generated: CTR001, CTR002… — never user-entered
  name: string;
  /** Optional short identifier shown as the card badge, e.g. "Main Branch", "Keyboard Division". */
  subtitle?: string;
  /**
   * classType — ROL+ (wing 1) centre setting: "group" (default) or "personal"
   * (a 1-on-1 class set up as its own centre). Shown on centre cards. With
   * billingMode / feeCycle it is the centre's fee setup; saving the centre with
   * "Also apply to students" ticked copies all three onto its students
   * (applyCentreFeeSetupToStudents). Absent = group / not set. School of Music
   * centres are always group / prepay / monthly and never carry these.
   */
  classType?: "group" | "personal";
  /** ROL+ only: Prepay / Postpay for the centre's students. Absent = not set. */
  billingMode?: "prepay" | "postpay";
  /** ROL+ only: Monthly / Per class for the centre's students. Absent = not set. */
  feeCycle?: "monthly" | "per_class";
  location: string;
  timeSlot: string;              // e.g. "Mon/Wed/Fri 17:00–18:30"
  teacherUid: string;            // exactly one teacher per center
  studentUids: string[];         // fast lookup — mirrors User.centerId assignments
  status: CenterStatus;
  wing?: Wing;                    // owning music school — legacy docs = "rol_plus"
  /**
   * monthlyFee — School of Music (wing 2) standard batch fee in ₹. Pre-fills the
   * per-student Monthly Fee at enrolment (the student value is still editable).
   * Absent on ROL+ / legacy centres.
   */
  monthlyFee?: number;
  /**
   * batches — named sub-schedules within this centre (e.g. "Batch A",
   * "Weekend Morning"), each with its own days/time. Optional: centres that
   * run as a single block don't need any. A student's StudentUser.batchId
   * references one of these by id; Registry's Batch column resolves it.
   */
  batches?: CenterBatch[];
  /**
   * demoClassDate / firstClassDate — ISO "YYYY-MM-DD" (or "" when unset).
   * A centre with a demo date but no first-class date shows a "set first
   * class date" reminder on the Centers dashboard.
   */
  demoClassDate?: string;
  firstClassDate?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CenterBatch {
  id: string;                    // client-generated, unique across all centres
  name: string;                  // e.g. "Batch A", "Weekend Morning"
  daysOfWeek: string[];          // e.g. ["Mon","Wed","Fri"]
  startTime: string;             // "HH:MM"
  endTime: string;               // "HH:MM"
  teacherUid?: string;           // batch teacher; "" / absent = the centre's teacher
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export interface AttendanceRecord {
  id: string;
  centerId: string;
  studentUid: string;            // references StudentUser.uid
  date: string;                  // ISO date string
  present: boolean;
  mode: AttendanceMode;          // "manual" entries are flagged automatically
  markedBy: string;              // uid of teacher or admin
  flagReason: "manual" | "late" | "suspicious" | null;  // null = no flag
  wing?: Wing;                    // owning music school — legacy docs = "rol_plus"
  createdAt: string;
}

// ─── Finance ──────────────────────────────────────────────────────────────────

export interface FinanceRecord {
  id: string;
  studentUid: string;            // references StudentUser.uid
  centerId: string;
  amount: number;
  dueDate: string;
  paidDate: string | null;
  lastPaymentDate: string | null; // last successful payment — separate from paidDate
  status: "paid" | "unpaid" | "overdue";
  alertSent: boolean;            // finance is flexible: alerts only, no blocking
  wing?: Wing;                    // owning music school — legacy docs = "rol_plus"
  createdAt: string;
}

// ─── Syllabus ─────────────────────────────────────────────────────────────────

export interface SyllabusItem {
  id: string;
  centerId: string;
  order: number;                 // sequence is strictly enforced — no skipping
  title: string;
  completedAt: string | null;
  adminOverride: boolean;        // only roles with syllabus.override may set true to skip
  wing?: Wing;                   // owning music school — legacy docs = "rol_plus"
}

// ─── Audit Log ────────────────────────────────────────────────────────────────

export interface AuditLog {
  id: string;
  action: string;
  performedBy: string;           // uid
  initiatorRole: Role;           // role of the user who triggered the action
  targetType: AuditTargetType;   // strict union — no arbitrary strings
  targetId: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

// ─── Screening ────────────────────────────────────────────────────────────────

export type ScreeningTrack =
  // Little Mozarts (Ages 3–6)
  | "Level 1 (Delta Track)"
  | "Level 2 (Epsilon Track)"
  | "Level 3 (Zeta Track)"
  // Fast Track / Rising Stars (Ages 7–30)
  | "Explorer Track"
  | "Achiever Track"
  | "Prodigy Track"
  // Joyful Track (Ages 31+)
  | "Comfort Level"
  | "Harmony Level"
  | "Flow Level"
  // The Creative Track (Sensory/physical support)
  | "Sensory-Friendly Level"
  | "Adaptive Level"
  | "Expression Level"
  // Fast Track Clinical Slabs (detailed assessment)
  | "Zeta Slab"
  | "Epsilon Slab"
  | "Delta Slab";

export type ScreeningType = "little-mozarts" | "fast-track" | "joyful-track" | "creative-track";

export interface ScreeningConfig {
  track:               ScreeningTrack;
  syllabusStrategy:    string;
  metronome:           boolean;
  metronomeBpm:        number | null;
  handIntegration:     "RH Only" | "Hands Separated" | "Hands Together";
  chords:              false | "Basic Blocks" | "Full Harmonies" | "Full Harmonies & Inversions";
  songsheetDifficulty: "Simplified/Rote" | "Standard" | "Standard/Easier" | "Mid-Tier" | "Advanced/16-Bar";
}

export interface ScreeningResult {
  id:              string;
  screeningType:   ScreeningType;
  childName:       string;
  // Little Mozarts interview fields
  languageSkills?: string;
  coreStrengths?:  string;
  motorBaseline?:  string;
  // Fast Track interview fields
  stageReadiness?:     string;
  academicGoals?:      string;
  practiceCommitment?: string;
  // Joyful Track interview fields
  learningMotivation?: string;
  pacingPreference?:   string;
  musicalBackground?:  string;
  // Creative Track interview fields
  sensoryProfile?: string;
  physicalNeeds?:  string;
  learningStyle?:  string;
  // Fast Track clinical assessment grades (H/M/L)
  rhythmSyncGrade?: string;
  dexterityGrade?:  string;
  pitchEchoGrade?:  string;
  // Fast Track v2 (15-mark rubric): Rhythm Sync / Pitch Consciousness / Sheet
  // Tapping. rhythmSyncGrade is shared with v1; dexterity/pitchEcho are v1-only.
  pitchConsciousnessGrade?: string;
  sheetTappingGrade?:       string;
  // Fast Track v3 adds S-4 / S-5.
  attentionSpanGrade?:      string;
  musicalAwarenessGrade?:   string;
  /**
   * Fast Track section marks, total always out of 15.
   *   v3 (sectionMax = 3): five sections × 3 marks.
   *   v2 (no sectionMax):  three sections × 5 marks — attentionSpan /
   *                        musicalAwareness absent. Read via readScreeningMarks().
   */
  screeningScores?: {
    rhythmSync:         number;
    pitchConsciousness: number;
    sheetTapping:       number;
    attentionSpan?:     number;
    musicalAwareness?:  number;
    total:              number;
    sectionMax?:        number;
  };
  // Practical scores
  rhythmScore:     number;
  pitchScore:      number;
  motorScore:      number;
  averageScore:    number;
  config:          ScreeningConfig;
  screenedBy:      string;
  screenedAt:      string;
  studentId:       string | null;
  wing?:           Wing;   // owning music school — legacy docs = "rol_plus"
}

// ─── Auth Session ─────────────────────────────────────────────────────────────

export interface AuthSession {
  user: User;
  token: string;
}

// ─── Type guards ──────────────────────────────────────────────────────────────

export function isStudent(user: User): user is StudentUser {
  return user.role === "student";
}

export function isTeacher(user: User): user is TeacherUser {
  return user.role === "teacher";
}

/**
 * isAdmin — any staff/leadership account (no centre/student fields).
 * Covers founder, admin, director, chief_teacher. Also matches the legacy
 * "super_admin" value in case a doc slips through before backfill.
 */
export function isAdmin(user: User): user is AdminUser {
  return (
    user.role === "admin" ||
    user.role === "founder" ||
    user.role === "director" ||
    user.role === "chief_teacher" ||
    (user.role as string) === "super_admin"
  );
}

export function isFounder(user: User): user is AdminUser {
  return user.role === "founder" || (user.role as string) === "super_admin";
}

export function isParent(user: User): user is ParentUser {
  return user.role === "parent";
}

export function isMember(user: User): user is MemberUser {
  return user.role === "member";
}