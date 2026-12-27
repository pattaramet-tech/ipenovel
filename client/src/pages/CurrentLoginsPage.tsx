import { TRPCClientError } from "@trpc/client";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import {
  AlertTriangle,
  ArrowLeft,
  KeyRound,
  Laptop,
  Loader2,
  LogOut,
  MonitorSmartphone,
  MoveRight,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { toast } from "sonner";
import { SESSION_PENDING_CHOICE_TTL_SECONDS, SESSION_SLOT_LIMIT } from "@shared/const";
import { useAuth } from "@/_core/hooks/useAuth";
import { SESSIONS_RETURN_PARAM, readSessionsReturnPath } from "@/_core/hooks/sessionsReturnPath";
import { getLoginUrl } from "@/const";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";

type SessionStatus = "active" | "pending_choice" | "unslotted_legacy" | "revoked" | "superseded";

type SessionRow = {
  id: number;
  status: SessionStatus;
  loginAt: string | Date;
  lastSeenAt: string | Date | null;
  clientLabel: string | null;
  createdVia: string;
  current: boolean;
  /**
   * Not selected by sessionRegistry.listUserSessions today; rendered only
   * when the server sends it, so a row never promises an expiry the page
   * was not told about.
   */
  expiresAt?: string | Date | null;
};

type ConfirmKind = "revoke" | "displace";

type ConfirmTarget = {
  kind: ConfirmKind;
  row: SessionRow;
  /** Row whose action takes focus once this row's action has landed. */
  focusAfterId: number | null;
};

type SessionAction = {
  kind: ConfirmKind;
  /** The row's button opens the confirm dialog through this trigger. */
  onConfirm: (trigger: HTMLButtonElement) => void;
  /** True for every action while any mutation is in flight (all disabled). */
  disabled: boolean;
  /** True only for the row whose action is running (spinner + progress text). */
  running: boolean;
};

/** The registry list never contains these; a row in one can never be acted on. */
const TERMINAL_STATUSES = new Set<SessionStatus>(["revoked", "superseded"]);

// A Map, not an object literal: a server value such as "constructor" must
// fall through to the raw label instead of resolving an inherited function.
const CREATED_VIA_LABEL = new Map<string, string>([
  ["google", "Google"],
  ["manus", "Manus"],
  ["adoption", "เซสชันเดิม"],
]);

const DATE_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
};

const PENDING_CHOICE_MINUTES = Math.round(SESSION_PENDING_CHOICE_TTL_SECONDS / 60);

const LIST_HEADING_ID = "sessions-list-heading";

const PAGE_CLASS = "mx-auto max-w-3xl space-y-6 px-4 py-6 sm:py-10";

const NOTICE_CLASS =
  "flex flex-col gap-3 rounded-xl border p-4 sm:flex-row sm:items-center sm:justify-between";

const CONFIRM_COPY: Record<ConfirmKind, { title: string; confirm: string }> = {
  revoke: { title: "ให้อุปกรณ์นี้ออกจากระบบ?", confirm: "ออกจากระบบอุปกรณ์นี้" },
  displace: { title: "ใช้งานเครื่องนี้แทนอุปกรณ์เดิม?", confirm: "ออกจากระบบอุปกรณ์นั้น และใช้เครื่องนี้" },
};

function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const date = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(date.getTime()) ? null : date;
}

function toIso(value: string | Date | null | undefined): string | undefined {
  return toDate(value)?.toISOString();
}

function fmt(value: string | Date | null | undefined): string {
  const date = toDate(value);
  return date ? date.toLocaleString("th-TH", DATE_FORMAT) : "—";
}

function deviceLabel(row: SessionRow): string {
  return row.clientLabel || "อุปกรณ์ไม่ทราบชื่อ";
}

function limitCaption(role: string | undefined, enabled: boolean): string {
  // Only the global admin role is exempt from the slot limit. Authors share
  // the reader limit, so "unlimited" is never shown to them.
  if (role === "admin") return "บัญชีแอดมินเข้าสู่ระบบได้หลายอุปกรณ์พร้อมกันโดยไม่จำกัดจำนวน";
  if (enabled) {
    return `บัญชีนี้เข้าสู่ระบบพร้อมกันได้สูงสุด ${SESSION_SLOT_LIMIT} โปรไฟล์เบราว์เซอร์ · อ่านตอนพรีเมียมพร้อมกันได้ 1 เครื่อง`;
  }
  return "ระบบจำกัดจำนวนอุปกรณ์ยังไม่เปิดใช้งานสำหรับบัญชีนี้";
}

function rowNote(row: SessionRow, pending: SessionRow | null): string | undefined {
  if (!row.current) return undefined;
  if (pending) return "รอให้คุณเลือกอุปกรณ์ที่จะออกจากระบบเพื่อยืนยันการเข้าสู่ระบบของเครื่องนี้";
  return "เครื่องนี้ออกจากระบบได้จากเมนูหลัก";
}

function describeMutationError(error: unknown, fallback: string): string {
  if (error instanceof TRPCClientError) {
    const code = error.data?.code;
    if (code === "UNAUTHORIZED") return "เซสชันของเครื่องนี้สิ้นสุดแล้ว กรุณาเข้าสู่ระบบใหม่";
    if (code === "CONFLICT") {
      return "คำขอนี้ยืนยันไม่ได้แล้ว อาจมีการเลือกจากแท็บอื่นหรือหมดเวลา กรุณาตรวจสอบรายการอีกครั้ง";
    }
    if (code === "FORBIDDEN") {
      return "ไม่สามารถดำเนินการได้ เนื่องจากการเข้าสู่ระบบของเครื่องนี้ยังไม่ได้รับการยืนยัน";
    }
  }
  return fallback;
}

/**
 * Moves focus to a session row's action button (the row that acted, or the
 * neighbour picked when the dialog opened), else the first available action,
 * else the list heading. Runs a frame later so a re-read list - a revoked row
 * removed - is already committed before the target is looked up.
 */
function focusRowAction(container: HTMLElement | null, preferredRowId: number | null) {
  requestAnimationFrame(() => {
    if (!container) return;
    const actions = Array.from(
      container.querySelectorAll<HTMLButtonElement>("[data-session-action]:not([disabled])")
    );
    const preferred =
      preferredRowId == null
        ? undefined
        : actions.find(element => element.dataset.sessionRowId === String(preferredRowId));
    (preferred ?? actions[0] ?? container.querySelector<HTMLElement>(`#${LIST_HEADING_ID}`))?.focus();
  });
}

function DeviceIcon({ label, className }: { label: string | null; className?: string }) {
  const Icon =
    label == null
      ? MonitorSmartphone
      : /iPhone|iPad|iOS|Android/i.test(label)
        ? Smartphone
        : Laptop;
  return <Icon className={className} aria-hidden="true" />;
}

function StatusBadges({ row }: { row: SessionRow }) {
  return (
    <>
      {row.current && (
        <Badge className="border-transparent bg-emerald-600/15 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400">
          เครื่องที่ใช้อยู่
        </Badge>
      )}
      {row.status === "pending_choice" && (
        <Badge className="border-transparent bg-amber-500/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-400">
          รอยืนยัน
        </Badge>
      )}
      {row.status === "unslotted_legacy" && (
        <Badge variant="secondary">เกินจำนวน · สิทธิ์อ่านจำกัด</Badge>
      )}
    </>
  );
}

function SessionCard({
  row,
  action,
  note,
  highlighted,
}: {
  row: SessionRow;
  action?: SessionAction;
  note?: string;
  highlighted?: boolean;
}) {
  const expiry = toDate(row.expiresAt);
  const label = deviceLabel(row);
  const isRevoke = action?.kind === "revoke";
  return (
    <li aria-current={row.current ? "true" : undefined}>
      <Card
        className={cn(
          "gap-0 py-0 transition-colors",
          highlighted && "border-amber-500/70 dark:border-amber-400/50"
        )}
        data-testid={`session-row-${row.id}`}
        data-status={row.status}
      >
        <CardContent className="p-4 sm:p-5">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-3">
              <span
                className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-full bg-muted"
                aria-hidden="true"
              >
                <DeviceIcon label={row.clientLabel} className="size-5 text-muted-foreground" />
              </span>
              <div className="min-w-0 flex-1 space-y-1.5">
                <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-base font-semibold leading-snug break-words">
                  {label}
                  <StatusBadges row={row} />
                </h3>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm text-muted-foreground">
                  <dt>เข้าสู่ระบบ</dt>
                  <dd>
                    <time dateTime={toIso(row.loginAt)}>{fmt(row.loginAt)}</time>
                  </dd>
                  <dt>ใช้งานล่าสุด</dt>
                  <dd>
                    <time dateTime={toIso(row.lastSeenAt)}>{fmt(row.lastSeenAt)}</time>
                  </dd>
                  {expiry && (
                    <>
                      <dt>{row.status === "pending_choice" ? "เลือกภายใน" : "หมดอายุ"}</dt>
                      <dd>
                        <time dateTime={toIso(expiry)}>{fmt(expiry)}</time>
                      </dd>
                    </>
                  )}
                  <dt>ช่องทาง</dt>
                  <dd>{CREATED_VIA_LABEL.get(row.createdVia) ?? row.createdVia}</dd>
                </dl>
                {note && <p className="text-xs leading-relaxed text-muted-foreground">{note}</p>}
              </div>
            </div>
            {action && (
              <div className="shrink-0">
                <Button
                  variant={isRevoke ? "outline" : "default"}
                  className="min-h-11 w-full sm:w-auto"
                  data-testid={`${action.kind === "revoke" ? "revoke" : "displace"}-session-${row.id}`}
                  data-session-action={action.kind}
                  data-session-row-id={row.id}
                  aria-label={isRevoke ? `ออกจากระบบ ${label}` : `ออกจากระบบ ${label} และใช้ต่อที่นี่`}
                  disabled={action.disabled}
                  onClick={event => action.onConfirm(event.currentTarget)}
                >
                  {action.running ? (
                    <Loader2 className="animate-spin" aria-hidden="true" />
                  ) : isRevoke ? (
                    <LogOut aria-hidden="true" />
                  ) : (
                    <MoveRight aria-hidden="true" />
                  )}
                  {action.running
                    ? isRevoke
                      ? "กำลังออกจากระบบ…"
                      : "กำลังยืนยัน…"
                    : isRevoke
                      ? "ออกจากระบบอุปกรณ์นี้"
                      : "ออกจากระบบ และใช้ต่อที่นี่"}
                </Button>
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </li>
  );
}

function StateCard({
  icon,
  title,
  description,
  action,
  testId,
  headingLevel = "h2",
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
  testId: string;
  headingLevel?: "h2" | "h3";
}) {
  const Heading = headingLevel;
  return (
    <Card className="gap-0 py-0" data-testid={testId}>
      <CardContent className="flex flex-col items-center gap-3 p-8 text-center">
        <span
          className="flex size-12 items-center justify-center rounded-full bg-muted"
          aria-hidden="true"
        >
          {icon}
        </span>
        <Heading className="text-lg font-semibold">{title}</Heading>
        <p className="max-w-md text-sm leading-relaxed text-muted-foreground">{description}</p>
        {action}
      </CardContent>
    </Card>
  );
}

function LoadingSkeleton({ testId }: { testId: string }) {
  return (
    <div className={PAGE_CLASS} aria-busy="true">
      <div className="space-y-2">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-4 w-72 max-w-full" />
      </div>
      <div className="space-y-3">
        <Skeleton className="h-40 w-full rounded-xl" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
      <p className="sr-only" role="status" data-testid={testId}>
        กำลังโหลดรายการอุปกรณ์
      </p>
    </div>
  );
}

/**
 * IPE-SESSION-01 (01C) Device Management: the account owner sees every
 * browser profile signed in to the account and signs any of them out, and a
 * browser whose own login is still `pending_choice` (third login with the
 * flag on) resolves its chooser here by choosing which ACTIVE session gives
 * up its slot. ("ย้ายมาอ่านที่นี่" is the reader-side transfer; this page is
 * the session-side chooser.)
 *
 * Server contract (server/routers.ts auth.sessions): list and
 * resolveThirdLogin are on sessionSelfProcedure (callable while pending),
 * revoke is on authenticatedProcedure (NOT callable while pending). The page
 * mirrors that split instead of fighting it: while THIS browser is pending
 * it offers only "displace an active other device" actions and no generic
 * revoke at all.
 */
export default function CurrentLoginsPage() {
  useDocumentHead({ title: "จัดการอุปกรณ์", robots: "noindex,nofollow" });

  const { user, loading: authLoading, authMeError, refresh: refreshAuth } = useAuth();
  const [, setLocation] = useLocation();
  const search = useSearch();
  const utils = trpc.useUtils();
  const listRef = useRef<HTMLElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const confirmTriggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmedRef = useRef<ConfirmTarget | null>(null);
  const [confirm, setConfirm] = useState<ConfirmTarget | null>(null);

  // Where the chooser sends the user after a successful resolution. The
  // parameter is user-editable, so it is re-validated on the way back: an
  // unsafe or missing value degrades to the home route, never to an
  // external, protocol-relative or chooser URL.
  const returnTarget = useMemo(() => readSessionsReturnPath("?" + search), [search]);
  // wouter's useSearch() hands back the query without its leading "?", which
  // readSessionsReturnPath expects - hence the prefix above. This flag is
  // "arrived here from a gated page" (a returnTo was supplied, valid or not)
  // as opposed to a plain visit to this page.
  const hasReturnParam = useMemo(
    () => new URLSearchParams(search).has(SESSIONS_RETURN_PARAM),
    [search]
  );

  const sessionsQuery = trpc.auth.sessions.list.useQuery(undefined, {
    enabled: !!user,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });

  // The registry is shared with the user's other devices and tabs: after any
  // write (or a write that lost a race) both auth.me and the list are re-read
  // so the page shows what the server actually holds now.
  const resync = useCallback(async () => {
    await Promise.all([utils.auth.me.invalidate(), utils.auth.sessions.list.invalidate()]);
  }, [utils]);

  const revokeMutation = trpc.auth.sessions.revoke.useMutation({
    onSuccess: async result => {
      if (result.success) toast.success("ออกจากระบบอุปกรณ์นั้นแล้ว");
      else toast.info("ไม่พบอุปกรณ์นี้ในรายการแล้ว รายการถูกอัปเดตให้ตรงกับระบบ");
      await resync();
    },
    onError: async error => {
      toast.error(describeMutationError(error, "ออกจากระบบอุปกรณ์ไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"));
      await resync();
    },
  });

  const resolveMutation = trpc.auth.sessions.resolveThirdLogin.useMutation({
    onSuccess: async () => {
      // Re-read auth + the registry BEFORE leaving: useAuth derives its
      // pending redirect from this same list, so navigating on stale data
      // would bounce the browser straight back to this chooser.
      await resync();
      toast.success("ยืนยันการเข้าสู่ระบบบนเครื่องนี้แล้ว");
      setLocation(returnTarget, { replace: true });
    },
    onError: async error => {
      toast.error(describeMutationError(error, "ยืนยันการเข้าสู่ระบบไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"));
      await resync();
    },
  });

  const enabled = sessionsQuery.data?.readerSessionControls === true;
  const rows = (sessionsQuery.data?.sessions ?? []) as SessionRow[];
  // R4/D: the chooser belongs to THIS browser's own pending login only.
  // Another device's pending chooser never renders resolution controls here
  // (it is resolved on that device).
  const currentRow = rows.find(row => row.current) ?? null;
  const pending = enabled && currentRow?.status === "pending_choice" ? currentRow : null;
  // Chooser rule: a pending login may only take the slot of an ACTIVE other
  // device. An over-quota (unslotted) row frees no slot - the server would
  // answer NOT_PENDING - and nothing can displace itself.
  const displaceable = pending ? rows.filter(row => !row.current && row.status === "active") : [];
  // Generic revoke is withheld entirely while pending: auth.sessions.revoke
  // sits behind the server's pending gate and must stay unreachable here.
  const revocable = pending
    ? []
    : rows.filter(row => !row.current && !TERMINAL_STATUSES.has(row.status));
  const mutationBusy = revokeMutation.isPending || resolveMutation.isPending;

  const openConfirm = (kind: ConfirmKind, row: SessionRow, trigger: HTMLButtonElement) => {
    // Computed from the currently rendered order, BEFORE the dialog opens:
    // the next row with the same action, else the previous one, else none.
    const candidates = (kind === "displace" ? displaceable : revocable).map(candidate => candidate.id);
    const index = candidates.indexOf(row.id);
    confirmTriggerRef.current = trigger;
    setConfirm({ kind, row, focusAfterId: candidates[index + 1] ?? candidates[index - 1] ?? null });
  };

  const actionFor = (row: SessionRow): SessionAction | undefined => {
    if (pending) {
      if (!displaceable.includes(row)) return undefined;
      return {
        kind: "displace",
        disabled: mutationBusy || sessionsQuery.isError || !currentRow,
        running: mutationBusy && resolveMutation.variables?.displaceSessionId === row.id,
        onConfirm: trigger => openConfirm("displace", row, trigger),
      };
    }
    if (!revocable.includes(row)) return undefined;
    return {
      kind: "revoke",
      disabled: mutationBusy || sessionsQuery.isError || !currentRow,
      running: mutationBusy && revokeMutation.variables?.sessionId === row.id,
      onConfirm: trigger => openConfirm("revoke", row, trigger),
    };
  };

  const handleConfirm = () => {
    const target = confirm;
    if (!target || mutationBusy) return;
    const candidates = target.kind === "displace" ? displaceable : revocable;
    if (sessionsQuery.isError || !currentRow || !candidates.some(row => row.id === target.row.id)) {
      setConfirm(null);
      toast.info("รายการเปลี่ยนแปลงแล้ว กรุณาตรวจสอบอีกครั้ง");
      void resync();
      return;
    }
    confirmedRef.current = target;
    setConfirm(null);
    const onSettled = (_data: unknown, error: unknown) =>
      // A failed action leaves the row in place: hand focus straight back
      // to the button that was pressed instead of moving to a neighbour.
      focusRowAction(listRef.current, error ? target.row.id : target.focusAfterId);
    if (target.kind === "revoke") {
      revokeMutation.mutate({ sessionId: target.row.id }, { onSettled });
    } else {
      resolveMutation.mutate({ displaceSessionId: target.row.id }, { onSettled });
    }
  };

  const handleDialogCloseFocus = (event: Event) => {
    // Radix would return focus to whatever was focused when the dialog
    // opened. After a confirmed action that button is busy (or about to be
    // removed), so park focus on the list heading; focusRowAction moves it
    // on once the action settles. A plain cancel goes straight back to the
    // button - explicitly, since a tap on touch devices may never have
    // focused it in the first place.
    const trigger = confirmTriggerRef.current;
    const confirmed = confirmedRef.current;
    confirmTriggerRef.current = null;
    confirmedRef.current = null;
    event.preventDefault();
    if (!confirmed && trigger?.isConnected && !trigger.hasAttribute("disabled")) {
      trigger.focus();
    } else {
      listHeadingRef.current?.focus();
    }
  };

  if (authLoading) return <LoadingSkeleton testId="sessions-auth-loading" />;
  // auth.me itself failed (infrastructure, not "signed out") - never dress
  // that up as the signed-out state, which would offer a sign-in button to
  // someone who may well still have a valid session.
  if (!user && authMeError) {
    return (
      <div className={PAGE_CLASS}>
        <StateCard
          testId="sessions-auth-error"
          icon={<AlertTriangle className="size-6 text-amber-500" />}
          title="ตรวจสอบการเข้าสู่ระบบไม่สำเร็จ"
          description="เกิดข้อผิดพลาดชั่วคราวในการตรวจสอบสถานะบัญชี กรุณาลองใหม่อีกครั้ง"
          action={
            <Button onClick={() => void refreshAuth()} data-testid="sessions-auth-retry">
              ลองใหม่
            </Button>
          }
        />
      </div>
    );
  }
  if (!user) {
    return (
      <div className={PAGE_CLASS}>
        <StateCard
          testId="sessions-signed-out"
          icon={<KeyRound className="size-6 text-muted-foreground" />}
          title="กรุณาเข้าสู่ระบบ"
          description="ต้องเข้าสู่ระบบจึงจะดูและจัดการอุปกรณ์ที่ใช้บัญชีนี้ได้"
          action={
            <Button asChild data-testid="sessions-sign-in">
              <a href={getLoginUrl()}>เข้าสู่ระบบ</a>
            </Button>
          }
        />
      </div>
    );
  }
  if (sessionsQuery.isError && !sessionsQuery.data) {
    return (
      <div className={PAGE_CLASS}>
        <StateCard
          testId="sessions-list-error"
          icon={<AlertTriangle className="size-6 text-amber-500" />}
          title="โหลดรายการอุปกรณ์ไม่สำเร็จ"
          description="เกิดข้อผิดพลาดชั่วคราว กรุณาลองใหม่อีกครั้ง"
          action={
            <Button onClick={() => void sessionsQuery.refetch()} data-testid="sessions-retry">
              ลองใหม่
            </Button>
          }
        />
      </div>
    );
  }
  if (!sessionsQuery.data) return <LoadingSkeleton testId="sessions-list-loading" />;

  const isRefreshing = sessionsQuery.isFetching;
  const isAdmin = user.role === "admin";
  const activeCount = rows.filter(row => row.status === "active").length;
  const visibleRows = pending ? [...displaceable, ...rows.filter(row => row.status !== "active")] : rows;

  return (
    <div className={PAGE_CLASS}>
      <div className="space-y-3">
        <Link
          href="/profile"
          className="inline-flex items-center gap-1 rounded-sm text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
          data-testid="sessions-back-to-profile"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          กลับไปโปรไฟล์
        </Link>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1">
            <h1 className="flex items-center gap-2 text-2xl font-bold sm:text-3xl">
              <ShieldCheck className="size-6 shrink-0 text-primary sm:size-7" aria-hidden="true" />
              จัดการอุปกรณ์
            </h1>
            <p
              className="text-sm leading-relaxed text-muted-foreground"
              data-testid="session-limit-caption"
            >
              {limitCaption(user.role, enabled)}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={isRefreshing || mutationBusy}
            onClick={() => void sessionsQuery.refetch()}
            data-testid="sessions-refresh"
          >
            <RefreshCw className={cn(isRefreshing && "animate-spin")} aria-hidden="true" />
            รีเฟรช
          </Button>
        </div>
      </div>

      {pending && (
        <section
          role="alert"
          aria-labelledby="pending-choice-title"
          className="rounded-xl border border-amber-500/70 bg-amber-500/5 p-4 sm:p-5 dark:border-amber-400/40 dark:bg-amber-400/10"
          data-testid="pending-choice-banner"
        >
          <h2
            id="pending-choice-title"
            className="flex items-center gap-2 text-base font-semibold text-amber-900 dark:text-amber-200"
          >
            <AlertTriangle className="size-5 shrink-0" aria-hidden="true" />
            เลือกอุปกรณ์ที่จะออกจากระบบ
          </h2>
          <p className="mt-2 text-sm leading-relaxed text-amber-900 dark:text-amber-200">
            {isAdmin ? "รีเฟรชเพื่อตรวจสอบสิทธิ์ผู้ดูแลระบบ" : "เลือกหนึ่งเครื่องเพื่อใช้งานบนเครื่องนี้ ข้อมูลและสิทธิ์ที่ซื้อไว้จะยังอยู่"}
          </p>
          <p className="mt-1 text-sm text-amber-900 dark:text-amber-200">
            {pending.expiresAt ? "ยืนยันภายใน " + fmt(pending.expiresAt) : "ยืนยันภายใน " + PENDING_CHOICE_MINUTES + " นาทีหลังเข้าสู่ระบบ"}
          </p>
          {displaceable.length === 0 && (
            <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center">
              <p className="text-sm font-medium text-amber-900 dark:text-amber-200">
                ไม่พบอุปกรณ์อื่นที่ใช้งานอยู่ ระบบจะยืนยันเครื่องนี้เองเมื่อมีที่ว่าง
              </p>
              <Button
                variant="outline"
                size="sm"
                className="border-amber-600/50 bg-background sm:shrink-0"
                disabled={isRefreshing || mutationBusy}
                onClick={() => void sessionsQuery.refetch()}
                data-testid="pending-choice-refresh"
              >
                ตรวจสอบอีกครั้ง
              </Button>
            </div>
          )}
        </section>
      )}

      {currentRow?.status === "active" && hasReturnParam && (
        <div
          role="status"
          className={cn(
            NOTICE_CLASS,
            "border-emerald-600/40 bg-emerald-600/5 dark:border-emerald-400/40 dark:bg-emerald-400/10"
          )}
          data-testid="sessions-resolved-return"
        >
          <p className="text-sm leading-relaxed">
            เซสชันของเครื่องนี้พร้อมใช้งานแล้ว คุณสามารถกลับไปยังหน้าที่กำลังจะไปได้
          </p>
          <Button
            size="sm"
            disabled={mutationBusy}
            onClick={() => setLocation(returnTarget, { replace: true })}
            data-testid="sessions-resolved-return-go"
          >
            ไปยังหน้าเดิม
          </Button>
        </div>
      )}

      <section ref={listRef} aria-labelledby={LIST_HEADING_ID} className="space-y-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2
            id={LIST_HEADING_ID}
            ref={listHeadingRef}
            tabIndex={-1}
            className="rounded-sm text-lg font-semibold outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            อุปกรณ์ที่เข้าสู่ระบบ
          </h2>
          <span className="shrink-0 text-sm text-muted-foreground">
            {enabled && !isAdmin ? `ใช้งาน ${activeCount} / ${SESSION_SLOT_LIMIT} โปรไฟล์` : `${activeCount} โปรไฟล์ที่ใช้งาน`}
          </span>
        </div>

        {sessionsQuery.isError && (
          <div
            role="alert"
            className={cn(NOTICE_CLASS, "border-destructive/40 bg-destructive/5")}
            data-testid="sessions-stale-error"
          >
            <p className="text-sm">อัปเดตรายการไม่สำเร็จ กำลังแสดงข้อมูลล่าสุดที่โหลดได้</p>
            <Button
              variant="outline"
              size="sm"
              disabled={isRefreshing}
              onClick={() => void sessionsQuery.refetch()}
            >
              ลองใหม่
            </Button>
          </div>
        )}

        {!currentRow && rows.length > 0 && !sessionsQuery.isError && (
          <div
            role="status"
            className={cn(
              NOTICE_CLASS,
              "border-amber-500/70 bg-amber-500/5 dark:border-amber-400/40 dark:bg-amber-400/10"
            )}
            data-testid="sessions-current-missing"
          >
            <p className="text-sm leading-relaxed">
              ไม่พบเครื่องที่ใช้อยู่ในรายการ เซสชันของเครื่องนี้อาจหมดอายุหรือถูกออกจากระบบจากอุปกรณ์อื่น
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={isRefreshing || mutationBusy}
              onClick={() => void sessionsQuery.refetch()}
              data-testid="sessions-current-missing-refresh"
            >
              ตรวจสอบอีกครั้ง
            </Button>
          </div>
        )}

        <div data-testid="current-logins-list" aria-busy={isRefreshing}>
          {rows.length === 0 ? (
            <StateCard
              testId="sessions-empty"
              headingLevel="h3"
              icon={<MonitorSmartphone className="size-6 text-muted-foreground" />}
              title="ไม่พบอุปกรณ์ที่เข้าใช้งาน"
              description="ยังไม่มีอุปกรณ์ที่เข้าสู่ระบบบัญชีนี้ หากคุณเพิ่งเข้าสู่ระบบ กรุณารีเฟรชรายการอีกครั้ง"
              action={
                <Button
                  variant="outline"
                  disabled={isRefreshing}
                  onClick={() => void sessionsQuery.refetch()}
                  data-testid="sessions-empty-refresh"
                >
                  รีเฟรชรายการ
                </Button>
              }
            />
          ) : (
            <ul className="space-y-3">
              {visibleRows.map(row => (
                <SessionCard
                  key={row.id}
                  row={row}
                  action={actionFor(row)}
                  note={rowNote(row, pending)}
                  highlighted={pending != null && row.current}
                />
              ))}
            </ul>
          )}
        </div>
      </section>

      <p className="text-xs leading-relaxed text-muted-foreground">
        <MoveRight className="mr-1 inline size-3 align-[-2px]" aria-hidden="true" />
        หากเปิดหน้าอ่านตอนพรีเมียมแล้วพบข้อความ “กำลังอ่านอยู่ที่อุปกรณ์อื่น” ให้กด “ย้ายมาอ่านที่นี่”
        ที่หน้าอ่านเพื่อย้ายสิทธิ์การอ่านมายังเครื่องนี้
      </p>

      <AlertDialog
        open={confirm !== null}
        onOpenChange={open => {
          if (!open) setConfirm(null);
        }}
      >
        {confirm && (
          <AlertDialogContent
            onCloseAutoFocus={handleDialogCloseFocus}
            data-testid="session-confirm-dialog"
          >
            <AlertDialogHeader>
              <AlertDialogTitle>{CONFIRM_COPY[confirm.kind].title}</AlertDialogTitle>
              <AlertDialogDescription>
                {confirm.kind === "revoke"
                  ? `“${deviceLabel(confirm.row)}” จะถูกออกจากระบบทันที และต้องเข้าสู่ระบบใหม่จึงจะใช้งานได้อีกครั้ง`
                  : `“${deviceLabel(confirm.row)}” จะถูกออกจากระบบทันที การอ่านบนเครื่องนั้นจะหยุดลง สิทธิ์ที่ซื้อไว้ยังอยู่ในบัญชี`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel data-testid="session-confirm-cancel">ยกเลิก</AlertDialogCancel>
              <AlertDialogAction
                className={buttonVariants({ variant: "destructive" })}
                data-testid="session-confirm-ok"
                onClick={handleConfirm}
              >
                {CONFIRM_COPY[confirm.kind].confirm}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </div>
  );
}
