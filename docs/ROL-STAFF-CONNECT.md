# ROL Staff Connect — implementation notes

## Integration target

Repository: `bensonksunny-ship-it/rol-plus-erp`  
Framework: Next.js 14 App Router, React 18, TypeScript  
Existing services: Firebase Authentication, Firestore, Firebase Storage  
Existing dashboard auth: `useAuth()` and `AuthContext`  
Existing ERP attendance is student/class attendance. Staff attendance must use separate collections and must not change student attendance behaviour.

## Agreed operating rules

- Staff size: fewer than 10 initially.
- Work calendar: all seven days, subject to each person's assigned weekly off.
- Official reporting time: 10:30 AM Asia/Kolkata.
- A login at exactly 10:30 AM is on time; any later login is late unless an approved single-date permission applies.
- Staff Secretary assigns each staff member one recurring weekly off day. Assignment is effective-dated; on that day no selfie or attendance submission is required.
- Pastor or Staff Secretary may approve late-login permissions.
- Each active staff member must complete one approved pastoral review meeting per week, Monday through Friday.
- No evening checkout.
- Weekly and monthly reports are required.

## Proposed Firestore collections

- `staffProfiles/{staffId}`: staff roster, optional link to ERP Auth UID.
- `staffWeeklyOffSchedules/{scheduleId}`: effective-dated recurring day-off assignments. Keep old schedules for history; close the previous schedule with an effectiveTo date when changed.
- `staffAttendance/{staffId_YYYY-MM-DD}`: one immutable first-login record per person per India calendar date, photo storage path, verified India-local timestamp, calculated status.
- `staffLateLoginPermissions/{permissionId}`: single-date permitted arrival time, reason, status, approver and approval timestamp.
- `staffPastoralMeetings/{meetingId}`: one approved qualifying meeting per staff member per Monday-starting week, notes, action points and approval metadata.
- `staffAuditLogs/{logId}`: immutable audit entries for schedule changes, permissions, attendance corrections and meeting approvals.

## Important security blocker before production

The repository's current root `firestore.rules` contains a catch-all rule allowing unauthenticated reads and writes to every Firestore document. Adding narrower staff rules alongside that catch-all would not secure the staff data because Firestore allow rules are additive.

Before staff photos, pastoral notes or approvals are stored in production:
1. Replace the catch-all with a complete, tested ruleset for the existing ERP collections and the new staff collections, or move sensitive staff operations behind authenticated server routes using Firebase Admin SDK.
2. Add restrictive Firebase Storage rules for private attendance images.
3. Verify every server route's Firebase ID token and role/capability; Admin SDK bypasses Firestore rules.
4. Enable App Check, validate image MIME type/size, and set photo-retention rules.
5. Test that staff can only see their own records and that only Pastor/Secretary can approve permissions and meetings.

Do not deploy staff data while the catch-all Firestore rule remains active.

## Initial code foundation

- `features/staff-connect/types.ts`: domain types for staff, schedules, attendance, permissions and pastoral reviews.
- `features/staff-connect/date-utils.ts`: India-timezone date helpers, effective-dated weekly-off evaluation, login classification and overdue-week logic.

## Next implementation stages

1. Add Staff Connect navigation and a role/capability gate without changing existing ERP role behaviour.
2. Build the staff directory and effective-dated weekly-off roster.
3. Build secure server-side selfie attendance and private photo storage.
4. Build late-login permission approvals.
5. Build weekly pastoral meeting scheduling and approval.
6. Build weekly/monthly reports and exports.
7. Replace/test global Firestore and Storage security rules before production release.
