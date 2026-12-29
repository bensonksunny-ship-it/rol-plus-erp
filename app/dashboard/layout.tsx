"use client";

import { useState, useEffect, useRef, useMemo, useCallback, type ReactNode } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import { collection, getDocs, query, where } from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { useAuth } from "@/hooks/useAuth";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useWing } from "@/hooks/useWing";
import { useRoleHub } from "@/hooks/useRoleHub";
import { clearPersistedSession, signOut } from "@/services/firebase/auth.service";
import ThemeToggle from "@/components/layout/ThemeToggle";
import { expireEndedBreaks } from "@/services/student/break.service";
import { startUsageTracking } from "@/services/usage/usage.service";
import NotificationBell from "@/components/notifications/NotificationBell";
import { ROLES, WINGS, WING_LABELS } from "@/config/constants";
import { CAPABILITIES, type Capability } from "@/config/permissions";
import type { Role } from "@/types";

// ─── Alert count hook ──────────────────────────────────────────────────────────
function useAlertCount(enabled: boolean): number {
  const [count, setCount] = useState(0);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    async function fetchAlerts() {
      if (!enabledRef.current) { setCount(0); return; }
      try {
        const snap = await getDocs(
          query(collection(db, "alerts"), where("status", "==", "active"))
        );
        setCount(snap.size);
      } catch { /* silent */ }
    }
    fetchAlerts();
    const id = setInterval(fetchAlerts, 60_000);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return count;
}

// ─── Nav config ───────────────────────────────────────────────────────────────
// Visibility rule: an item shows when the user's role is in `roles` AND — when
// `capability` is set — the user holds (one of) that capability. The Founder
// holds every capability and ROL+ `admin` holds every ROL+ capability, so the
// capability gate only ever narrows the two School-of-Music leadership roles.
interface NavItem {
  label:        string;
  icon:         string;
  href:         string | ((uid: string, role: string) => string);
  matchPrefix?: string;
  roles:        string[];
  capability?:  Capability | Capability[];
  /** When set, the item only shows while this wing is active. */
  wing?:        string;
}

interface NavGroup {
  label: string;
  icon:  string;
  items: NavItem[];
}

const C = CAPABILITIES;

// Roles that see the operational / leadership dashboard.
const LEADERSHIP: string[] = [ROLES.FOUNDER, ROLES.ADMIN, ROLES.DIRECTOR, ROLES.CHIEF_TEACHER];
// School of Music Office Manager — Admissions, Finance, Registry (view), Export.
const OFFICE: string = ROLES.OFFICE_MANAGER;

const NAV_TOP: NavItem[] = [
  // Leadership (Founder / Admin / Director / Chief Teacher)
  { label: "Founder Suite", icon: "👑", href: "/dashboard/founder",  roles: [ROLES.FOUNDER], matchPrefix: "/dashboard/founder" },
  { label: "Center Suite", icon: "⊞", href: "/dashboard",            roles: LEADERSHIP, capability: C.DASHBOARD_VIEW },
  { label: "Enrollments",  icon: "🏫", href: "/dashboard/enrollments", roles: LEADERSHIP, capability: [C.CENTRES_MANAGE, C.CENTRES_EDIT_SCHEDULE, C.STUDENTS_VIEW_ALL, C.STUDENTS_MANAGE, C.STAFF_VIEW], matchPrefix: "/dashboard/enrollments,/dashboard/centers,/dashboard/students,/dashboard/teachers" },
  { label: "Attendance",   icon: "✓",  href: "/dashboard/attendance", roles: LEADERSHIP, capability: C.ATTENDANCE_VIEW_ALL },
  { label: "Staff Connect", icon: "👥", href: "/dashboard/staff-connect", roles: LEADERSHIP, capability: C.STAFF_VIEW, matchPrefix: "/dashboard/staff-connect" },
  { label: "Syllabus",     icon: "📚", href: "/dashboard/syllabus",   roles: LEADERSHIP, capability: C.SYLLABUS_MANAGE },
  // Teacher
  { label: "Faculty Suite", icon: "🎓", href: "/dashboard/teacher",    roles: [ROLES.TEACHER], matchPrefix: "/dashboard/teacher" },
  { label: "My Classes",    icon: "📋", href: "/dashboard/my-classes", roles: [ROLES.TEACHER] },
  // Student
  { label: "Learner's Suite", icon: "🎓", href: "/dashboard/student", roles: [ROLES.STUDENT] },
  {
    label: "Quest", icon: "📚",
    href: (uid) => `/dashboard/student-syllabus/${uid}`,
    matchPrefix: "/dashboard/student-syllabus",
    roles: [ROLES.STUDENT],
  },
  { label: "Fees",   icon: "₹",  href: "/dashboard/my-fees",         roles: [ROLES.STUDENT] },
  { label: "Streak", icon: "🔥", href: "/dashboard/my-attendance",   roles: [ROLES.STUDENT] },
  { label: "Badges",     icon: "🏅", href: "/dashboard/my-achievements", roles: [ROLES.STUDENT] },
  // Parent
  { label: "My Family", icon: "👪", href: "/dashboard/parent", roles: [ROLES.PARENT], matchPrefix: "/dashboard/parent" },
  // Member (generic School of Music account)
  { label: "My Account", icon: "👤", href: "/dashboard/account", roles: [ROLES.MEMBER], matchPrefix: "/dashboard/account" },
  // ROL+: Screening hub (screening + applications). School of Music: the
  // Admissions page (applications list + Fast-Track wizard, all in one).
  // Same admissions system in both wings (screening lives inside Admissions);
  // the old ROL+ /dashboard/screening hub stays reachable by URL, off the menu.
  { label: "Admissions", icon: "📝", href: "/dashboard/admissions", roles: [...LEADERSHIP, OFFICE, ROLES.TEACHER], capability: C.SCREENING_MANAGE, matchPrefix: "/dashboard/admissions,/dashboard/screening" },
  { label: "Registry",   icon: "📖", href: "/dashboard/registry",   roles: [...LEADERSHIP, OFFICE], capability: C.STUDENTS_VIEW_ALL, matchPrefix: "/dashboard/registry" },
  { label: "Finance", icon: "₹", href: "/dashboard/finance", roles: [...LEADERSHIP, OFFICE], capability: C.FINANCE_VIEW },
  // Founder + Chief Teacher (lower-level accounts only) — kept last in the sidebar.
  { label: "Users",        icon: "🧑‍💻", href: "/dashboard/users", roles: [ROLES.FOUNDER, ROLES.CHIEF_TEACHER], capability: C.USERS_MANAGE, matchPrefix: "/dashboard/users" },
];

const NAV_GROUPS: NavGroup[] = [
  {
    label: "Insights & Reports", icon: "📊",
    items: [
      { label: "Analytics",    icon: "📊", href: "/dashboard/analytics",      roles: LEADERSHIP, capability: C.ANALYTICS_VIEW },
      { label: "Leaderboards", icon: "🏆", href: "/dashboard/leaderboards",   roles: LEADERSHIP, capability: C.LEADERBOARDS_VIEW },
      { label: "My Score",     icon: "⭐", href: "/dashboard/teacher-score",  roles: LEADERSHIP, capability: C.TEACHER_SCORE_VIEW_ALL },
      { label: "Reports",      icon: "📄", href: "/dashboard/reports",         roles: [OFFICE], capability: C.REPORTS_VIEW },
      { label: "Export",       icon: "⬇", href: "/dashboard/export",          roles: [...LEADERSHIP, OFFICE], capability: C.EXPORT_DATA },
    ],
  },
  {
    label: "System Admin", icon: "⚙️",
    items: [
      { label: "Alerts",     icon: "🔔", href: "/dashboard/alerts",     roles: LEADERSHIP, capability: C.ALERTS_VIEW },
      { label: "Audit Logs", icon: "📋", href: "/dashboard/audit-logs", roles: LEADERSHIP, capability: C.AUDIT_VIEW },
      { label: "History",    icon: "🕐", href: "/dashboard/history",    roles: LEADERSHIP, capability: C.AUDIT_VIEW },
    ],
  },
];

/** Sidebar block colour per menu item ("r g b"), same for every role. */
const NAV_RGB: Record<string, string> = {
  "Founder Suite": "217 119 6",  "Center Suite": "79 70 229",  "Enrollments": "8 145 178",
  "Attendance": "22 163 74",     "Staff Connect": "13 148 136", "Syllabus": "124 58 237",     "Faculty Suite": "79 70 229",
  "My Classes": "8 145 178",     "Learner's Suite": "79 70 229", "Quest": "124 58 237",
  "Fees": "22 163 74",           "Streak": "234 88 12",        "Badges": "217 119 6",
  "My Family": "219 39 119",     "My Account": "8 145 178",    "Admissions": "219 39 119",
  "Registry": "13 148 136",      "Users": "71 85 105",         "Finance": "22 163 74",
  "Analytics": "37 99 235",      "Leaderboards": "217 119 6",  "My Score": "202 138 4",
  "Reports": "8 145 178",        "Export": "71 85 105",        "Alerts": "220 38 38",
  "Audit Logs": "71 85 105",     "History": "100 116 139",
};
const navRgb = (label: string) => ({ ["--nav-rgb" as string]: NAV_RGB[label] ?? "79 70 229" }) as React.CSSProperties;

/** Shared visibility test for a nav item. */
function navVisible(item: NavItem, role: string, caps: Set<Capability>, wing: string): boolean {
  if (!item.roles.includes(role)) return false;
  if (item.wing && item.wing !== wing) return false;
  if (!item.capability) return true;
  const list = Array.isArray(item.capability) ? item.capability : [item.capability];
  return list.some((c) => caps.has(c));
}

const BOTTOM_NAV_LABELS = ["Center Suite", "Learner's Suite", "Quest", "Fees", "Streak", "Badges", "Attendance", "Enrollments", "Faculty Suite", "My Classes", "My Family", "Screening", "Admissions", "Registry"];

interface ResolvedNavItem extends NavItem {
  resolvedHref: string;
}

interface ResolvedNavGroup extends NavGroup {
  visibleItems: ResolvedNavItem[];
}

// ─── Accordion nav groups (module-level — must not be redefined per render,
// otherwise React treats every render as a brand-new component type and
// unmounts/remounts the whole nav tree on every click, e.g. every navigation) ──
function NavGroups({
  topNavItems,
  visibleGroups,
  isActive,
  openGroups,
  setOpenGroups,
  alertCount,
  onNavigate,
  pendingHref,
  onStartNav,
}: {
  topNavItems:   ResolvedNavItem[];
  visibleGroups: ResolvedNavGroup[];
  isActive:      (item: ResolvedNavItem) => boolean;
  openGroups:    Set<string>;
  setOpenGroups: (updater: (prev: Set<string>) => Set<string>) => void;
  alertCount:    number;
  onNavigate?:   () => void;
  /** Item the user just clicked, until its page opens — highlighted at once. */
  pendingHref:   string | null;
  onStartNav:    (href: string) => void;
}) {
  // While a click is in flight the clicked item is the highlighted one.
  const shown = (item: ResolvedNavItem) => (pendingHref ? pendingHref === item.resolvedHref : isActive(item));
  return (
    <>
      {topNavItems.map(item => {
        const active = shown(item);
        const loading = pendingHref === item.resolvedHref;
        return (
          <Link
            key={item.resolvedHref}
            href={item.resolvedHref}
            prefetch={true}
            onClick={() => { onStartNav(item.resolvedHref); onNavigate?.(); }}
            aria-busy={loading || undefined}
            aria-current={active ? "page" : undefined}
            className={`rl-nav-block${active ? " rl-on" : ""}`}
            style={navRgb(item.label)}
          >
            <span style={s.navLabel}>{item.label}</span>
            {loading && <span className="rl-nav-spin" aria-hidden />}
          </Link>
        );
      })}
      {visibleGroups.map((group) => {
        const isOpen    = openGroups.has(group.label);
        const hasActive = group.visibleItems.some(item => shown(item));

        return (
          <div key={group.label} style={s.groupWrap}>
            {/* Group header toggle */}
            <button
              onClick={() =>
                setOpenGroups(prev => {
                  const next = new Set(prev);
                  next.has(group.label) ? next.delete(group.label) : next.add(group.label);
                  return next;
                })
              }
              aria-expanded={isOpen}
              className={`rl-nav-section${hasActive ? " rl-has-active" : ""}`}
            >
              <span style={{ order: 1 }}>{group.label}</span>
              <span aria-hidden style={{ ...s.groupChevron, order: 3, ...(isOpen ? s.groupChevronOpen : {}) }}>›</span>
            </button>

            {/* Collapsible items */}
            {isOpen && (
              <div style={s.groupItems}>
                {group.visibleItems.map(item => {
                  const active = shown(item);
                  const loading = pendingHref === item.resolvedHref;
                  return (
                    <Link
                      key={item.resolvedHref}
                      href={item.resolvedHref}
                      prefetch={true}
                      onClick={() => { onStartNav(item.resolvedHref); onNavigate?.(); }}
                      aria-busy={loading || undefined}
                      aria-current={active ? "page" : undefined}
                      className={`rl-nav-block rl-sub${active ? " rl-on" : ""}`}
                      style={navRgb(item.label)}
                    >
                      <span style={s.navLabel}>{item.label}</span>
                      {item.label === "Alerts" && alertCount > 0 && (
                        <span style={{ ...s.navBadge, ...(active ? { background: "#fff", color: "#dc2626" } : {}) }}>{alertCount}</span>
                      )}
                      {loading && <span className="rl-nav-spin" aria-hidden />}
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

// ─── Wing switcher — shown to anyone who can view more than one wing ──────────
// (Founder, via wing.switch; or a staff member holding roles in both wings.)
function WingSwitcher({ wing, wings, onChange }: { wing: string; wings: string[]; onChange: (w: string) => void }) {
  return (
    <label style={ws.wrap}>
      <span style={ws.caption}>Wing</span>
      <select
        value={wing}
        onChange={(e) => onChange(e.target.value)}
        style={ws.select}
        aria-label="Active wing"
      >
        {wings.map(w => <option key={w} value={w}>{WING_LABELS[w] ?? w}</option>)}
      </select>
    </label>
  );
}

const ws: Record<string, React.CSSProperties> = {
  wrap:    { display: "flex", flexDirection: "column", gap: 5, padding: "10px 14px 4px" },
  caption: { fontSize: 10, fontWeight: 800, letterSpacing: "0.09em", textTransform: "uppercase", color: "var(--color-text-muted)" },
  select:  {
    width: "100%", height: 38, fontSize: 13, fontWeight: 700, padding: "0 10px", borderRadius: 10,
    border: "1px solid var(--color-border)", background: "var(--color-surface-2)",
    color: "var(--color-text-primary)", cursor: "pointer", fontFamily: "inherit",
  },
};

// ─── Role/hub switcher — shown to anyone holding more than one role in the
// active wing (e.g. both Admin and Teacher). Each role has its own hub —
// switching navigates there, it doesn't just relabel the current page.
const ROLE_LABEL: Record<string, string> = {
  [ROLES.FOUNDER]: "Founder",
  [ROLES.ADMIN]: "Admin",
  [ROLES.DIRECTOR]: "Director",
  [ROLES.CHIEF_TEACHER]: "Chief Teacher",
  [ROLES.TEACHER]: "Teacher",
  [ROLES.STUDENT]: "Student",
  [ROLES.PARENT]: "Parent",
  [ROLES.MEMBER]: "Member",
  [ROLES.OFFICE_MANAGER]: "Office Manager",
};

function RoleHubSwitcher({ role, roles, onChange }: { role: string; roles: string[]; onChange: (r: string) => void }) {
  return (
    <label style={ws.wrap}>
      <span style={ws.caption}>Hub</span>
      <select
        value={role}
        onChange={(e) => onChange(e.target.value)}
        style={ws.select}
        aria-label="Active hub"
      >
        {roles.map(r => <option key={r} value={r}>{ROLE_LABEL[r] ?? r}</option>)}
      </select>
    </label>
  );
}

// ─── Layout ───────────────────────────────────────────────────────────────────
export default function DashboardLayout({ children }: { children: ReactNode }) {
  const { user, loading, capabilities } = useAuth();
  // Breaks are at most 3 months: once per browser session (per day), staff
  // opening the dashboard end any break whose end date has passed.
  useEffect(() => {
    if (!user || user.role === ROLES.STUDENT) return;
    const key = `breakSweep:${new Date().toISOString().slice(0, 10)}`;
    try { if (sessionStorage.getItem(key)) return; sessionStorage.setItem(key, "1"); } catch { /* private mode */ }
    expireEndedBreaks({ uid: user.uid, role: user.role })
      .catch(err => console.warn("[break] expiry sweep failed:", err));
  }, [user]);
  const { wing, canSwitch: canSwitchWing, setWing, availableWings } = useWing();
  const { role: activeRole, canSwitch: canSwitchRole, setRole: setActiveRole, availableRoles } = useRoleHub();
  // Staff app usage (Founder Suite → Staff App Usage): minutes of active use per day/wing/role.
  const usageRole = (activeRole ?? user?.role ?? "") as string;
  useEffect(() => {
    if (!user?.uid || !usageRole || !wing) return;
    return startUsageTracking({ uid: user.uid, name: user.displayName || "—", role: usageRole, wing });
  }, [user?.uid, user?.displayName, usageRole, wing]);
  const router            = useRouter();
  const pathname          = usePathname();
  const isMobile          = useIsMobile();
  const [drawerOpen,  setDrawerOpen]  = useState(false);
  const [openGroups,  setOpenGroups]  = useState<Set<string>>(new Set());
  // Instant click feedback: the clicked menu item lights up (with a spinner) and a
  // progress bar runs along the top until the new page's URL is reached.
  const [pendingHref, setPendingHref] = useState<string | null>(null);
  useEffect(() => { setPendingHref(null); }, [pathname]);
  useEffect(() => {
    if (!pendingHref) return;
    const t = setTimeout(() => setPendingHref(null), 30_000);   // never stick if a navigation is abandoned
    return () => clearTimeout(t);
  }, [pendingHref]);
  const startNav = useCallback((href: string) => {
    if (href.split("?")[0] !== pathname) setPendingHref(href);
  }, [pathname]);
  const redirectingRef  = useRef(false);
  const hasRestoredRef  = useRef(false);

  const canSeeAlerts = capabilities.has(CAPABILITIES.ALERTS_VIEW);
  const alertCount   = useAlertCount(canSeeAlerts);

  // Exact duplicate students (same admission no. + name) merge on their own —
  // the user asked for it (2026-10-02). Leadership sessions trigger it; the
  // service's lock keeps it to one run per 6 h across everyone, logs it, and
  // archives (never deletes) the merged copies.
  const autoMergeRef = useRef(false);
  useEffect(() => {
    const r = user?.role as string | undefined;
    const lead = r === ROLES.FOUNDER || r === "super_admin" || r === ROLES.ADMIN || r === ROLES.DIRECTOR;
    if (!user?.uid || !lead || autoMergeRef.current) return;
    autoMergeRef.current = true;
    import("@/services/dedup/autoMerge.service")
      .then(m => m.runAutoMerge(user.uid))
      .then(res => { if (res) console.info("[autoMerge]", res); })
      .catch(e => console.warn("[autoMerge]", e));
  }, [user?.uid, user?.role]);

  // Roles that live on the leadership dashboard (never bounced off /dashboard).
  const isLeadershipRole = !!user && LEADERSHIP.includes(user.role);
  const isStaffPersistRole = user?.role === ROLES.ADMIN || user?.role === ROLES.FOUNDER
    || user?.role === ROLES.DIRECTOR || user?.role === ROLES.CHIEF_TEACHER;

  useEffect(() => {
    if (loading) return;
    if (!user) {
      if (redirectingRef.current) return;
      redirectingRef.current = true;
      clearPersistedSession();
      router.replace("/login");
      return;
    }
    if (user.role === ROLES.TEACHER && pathname === "/dashboard") {
      router.replace("/dashboard/teacher");
    }
    if (user.role === ROLES.STUDENT && pathname === "/dashboard") {
      router.replace("/dashboard/student");
    }
    if (user.role === ROLES.PARENT && pathname === "/dashboard") {
      router.replace("/dashboard/parent");
    }
    if (user.role === ROLES.MEMBER && pathname === "/dashboard") {
      router.replace("/dashboard/account");
    }
    if (user.role === ROLES.OFFICE_MANAGER && pathname === "/dashboard") {
      router.replace("/dashboard/admissions");
    }
  }, [loading, user, pathname, router]);

  // Switching hubs lands on the shared /dashboard route, which the effect
  // above then routes onward to that role's specific hub (Teacher/Student/
  // Parent/Member) or leaves in place for leadership roles. Navigating away
  // from the current page first avoids ProtectedRoute bouncing to /login
  // because the new role isn't in the current page's allowed list.
  const handleRoleSwitch = useCallback((r: string) => {
    setActiveRole(r as Role);
    router.replace("/dashboard");
  }, [setActiveRole, router]);

  // Save current path so leadership roles can resume after reopening
  useEffect(() => {
    if (!user) return;
    if (!isStaffPersistRole) return;
    if (pathname === "/dashboard") return;
    const save = () => localStorage.setItem("rol_nav", JSON.stringify({ path: pathname, ts: Date.now() }));
    save();
    const onHide = () => { if (document.visibilityState === "hidden") save(); };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [pathname, user]);

  // Restore last path if app reopened within 5 minutes
  useEffect(() => {
    if (hasRestoredRef.current || loading || !user) return;
    if (!isStaffPersistRole) return;
    if (pathname !== "/dashboard") return;
    hasRestoredRef.current = true;
    try {
      const raw = localStorage.getItem("rol_nav");
      if (!raw) return;
      const { path, ts } = JSON.parse(raw) as { path: string; ts: number };
      if (path && path !== "/dashboard" && Date.now() - ts < 300_000) {
        router.replace(path);
      }
    } catch { /* ignore */ }
  }, [loading, user, pathname, router]);

  // Auto-open the group containing the active item whenever pathname changes
  useEffect(() => {
    if (!user) return;
    const { role, uid } = user;
    for (const group of NAV_GROUPS) {
      const hasActive = group.items
        .filter(item => navVisible(item, role, capabilities, wing))
        .some(item => {
          const href = typeof item.href === "function" ? item.href(uid, role) : item.href;
          if (pathname === href) return true;
          const prefixes = (item.matchPrefix ?? href).split(",");
          return prefixes.some(p => p !== "/dashboard" && pathname.startsWith(p));
        });
      if (hasActive) {
        setOpenGroups(prev => prev.has(group.label) ? prev : new Set([...prev, group.label]));
        break;
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, user?.uid, user?.role, capabilities, wing]);

  // ── Derived nav data ────────────────────────────────────────────────────────
  // These hooks must run on every render (including the loading/no-user renders
  // below) — hooks can't be called conditionally, so each guards on `user` internally
  // rather than living after the early returns.

  // Flat list — used for pageTitle, bottomNav, isActive
  const visibleNav = useMemo(() => (
    !user ? [] : [...NAV_TOP, ...NAV_GROUPS.flatMap(g => g.items)]
      .filter(item => navVisible(item, user.role, capabilities, wing))
      .map(item => ({
        ...item,
        resolvedHref: typeof item.href === "function"
          ? item.href(user.uid, user.role)
          : item.href,
      }))
  ), [user, capabilities, wing]);

  // Top-level standalone items (rendered above accordion groups)
  const topNavItems = useMemo(() => (
    !user ? [] : NAV_TOP
      .filter(item => navVisible(item, user.role, capabilities, wing))
      .map(item => ({
        ...item,
        resolvedHref: typeof item.href === "function"
          ? item.href(user.uid, user.role)
          : item.href,
      }))
  ), [user, capabilities, wing]);

  // Grouped list — used for the accordion sidebar
  const visibleGroups: ResolvedNavGroup[] = useMemo(() => (
    !user ? [] : NAV_GROUPS
      .map(group => ({
        ...group,
        visibleItems: group.items
          .filter(item => navVisible(item, user.role, capabilities, wing))
          .map(item => ({
            ...item,
            resolvedHref: typeof item.href === "function"
              ? item.href(user.uid, user.role)
              : item.href,
          })),
      }))
      .filter(g => g.visibleItems.length > 0)
  ), [user, capabilities, wing]);

  const isActive = useCallback((item: ResolvedNavItem): boolean => {
    if (pathname === item.resolvedHref) return true;
    const prefixes = (item.matchPrefix ?? item.resolvedHref).split(",");
    return prefixes.some(p => p !== "/dashboard" && pathname.startsWith(p));
  }, [pathname]);

  async function handleSignOut() {
    await signOut();
    router.replace("/login");
  }

  if (loading) {
    return (
      <div style={{ height: "100dvh", background: "var(--color-bg)", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div style={s.loadingPulse} />
      </div>
    );
  }

  if (!user) {
    return <div style={{ height: "100dvh", background: "var(--color-bg)" }} />;
  }

  const pageTitle = visibleNav.find(isActive)?.label ?? "Dashboard";
  const initials  = user.displayName.charAt(0).toUpperCase();
  const roleLabel = user.role.replace(/_/g, " ");

  const bottomNav = BOTTOM_NAV_LABELS
    .map(label => visibleNav.find(i => i.label === label))
    .filter((i): i is (typeof visibleNav)[number] => i !== undefined);

  // ── MOBILE ─────────────────────────────────────────────────────────────────
  if (isMobile) {
    return (
      <div style={s.mobileShell}>
        <header style={s.mobileTopbar}>
          <button onClick={() => setDrawerOpen(true)} style={s.hamburger} aria-label="Open menu">
            <span style={s.hLine} /><span style={s.hLine} /><span style={s.hLine} />
          </button>
          <div style={s.mobileCenter}>
            <span style={s.mobileLogo}>ROL<span style={{ color: "var(--color-accent)" }}>·</span>Plus</span>
            <span style={s.mobilePageTitle}>{pageTitle}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <NotificationBell />
            {canSeeAlerts && alertCount > 0 && (
              <Link href="/dashboard/alerts" style={s.alertBubble}>
                🔔<span style={s.alertBadge}>{alertCount}</span>
              </Link>
            )}
            <div style={s.avatar}>{initials}</div>
          </div>
        </header>

        {drawerOpen && <div style={s.overlay} onClick={() => setDrawerOpen(false)} />}

        <aside style={{ ...s.drawer, transform: drawerOpen ? "translateX(0)" : "translateX(-110%)" }}>
          <div style={s.drawerHead}>
            <div style={s.brandRow}>
              <div style={s.logoBox}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                  <path d="M9 18V5l12-2v13" stroke="#f59e0b" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                  <circle cx="6" cy="18" r="3" stroke="#f59e0b" strokeWidth="1.8"/>
                  <circle cx="18" cy="16" r="3" stroke="#f59e0b" strokeWidth="1.8"/>
                </svg>
              </div>
              <div>
                <div style={s.logoText}>ROL's Plus</div>
                <div style={s.roleTag}>{roleLabel}</div>
              </div>
            </div>
            <button onClick={() => setDrawerOpen(false)} style={s.closeBtn}>✕</button>
          </div>
          {canSwitchWing && <WingSwitcher wing={wing} wings={availableWings} onChange={(w) => setWing(w as typeof wing)} />}
          {canSwitchRole && activeRole && <RoleHubSwitcher role={activeRole} roles={availableRoles} onChange={handleRoleSwitch} />}
          <nav style={s.drawerNav}>
            <NavGroups
              topNavItems={topNavItems}
              visibleGroups={visibleGroups}
              isActive={isActive}
              openGroups={openGroups}
              setOpenGroups={setOpenGroups}
              alertCount={alertCount}
              onNavigate={() => setDrawerOpen(false)}
              pendingHref={pendingHref}
              onStartNav={startNav}
            />
          </nav>
          <div style={s.drawerFoot}>
            <div style={s.userRow}>
              <div style={s.avatarLg}>{initials}</div>
              <div style={s.userMeta}>
                <div style={s.userName}>{user.displayName}</div>
                <div style={s.userEmail}>{user.email}</div>
              </div>
            </div>
            <ThemeToggle />
            <button onClick={handleSignOut} style={s.signOutBtn} className="rl-nav-signout">
              <svg width="13" height="13" viewBox="0 0 20 20" fill="none">
                <path d="M7 3H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                <path d="M13 14l4-4-4-4M17 10H7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
              Sign out
            </button>
          </div>
        </aside>

        <main style={s.mobileMain}><div key={pathname} className="rl-fade">{children}</div></main>
        {pendingHref && <div className="rl-nav-progress" role="progressbar" aria-label="Loading page" />}

        {bottomNav.length > 0 && (
          <nav className="rl-bn">
            {bottomNav.map(item => {
              const active = pendingHref ? pendingHref === item.resolvedHref : isActive(item);
              return (
                <Link
                  key={item.resolvedHref}
                  href={item.resolvedHref}
                  prefetch={true}
                  onClick={() => startNav(item.resolvedHref)}
                  className={`rl-bn-item${active ? " rl-active" : ""}`}
                >
                  <span className="rl-bn-icon">{item.icon}</span>
                  <span className="rl-bn-label">{item.label}</span>
                  {active && <span className="rl-bn-pip" />}
                </Link>
              );
            })}
          </nav>
        )}
      </div>
    );
  }

  // ── DESKTOP ────────────────────────────────────────────────────────────────
  return (
    <div style={s.shell}>
      <aside style={s.sidebar}>
        <div style={s.sidebarAccent} />
        <div style={s.sidebarHead}>
          <div style={s.logoBox}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <path d="M9 18V5l12-2v13" stroke="#f59e0b" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
              <circle cx="6" cy="18" r="3" stroke="#f59e0b" strokeWidth="1.8"/>
              <circle cx="18" cy="16" r="3" stroke="#f59e0b" strokeWidth="1.8"/>
            </svg>
          </div>
          <div>
            <div style={s.logoText}>ROL's Plus</div>
            <div style={s.roleTag}>{roleLabel}</div>
          </div>
        </div>

        {canSwitchWing && <WingSwitcher wing={wing} wings={availableWings} onChange={(w) => setWing(w as typeof wing)} />}
        {canSwitchRole && activeRole && <RoleHubSwitcher role={activeRole} roles={availableRoles} onChange={handleRoleSwitch} />}

        <nav style={s.nav}>
          <NavGroups
            topNavItems={topNavItems}
            visibleGroups={visibleGroups}
            isActive={isActive}
            openGroups={openGroups}
            setOpenGroups={setOpenGroups}
            alertCount={alertCount}
            pendingHref={pendingHref}
            onStartNav={startNav}
          />
        </nav>

        <div style={s.sidebarFoot}>
          <div style={s.userRow}>
            <div style={s.avatarLg}>{initials}</div>
            <div style={s.userMeta}>
              <div style={s.userName}>{user.displayName}</div>
              <div style={s.userEmail}>{user.email}</div>
            </div>
          </div>
          <ThemeToggle />
          <button onClick={handleSignOut} style={s.signOutBtn} className="rl-nav-signout">
            <svg width="13" height="13" viewBox="0 0 20 20" fill="none">
              <path d="M7 3H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              <path d="M13 14l4-4-4-4M17 10H7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
            Sign out
          </button>
        </div>
      </aside>

      <div style={s.rightPanel}>
        <header style={s.topbar}>
          <div style={s.topbarBread}>
            <span style={s.breadRoot}>{isLeadershipRole ? (WING_LABELS[wing] ?? "ROL's Plus") : "ROL's Plus"}</span>
            <span style={s.breadSep}>/</span>
            <span style={s.breadPage}>{pageTitle}</span>
          </div>
          <div style={s.topbarRight}>
            <NotificationBell />
            {canSeeAlerts && (
              <Link href="/dashboard/alerts" style={s.alertBubble} aria-label={`${alertCount} alerts`}>
                <svg width="15" height="15" viewBox="0 0 20 20" fill="none">
                  <path d="M10 2a6 6 0 0 0-6 6v3l-1.5 2.5h15L16 11V8a6 6 0 0 0-6-6z" stroke="currentColor" strokeWidth="1.4"/>
                  <path d="M8 16a2 2 0 0 0 4 0" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
                </svg>
                {alertCount > 0 && <span style={s.alertBadge}>{alertCount}</span>}
              </Link>
            )}
            <div style={s.topbarUser}>
              <div style={s.avatar}>{initials}</div>
              <div>
                <div style={s.topbarName}>{user.displayName}</div>
                <div style={s.topbarRole}>{roleLabel}</div>
              </div>
            </div>
          </div>
        </header>
        <main style={s.main}><div key={pathname} className="rl-fade">{children}</div></main>
        {pendingHref && <div className="rl-nav-progress" role="progressbar" aria-label="Loading page" />}
      </div>
    </div>
  );
}

// ─── Styles — gold/amber theme ────────────────────────────────────────────────
const s: Record<string, React.CSSProperties> = {

  loadingPulse: {
    width: 10, height: 10, borderRadius: "50%",
    background: "var(--color-accent)",
    boxShadow: "0 0 16px 4px var(--color-accent-glow)",
    animation: "goldPulse 1.6s ease infinite",
  },

  shell:   { display: "flex", height: "100dvh", overflow: "hidden", background: "var(--color-bg)" },
  sidebar: {
    width: 252, flexShrink: 0,
    display: "flex", flexDirection: "column",
    background: "var(--color-surface)",
    borderRight: "1px solid var(--color-border)",
    position: "relative",
  },
  sidebarAccent: {
    position: "absolute", top: 0, left: 0, right: 0, height: 2,
    background: "linear-gradient(90deg, #f59e0b, #d97706, transparent)",
  },
  sidebarHead: {
    display: "flex", alignItems: "center", gap: 10,
    padding: "20px 16px 16px",
    borderBottom: "1px solid var(--color-border-subtle)",
  },

  // ── Accordion groups ─────────────────────────────────────────────────────
  nav: { flex: 1, padding: "12px 12px 8px", overflowY: "auto" },

  groupWrap: {
    marginBottom: 2,
  },
  groupBtn: {
    width: "100%", display: "flex", alignItems: "center", gap: 6,
    padding: "7px 9px 7px", background: "none", border: "none",
    borderRadius: 7, cursor: "pointer", fontFamily: "inherit",
    transition: "background 0.15s",
  },
  groupBtnActive: {
    background: "var(--color-accent-dim)",
  },
  groupIcon: {
    fontSize: 12, width: 18, textAlign: "center", flexShrink: 0, opacity: 0.55,
  },
  groupLabel: {
    fontSize: 10, fontWeight: 700, letterSpacing: "0.07em",
    textTransform: "uppercase", color: "var(--color-text-muted)",
    flex: 1, textAlign: "left",
  },
  groupLabelActive: {
    color: "var(--color-accent)",
  },
  groupChevron: {
    fontSize: 14, color: "var(--color-text-muted)", lineHeight: 1,
    opacity: 0.45, transition: "transform 0.18s", display: "inline-block",
  },
  groupChevronOpen: {
    transform: "rotate(90deg)",
  },
  groupItems: {
    paddingBottom: 6,
  },

  // ── Nav items ─────────────────────────────────────────────────────────────
  navItem: {
    display: "flex", alignItems: "center", gap: 9,
    padding: "7px 9px", borderRadius: 8,
    fontSize: 13, fontWeight: 400,
    color: "var(--color-text-secondary)",
    textDecoration: "none",
    transition: "background 0.15s, color 0.15s",
    position: "relative",
  },
  navItemSub: {
    paddingLeft: 13,
  },
  navItemActive: {
    background: "var(--color-accent-dim)",
    color: "var(--color-accent)",
    fontWeight: 600,
    boxShadow: "inset 0 0 0 1px var(--color-accent-border)",
  },
  navIcon:      { fontSize: 14, width: 20, textAlign: "center", flexShrink: 0, opacity: 0.65 },
  navIconActive:{ opacity: 1 },
  navLabel:     { flex: 1 },
  navBadge: {
    minWidth: 18, height: 18, borderRadius: 99,
    background: "var(--color-danger)", color: "#fff",
    fontSize: 10, fontWeight: 700,
    display: "flex", alignItems: "center", justifyContent: "center", padding: "0 5px",
  },
  navActivePip: {
    position: "absolute", left: 0, top: "50%", transform: "translateY(-50%)",
    width: 3, height: 16, borderRadius: "0 3px 3px 0",
    background: "var(--color-accent)",
    boxShadow: "2px 0 8px var(--color-accent-glow)",
  },

  sidebarFoot: { padding: "12px 12px 14px", borderTop: "1px solid var(--color-border-subtle)", marginTop: "auto" },

  rightPanel: { flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" },
  topbar: {
    height: 52, flexShrink: 0,
    background: "var(--color-surface)",
    borderBottom: "1px solid var(--color-border)",
    display: "flex", alignItems: "center", justifyContent: "space-between",
    padding: "0 24px",
  },
  topbarBread: { display: "flex", alignItems: "center", gap: 6, fontSize: 13 },
  breadRoot:   { color: "var(--color-text-muted)" },
  breadSep:    { color: "var(--color-text-muted)", opacity: 0.4 },
  breadPage:   { color: "var(--color-text-primary)", fontWeight: 700 },
  topbarRight: { display: "flex", alignItems: "center", gap: 12 },
  topbarUser:  { display: "flex", alignItems: "center", gap: 9 },
  topbarName:  { fontSize: 12.5, fontWeight: 600, color: "var(--color-text-primary)", lineHeight: 1.2 },
  topbarRole:  { fontSize: 10.5, color: "var(--color-text-muted)", textTransform: "capitalize", lineHeight: 1.2 },
  main:        { flex: 1, overflowY: "auto", padding: "28px 32px", background: "var(--color-bg)" },

  logoBox: {
    width: 36, height: 36, borderRadius: 11,
    background: "rgba(245,158,11,0.10)",
    border: "1px solid rgba(245,158,11,0.25)",
    display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
  },
  logoText: { fontSize: 15, fontWeight: 800, color: "var(--color-text-primary)", letterSpacing: "-0.3px", lineHeight: 1.2 },
  roleTag:  { fontSize: 9.5, fontWeight: 700, textTransform: "capitalize", color: "var(--color-accent)", letterSpacing: "0.05em", marginTop: 2 },
  brandRow: { display: "flex", alignItems: "center", gap: 10 },

  userRow:  { display: "flex", alignItems: "center", gap: 10, marginBottom: 10, padding: "10px 10px", borderRadius: 12, background: "var(--color-surface-2)", border: "1px solid var(--color-border-subtle)" },
  avatarLg: {
    width: 32, height: 32, borderRadius: "50%",
    background: "linear-gradient(135deg, #f59e0b, #d97706)",
    color: "#0a0a0a", fontSize: 13, fontWeight: 800,
    display: "flex", alignItems: "center", justifyContent: "center",
    flexShrink: 0, boxShadow: "0 0 10px rgba(245,158,11,0.25)",
  },
  userMeta:  { overflow: "hidden", flex: 1 },
  userName:  { fontSize: 12.5, fontWeight: 600, color: "var(--color-text-primary)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  userEmail: { fontSize: 10.5, color: "var(--color-text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  signOutBtn:{
    width: "100%", display: "flex", alignItems: "center", justifyContent: "center",
    gap: 6, height: 38, marginTop: 8,
    background: "transparent", border: "1px solid var(--color-border)",
    borderRadius: 10, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit",
    color: "var(--color-text-secondary)", cursor: "pointer",
    transition: "border-color 0.15s, color 0.15s",
  },

  alertBubble: {
    position: "relative", display: "inline-flex",
    alignItems: "center", justifyContent: "center",
    width: 34, height: 34, borderRadius: "50%",
    background: "var(--color-surface-2)",
    border: "1px solid var(--color-border)",
    color: "var(--color-text-secondary)",
    textDecoration: "none", cursor: "pointer", flexShrink: 0,
    transition: "border-color 0.15s",
  },
  alertBadge: {
    position: "absolute", top: -3, right: -3,
    minWidth: 16, height: 16, borderRadius: 99,
    background: "var(--color-danger)", color: "#fff",
    fontSize: 9, fontWeight: 700,
    display: "flex", alignItems: "center", justifyContent: "center",
    padding: "0 4px", border: "2px solid var(--color-surface)",
  },
  avatar: {
    width: 32, height: 32, borderRadius: "50%",
    background: "linear-gradient(135deg, #f59e0b, #d97706)",
    color: "#0a0a0a", fontSize: 13, fontWeight: 800,
    display: "flex", alignItems: "center", justifyContent: "center",
    flexShrink: 0, boxShadow: "0 0 10px rgba(245,158,11,0.20)",
  },

  mobileShell:     { display: "flex", flexDirection: "column", height: "100dvh", overflow: "hidden", background: "var(--color-bg)" },
  mobileTopbar:    { flexShrink: 0, background: "var(--color-surface)", borderBottom: "1px solid var(--color-border)", display: "flex", alignItems: "center", paddingTop: "max(14px, env(safe-area-inset-top, 14px))", paddingBottom: 10, paddingLeft: "max(12px, env(safe-area-inset-left, 12px))", paddingRight: "max(12px, env(safe-area-inset-right, 12px))", gap: 10, zIndex: 100 },
  hamburger:       { background: "none", border: "none", cursor: "pointer", padding: "6px 4px", display: "flex", flexDirection: "column", gap: 4, flexShrink: 0 },
  hLine:           { display: "block", width: 20, height: 2, background: "var(--color-text-secondary)", borderRadius: 99 },
  mobileCenter:    { flex: 1, display: "flex", flexDirection: "column", gap: 1 },
  mobileLogo:      { fontSize: 9.5, fontWeight: 700, color: "var(--color-text-muted)", letterSpacing: "0.06em", textTransform: "uppercase", lineHeight: 1 },
  mobilePageTitle: { fontSize: 14, fontWeight: 700, color: "var(--color-text-primary)", lineHeight: 1.2 },
  mobileMain:      { flex: 1, overflowY: "auto", padding: "16px 14px max(80px, calc(env(safe-area-inset-bottom, 0px) + 74px))", background: "var(--color-bg)" },

  overlay: { position: "fixed", inset: 0, background: "rgba(0,0,0,0.65)", backdropFilter: "blur(4px)", zIndex: 200 },
  drawer: {
    position: "fixed", top: 0, left: 0, bottom: 0, width: 264,
    background: "var(--color-surface)", borderRight: "1px solid var(--color-border)",
    zIndex: 300, display: "flex", flexDirection: "column",
    transition: "transform 0.26s cubic-bezier(0.4,0,0.2,1)",
    boxShadow: "8px 0 40px rgba(0,0,0,0.5)",
  },
  drawerHead: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "18px 14px 14px", borderBottom: "1px solid var(--color-border-subtle)" },
  closeBtn:   { background: "none", border: "none", fontSize: 16, cursor: "pointer", color: "var(--color-text-muted)", padding: 4, lineHeight: 1, borderRadius: 6 },
  drawerNav:  { flex: 1, padding: "12px 12px 8px", overflowY: "auto" },
  drawerFoot: { padding: "12px 12px 14px", borderTop: "1px solid var(--color-border-subtle)" },

};
