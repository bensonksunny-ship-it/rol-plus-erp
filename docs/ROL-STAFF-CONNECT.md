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


## Attendance implementation added

- `app/api/staff-connect/attendance/route.ts`: authenticated GET/POST endpoints using Firebase Admin token verification. The server resolves the India-local date/time, checks effective-dated weekly-off schedules before requesting a photo, checks an approved date-specific late permission, and creates one first-login record per staff/day transactionally.
- `app/dashboard/staff-connect/check-in/page.tsx`: mobile-first camera capture and attendance status screen. On assigned weekly-off days the page explicitly states that no selfie is required.
- Attendance images are written to private `staff-attendance/{staffId}/{date}.jpg` storage objects. Client Storage access to that path is denied by `storage.rules`.
- The staff directory supports linking an existing ERP Firebase Auth UID to the staff profile using `authUid`.

### Runtime configuration

The server needs `FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, `FIREBASE_ADMIN_PRIVATE_KEY`, and `FIREBASE_STORAGE_BUCKET` (defaults to `rol-plus-erp.firebasestorage.app`). The service account must have Firestore and Firebase Storage permissions.

### Remaining before staff rollout

- Staff login UID must be linked by the Secretary; unlinked users receive a clear error.
- The capture flow requests a live camera stream, but this is not biometric/liveness verification. A person may still submit an altered image using a modified client; add a trusted device/liveness provider if anti-spoofing is a formal requirement.
- The management roster page still performs client Firestore writes. Do not put real records in production until the catch-all Firestore rule is replaced by a fully tested ruleset or roster writes are moved to verified Admin API routes.
- Add staff-facing permission request UI, Pastor/Secretary approval UI, pastoral review meeting workflow, absent-day finalisation, reports, exports and automated scheduled report delivery.
- Run `npm run typecheck`, `npm run lint`, Firebase Emulator security tests and a mobile-camera test before merging/deployment.
