import { SportsVoteStats } from "@/components/SportsVoteStats";
import { SportsAutomationPanel } from "@/components/SportsAutomationPanel";
import { SportsLogo } from "@/components/SportsLogo";
import {
  bangkokInput, competitionKey, competitionLabel, displayBangkokTime, fixtureIdentity, isVotingOpen,
  parseBangkokInput, predictionLabel, scheduleLabels, scheduleOrder, scheduleState, type SportsPrediction,
} from "@/lib/sportsVotePresentation";
import { useAuth } from "@/_core/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { trpc } from "@/lib/trpc";
import { useLanguage } from "@/contexts/LanguageContext";
import { toast } from "sonner";
import { useEffect, useMemo, useState } from "react";
import { Clock, Download, Eye, Plus, Trophy, Upload, Users } from "lucide-react";
import * as XLSX from "xlsx";

type RewardKind = "coupon" | "points";
type MatchStatus = "draft" | "open" | "closed";

type MatchForm = {
  title: string;
  competitionId: string;
  homeTeamId: string;
  awayTeamId: string;
  homeTeamName: string;
  awayTeamName: string;
  coverImageUrl: string;
  matchStartAt: string;
  voteDeadlineAt: string;
  voteCostPoints: string;
  rewardKind: RewardKind;
  rewardPointsAmount: string;
  rewardDiscountType: "flat" | "percentage";
  rewardDiscountValue: string;
  rewardMinPurchaseAmount: string;
  rewardCouponExpiresAt: string;
  status: MatchStatus;
  isActive: boolean;
  displayOrder: string;
};

const emptyForm: MatchForm = {
  title: "",
  competitionId: "",
  homeTeamId: "",
  awayTeamId: "",
  homeTeamName: "",
  awayTeamName: "",
  coverImageUrl: "",
  matchStartAt: "",
  voteDeadlineAt: "",
  voteCostPoints: "10",
  rewardKind: "coupon",
  rewardPointsAmount: "10",
  rewardDiscountType: "flat",
  rewardDiscountValue: "10",
  rewardMinPurchaseAmount: "50",
  rewardCouponExpiresAt: "",
  status: "draft",
  isActive: true,
  displayOrder: "0",
};

async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function readCell(row: Record<string, any>, names: string[]): any {
  for (const name of names) {
    if (row[name] !== undefined && row[name] !== null && String(row[name]).trim() !== "") return row[name];
  }
  return undefined;
}

function parseSpreadsheetDate(value: unknown, date1904: boolean): Date | undefined {
  if (typeof value === "number") {
    const parsed = XLSX.SSF.parse_date_code(value, { date1904 });
    if (!parsed) return undefined;
    const [month, day, hour, minute, second] = [parsed.m, parsed.d, parsed.H, parsed.M, Math.floor(parsed.S)]
      .map(part => String(part).padStart(2, "0"));
    return parseBangkokInput(`${parsed.y}-${month}-${day}T${hour}:${minute}:${second}`);
  }
  return typeof value === "string" ? parseBangkokInput(value) : undefined;
}

function normalizeRewardKind(value: any): RewardKind {
  const normalized = String(value ?? "coupon").trim().toLowerCase();
  return normalized === "points" || normalized === "point" || normalized === "แต้ม" ? "points" : "coupon";
}

function rewardDescription(match: any): string {
  if (match.rewardKind === "points") return `${Number(match.rewardPointsAmount || 0).toFixed(2)} points`;
  const value = Number(match.rewardDiscountValue || 0);
  return match.rewardDiscountType === "percentage" ? `${value}% coupon` : `฿${value.toFixed(2)} coupon`;
}

export default function AdminSportsVotesPage() {
  const { user, isAuthenticated } = useAuth();
  const { t } = useLanguage();
  const utils = trpc.useUtils();

  const [form, setForm] = useState<MatchForm>(emptyForm);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [section, setSection] = useState<"matches" | "catalog" | "import" | "automation" | "stats">("matches");
  const [showForm, setShowForm] = useState(false);
  const [leagueFilter, setLeagueFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [scheduleFilter, setScheduleFilter] = useState("all");
  const [settleResult, setSettleResult] = useState<SportsPrediction | "">("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const [settleConfirmId, setSettleConfirmId] = useState<number | null>(null);
  const [cancelConfirmId, setCancelConfirmId] = useState<number | null>(null);
  const [closeConfirmId, setCloseConfirmId] = useState<number | null>(null);

  const [competitionForm, setCompetitionForm] = useState({ code: "", name: "", competitionType: "league" as "league" | "cup", logoImageUrl: "" });
  const [teamForm, setTeamForm] = useState({ code: "", name: "", logoImageUrl: "" });
  const [membershipCompetitionId, setMembershipCompetitionId] = useState("");
  const [membershipTeamId, setMembershipTeamId] = useState("");

  const [bulkCompetitionId, setBulkCompetitionId] = useState("");
  const [bulkRows, setBulkRows] = useState<any[]>([]);
  const [bulkFileName, setBulkFileName] = useState("");
  const [bulkErrors, setBulkErrors] = useState<Array<{ rowNumber: number; field: string; message: string }>>([]);
  const [updateTeamAssets, setUpdateTeamAssets] = useState(false);

  const enabled = !!user && user.role === "admin";
  const { data: matches = [], isLoading, isError: matchesError, refetch: retryMatches } = trpc.admin.sportsMatches.list.useQuery(undefined, { enabled });
  const { data: competitions = [] } = trpc.admin.sportsCompetitions.list.useQuery(undefined, { enabled });
  const { data: teams = [] } = trpc.admin.sportsTeams.list.useQuery(undefined, { enabled });

  const selectedCompetition = useMemo(
    () => competitions.find((competition: any) => String(competition.id) === form.competitionId),
    [competitions, form.competitionId]
  );
  const selectedCompetitionTeams = selectedCompetition?.teams ?? [];
  const previewHome = selectedCompetitionTeams.find((team: { id: number }) => String(team.id) === form.homeTeamId);
  const previewAway = selectedCompetitionTeams.find((team: { id: number }) => String(team.id) === form.awayTeamId);
  const membershipCompetition = competitions.find((competition: any) => String(competition.id) === membershipCompetitionId);
  const visibleLeagues = Array.from(new Map(matches.map(match => [competitionKey(match), match])).entries());

  const invalidateSportsAdmin = () => {
    utils.admin.sportsMatches.list.invalidate();
    utils.admin.sportsCompetitions.list.invalidate();
    utils.admin.sportsTeams.list.invalidate();
    utils.sports.list.invalidate();
  };

  const createMutation = trpc.admin.sportsMatches.create.useMutation({
    onSuccess: () => {
      toast.success(t("common.success"));
      setForm(emptyForm);
      setEditingId(null);
      setShowForm(false);
      invalidateSportsAdmin();
    },
    onError: (error) => toast.error(error.message || t("common.error")),
  });
  const updateMutation = trpc.admin.sportsMatches.update.useMutation({
    onSuccess: () => {
      toast.success(t("common.success"));
      setForm(emptyForm);
      setEditingId(null);
      setShowForm(false);
      invalidateSportsAdmin();
    },
    onError: (error) => toast.error(error.message || t("common.error")),
  });
  const uploadMutation = trpc.admin.sportsMatches.uploadImage.useMutation({
    onError: (error) => toast.error(error.message || t("common.error")),
  });
  const settleMutation = trpc.admin.sportsMatches.settle.useMutation({
    onSuccess: (result) => {
      toast.success(`ลงผลแล้ว · ผู้ทายถูก ${result.winnerCount} คน${result.idempotent ? " (รายการเดิม)" : ""}`);
      setSettleConfirmId(null);
      setSettleResult("");
      invalidateSportsAdmin();
      utils.sports.myRewards.invalidate();
      utils.points.balance.invalidate();
    },
    onError: (error) => toast.error(error.message || t("common.error")),
  });
  const cancelMutation = trpc.admin.sportsMatches.cancel.useMutation({
    onSuccess: (result) => {
      toast.success(`Match cancelled. Refunded: ${result.refundedCount}`);
      invalidateSportsAdmin();
    },
    onError: (error) => toast.error(error.message || t("common.error")),
  });
  const createCompetitionMutation = trpc.admin.sportsCompetitions.create.useMutation({
    onSuccess: () => {
      toast.success("Competition created");
      setCompetitionForm({ code: "", name: "", competitionType: "league", logoImageUrl: "" });
      utils.admin.sportsCompetitions.list.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });
  const updateCompetitionMutation = trpc.admin.sportsCompetitions.update.useMutation({
    onSuccess: () => invalidateSportsAdmin(),
    onError: (error) => toast.error(error.message),
  });
  const createTeamMutation = trpc.admin.sportsTeams.create.useMutation({
    onSuccess: () => {
      toast.success("Team created");
      setTeamForm({ code: "", name: "", logoImageUrl: "" });
      utils.admin.sportsTeams.list.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });
  const updateTeamMutation = trpc.admin.sportsTeams.update.useMutation({
    onSuccess: () => invalidateSportsAdmin(),
    onError: (error) => toast.error(error.message),
  });
  const membershipMutation = trpc.admin.sportsCompetitionTeams.setMembership.useMutation({
    onSuccess: () => {
      toast.success("Competition membership updated");
      setMembershipTeamId("");
      utils.admin.sportsCompetitions.list.invalidate();
    },
    onError: (error) => toast.error(error.message),
  });
  const bulkMutation = trpc.admin.sportsMatches.bulkCreate.useMutation({
    onSuccess: (result) => {
      if (!result.success) {
        setBulkErrors(result.errors);
        toast.error(`Import has ${result.errors.length} row validation error(s). Nothing was created.`);
        return;
      }
      setBulkErrors([]);
      setBulkRows([]);
      setBulkFileName("");
      toast.success(`Created ${result.createdCount} fixtures`);
      invalidateSportsAdmin();
    },
    onError: (error) => toast.error(error.message),
  });

  if (!isAuthenticated || user?.role !== "admin") {
    return <div className="min-h-screen flex items-center justify-center">Admin access required</div>;
  }

  const uploadImage = async (file: File): Promise<string | undefined> => {
    if (!file.type.match(/^image\/(jpeg|png|webp)$/)) {
      toast.error("Only JPG, PNG, or WEBP images are allowed");
      return undefined;
    }
    if (file.size > 2 * 1024 * 1024) {
      toast.error("Image must be 2MB or smaller");
      return undefined;
    }
    const fileBase64 = await fileToBase64(file);
    const uploaded = await uploadMutation.mutateAsync({ fileName: file.name, mimeType: file.type as any, fileBase64 });
    return uploaded.url;
  };

  const saveMatch = () => {
    if (!form.title || !form.voteDeadlineAt) {
      toast.error("Title and vote deadline are required");
      return;
    }
    if (!editingId && (!form.competitionId || !form.homeTeamId || !form.awayTeamId)) {
      toast.error("New matches must select a competition, home team, and away team from the catalog");
      return;
    }
    if (form.competitionId && (!form.homeTeamId || !form.awayTeamId)) {
      toast.error("Select both teams from the selected competition");
      return;
    }
    if (form.homeTeamId && form.homeTeamId === form.awayTeamId) {
      toast.error("Home and away team must be different");
      return;
    }
    const voteDeadlineAt = parseBangkokInput(form.voteDeadlineAt);
    const matchStartAt = form.matchStartAt ? parseBangkokInput(form.matchStartAt) : undefined;
    const expiresAt = form.rewardKind === "coupon" && form.rewardCouponExpiresAt ? parseBangkokInput(form.rewardCouponExpiresAt) : undefined;
    if (!voteDeadlineAt || (form.matchStartAt && !matchStartAt) || (form.rewardKind === "coupon" && form.rewardCouponExpiresAt && !expiresAt)) {
      toast.error("ตรวจวันและเวลาอีกครั้ง (เวลาไทย)");
      return;
    }
    if (form.status === "open" && voteDeadlineAt.getTime() <= Date.now()) {
      toast.error("Deadline must be in the future for open matches");
      return;
    }

    const payload: any = {
      title: form.title,
      coverImageUrl: form.coverImageUrl || undefined,
      matchStartAt,
      voteDeadlineAt,
      voteCostPoints: form.voteCostPoints,
      rewardKind: form.rewardKind,
      rewardPointsAmount: form.rewardKind === "points" ? form.rewardPointsAmount : null,
      rewardDiscountType: form.rewardKind === "coupon" ? form.rewardDiscountType : null,
      rewardDiscountValue: form.rewardKind === "coupon" ? form.rewardDiscountValue : null,
      rewardMinPurchaseAmount: form.rewardKind === "coupon" ? form.rewardMinPurchaseAmount || "0" : null,
      rewardCouponExpiresAt: expiresAt ?? null,
      status: form.status,
      isActive: form.isActive,
      displayOrder: Number(form.displayOrder) || 0,
    };
    if (form.competitionId) {
      payload.competitionId = Number(form.competitionId);
      payload.homeTeamId = Number(form.homeTeamId);
      payload.awayTeamId = Number(form.awayTeamId);
    } else {
      payload.homeTeamName = form.homeTeamName;
      payload.awayTeamName = form.awayTeamName;
    }

    if (editingId) updateMutation.mutate({ matchId: editingId, ...payload });
    else createMutation.mutate(payload);
  };

  const loadMatchForEdit = (match: any) => {
    setSection("matches");
    setShowForm(true);
    setEditingId(match.id);
    setForm({
      ...emptyForm,
      title: match.title ?? "",
      competitionId: match.competitionId ? String(match.competitionId) : "",
      homeTeamId: match.homeTeamId ? String(match.homeTeamId) : "",
      awayTeamId: match.awayTeamId ? String(match.awayTeamId) : "",
      homeTeamName: match.homeTeamName ?? "",
      awayTeamName: match.awayTeamName ?? "",
      coverImageUrl: match.coverImageUrl ?? "",
      matchStartAt: bangkokInput(match.matchStartAt),
      voteDeadlineAt: bangkokInput(match.voteDeadlineAt),
      voteCostPoints: String(match.voteCostPoints ?? "0"),
      rewardKind: match.rewardKind === "points" ? "points" : "coupon",
      rewardPointsAmount: String(match.rewardPointsAmount ?? "10"),
      rewardDiscountType: match.rewardDiscountType === "percentage" ? "percentage" : "flat",
      rewardDiscountValue: String(match.rewardDiscountValue ?? "10"),
      rewardMinPurchaseAmount: String(match.rewardMinPurchaseAmount ?? "0"),
      rewardCouponExpiresAt: bangkokInput(match.rewardCouponExpiresAt),
      status: ["draft", "open", "closed"].includes(match.status) ? match.status : "closed",
      isActive: !!match.isActive,
      displayOrder: String(match.displayOrder ?? "0"),
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleBulkFile = async (file: File) => {
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: false });
      const date1904 = Boolean(workbook.Workbook?.WBProps?.date1904);
      const firstSheet = workbook.SheetNames[0];
      if (!firstSheet) throw new Error("Workbook has no sheets");
      const rawRows = XLSX.utils.sheet_to_json<Record<string, any>>(workbook.Sheets[firstSheet], { defval: "" });
      const parsedRows = rawRows.map((row, index) => {
        const deadlineRaw = readCell(row, ["vote_deadline", "voteDeadlineAt", "ปิดโหวต", "เวลาปิดรับโหวต"]);
        const deadline = parseSpreadsheetDate(deadlineRaw, date1904);
        const startRaw = readCell(row, ["match_start", "matchStartAt", "เริ่มแข่ง", "เวลาแข่งขัน"]);
        const expiryRaw = readCell(row, ["reward_coupon_expires_at", "rewardCouponExpiresAt", "คูปองหมดอายุ"]);
        const matchStart = parseSpreadsheetDate(startRaw, date1904);
        const couponExpires = parseSpreadsheetDate(expiryRaw, date1904);
        if (!deadline || (startRaw != null && !matchStart) || (expiryRaw != null && !couponExpires)) {
          throw new Error(`แถว ${index + 2}: วันหรือเวลาไม่ถูกต้อง (ใช้ YYYY-MM-DD HH:mm หรือวันเวลา Excel)`);
        }
        return {
          rowNumber: index + 2,
          title: String(readCell(row, ["title", "ชื่อแมตช์"]) ?? "").trim(),
          homeTeamRef: String(readCell(row, ["home_team", "homeTeamRef", "ทีมเหย้า"]) ?? "").trim(),
          awayTeamRef: String(readCell(row, ["away_team", "awayTeamRef", "ทีมเยือน"]) ?? "").trim(),
          homeTeamLogoUrl: String(readCell(row, ["home_team_logo_url", "homeTeamLogoUrl", "โลโก้ทีมเหย้า"]) ?? "").trim() || null,
          awayTeamLogoUrl: String(readCell(row, ["away_team_logo_url", "awayTeamLogoUrl", "โลโก้ทีมเยือน"]) ?? "").trim() || null,
          matchStartAt: matchStart ?? null,
          voteDeadlineAt: deadline,
          voteCostPoints: String(readCell(row, ["vote_cost_points", "voteCostPoints", "ค่าโหวต"]) ?? "0").trim(),
          rewardKind: normalizeRewardKind(readCell(row, ["reward_kind", "rewardKind", "ประเภทรางวัล"])),
          rewardPointsAmount: String(readCell(row, ["reward_points_amount", "rewardPointsAmount", "แต้มรางวัล"]) ?? "").trim() || null,
          rewardDiscountType: String(readCell(row, ["reward_discount_type", "rewardDiscountType", "ประเภทส่วนลด"]) ?? "flat").trim().toLowerCase() === "percentage" ? "percentage" as const : "flat" as const,
          rewardDiscountValue: String(readCell(row, ["reward_discount_value", "rewardDiscountValue", "มูลค่าส่วนลด"]) ?? "").trim() || null,
          rewardMinPurchaseAmount: String(readCell(row, ["reward_min_purchase_amount", "rewardMinPurchaseAmount", "ยอดขั้นต่ำ"]) ?? "0").trim(),
          rewardCouponExpiresAt: couponExpires ?? null,
          status: "draft" as const,
          displayOrder: Number(readCell(row, ["display_order", "displayOrder", "ลำดับ"]) ?? 0) || 0,
        };
      });
      setBulkRows(parsedRows);
      setBulkFileName(file.name);
      setBulkErrors([]);
      toast.success(`Loaded ${parsedRows.length} fixture rows`);
    } catch (error: any) {
      setBulkRows([]);
      setBulkFileName("");
      toast.error(error?.message || "Cannot parse spreadsheet");
    }
  };

  const downloadBulkTemplate = () => {
    const sheet = XLSX.utils.json_to_sheet([
      {
        title: "Premier League MD1",
        home_team: "ARS",
        away_team: "LIV",
        match_start: "2026-09-01T20:00:00+07:00",
        vote_deadline: "2026-09-01T19:55:00+07:00",
        vote_cost_points: "10",
        reward_kind: "points",
        reward_points_amount: "20",
        reward_discount_type: "",
        reward_discount_value: "",
        reward_min_purchase_amount: "",
        reward_coupon_expires_at: "",
        status: "draft",
        display_order: 1,
        home_team_logo_url: "",
        away_team_logo_url: "",
      },
      {
        title: "Premier League MD1",
        home_team: "CHE",
        away_team: "MCI",
        match_start: "2026-09-01T22:00:00+07:00",
        vote_deadline: "2026-09-01T21:55:00+07:00",
        vote_cost_points: "10",
        reward_kind: "coupon",
        reward_points_amount: "",
        reward_discount_type: "flat",
        reward_discount_value: "10",
        reward_min_purchase_amount: "50",
        reward_coupon_expires_at: "2026-10-01T23:59:00+07:00",
        status: "draft",
        display_order: 2,
        home_team_logo_url: "",
        away_team_logo_url: "",
      },
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, "Fixtures");
    XLSX.writeFile(workbook, "sports_vote_fixtures_template.xlsx");
  };

  const filteredMatches = matches.filter(match =>
    (statusFilter === "all" || match.status === statusFilter) &&
    (leagueFilter === "all" || competitionKey(match) === leagueFilter) &&
    (scheduleFilter === "all" || scheduleState(match, now) === scheduleFilter)
  );
  const bulkCompetition = competitions.find(competition => String(competition.id) === bulkCompetitionId);
  const importMembers: { id: number; code: string; name: string; isActive: boolean }[] = bulkCompetition?.teams ?? [];
  const seen = new Set<string>();
  const existing = new Set(matches.flatMap(match => {
    const at = match.matchStartAt || match.voteDeadlineAt;
    return match.status !== "cancelled" && match.competitionId != null && match.homeTeamId != null && match.awayTeamId != null && at
      ? [fixtureIdentity(match.competitionId, match.homeTeamId, match.awayTeamId, at)] : [];
  }));
  const normalize = (value: string) => value.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  const bulkPreview = bulkRows.map(row => {
    const errors: string[] = [];
    const lookup = (ref: string) => {
      if (!ref || !bulkCompetition) return undefined;
      const members = importMembers.filter(team => team.isActive);
      const key = normalize(ref);
      const exact = members.find(team => String(team.id) === key || normalize(team.code) === key);
      if (exact) return exact;
      const named = members.filter(team => normalize(team.name) === key);
      return named.length === 1 ? named[0] : undefined;
    };
    const home = lookup(row.homeTeamRef);
    const away = lookup(row.awayTeamRef);
    if (!row.title) errors.push("ไม่ระบุชื่อแมตช์");
    if (!bulkCompetition) errors.push("เลือกรายการแข่งขัน");
    if (!home || !away) errors.push("ไม่พบทีมที่ใช้งานอยู่ในรายการ หรือชื่อทีมซ้ำกัน");
    if (home && away && home.id === away.id) errors.push("ทีมเดียวกันทั้งสองฝั่ง");
    if (row.matchStartAt && row.voteDeadlineAt > row.matchStartAt) errors.push("เวลาปิดโหวตอยู่หลังเวลาเริ่มแข่ง");
    if (home && away) {
      const key = fixtureIdentity(bulkCompetitionId, home.id, away.id, row.matchStartAt || row.voteDeadlineAt);
      if (seen.has(key) || existing.has(key)) errors.push("คู่และเวลาซ้ำ");
      seen.add(key);
    }
    return { row, home, away, errors };
  });
  const matchStatusLabels: Record<string, string> = {
    draft: "ฉบับร่าง", open: "เปิดโหวต", closed: "ปิดโหวต", settled: "ลงผลแล้ว", cancelled: "ยกเลิก",
  };

  return (
    <div className="min-h-screen bg-slate-50 py-8">
      <div className="container mx-auto px-4 space-y-6">
        <div className="rounded-2xl border border-slate-200 bg-white p-5">
          <h1 className="flex items-center gap-2 text-3xl font-bold"><Trophy className="size-7" /> จัดการ Sports Vote</h1>
          <p className="mt-1 text-slate-600">จัดโปรแกรมแข่ง ตั้งเวลาโหวต และลงผล</p>
        </div>
        <nav aria-label="ส่วนจัดการ Sports Vote" className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          {([["matches", "แมตช์"], ["catalog", "ลีกและทีม"], ["import", "นำเข้า Excel"], ["automation", "ระบบอัตโนมัติ"], ["stats", "สถิติโหวต"]] as const).map(([id, label]) => (
            <Button key={id} type="button" aria-pressed={section === id} className="min-h-11" variant={section === id ? "default" : "outline"} onClick={() => setSection(id)}>{label}</Button>
          ))}
        </nav>

        {section === "automation" && enabled && <SportsAutomationPanel />}
        {section === "stats" && enabled && <SportsVoteStats />}
        {section === "catalog" && <>
        <div className="grid xl:grid-cols-2 gap-6">
          <Card>
            <CardHeader><CardTitle>รายการแข่งขัน</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="grid sm:grid-cols-[160px_1fr_160px_auto] gap-2">
                <Input placeholder="Code e.g. EPL" value={competitionForm.code} onChange={(e) => setCompetitionForm({ ...competitionForm, code: e.target.value })} />
                <Input placeholder="Competition name" value={competitionForm.name} onChange={(e) => setCompetitionForm({ ...competitionForm, name: e.target.value })} />
                <Select value={competitionForm.competitionType} onValueChange={(value: "league" | "cup") => setCompetitionForm({ ...competitionForm, competitionType: value })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="league">League</SelectItem><SelectItem value="cup">Cup</SelectItem></SelectContent>
                </Select>
                <Button disabled={!competitionForm.code || !competitionForm.name || createCompetitionMutation.isPending || uploadMutation.isPending} onClick={() => createCompetitionMutation.mutate({ ...competitionForm, logoImageUrl: competitionForm.logoImageUrl || null, isActive: true })}>เพิ่มรายการ</Button>
              </div>
              <label className="block text-sm">โลโก้รายการใหม่
                <Input type="file" accept="image/jpeg,image/png,image/webp" onChange={async event => {
                  const file = event.currentTarget.files?.[0];
                  if (file) {
                    const url = await uploadImage(file);
                    if (url) setCompetitionForm(previous => ({ ...previous, logoImageUrl: url }));
                  }
                }} />
              </label>
              {competitionForm.logoImageUrl && <SportsLogo src={competitionForm.logoImageUrl} label={competitionForm.name} />}
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {competitions.map((competition: any) => (
                  <div key={competition.id} className="border rounded-lg p-3 flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <SportsLogo src={competition.logoImageUrl} label={competition.name} code={competition.code} />
                      <div><p className="break-words font-semibold">{competition.name}</p><p className="text-xs text-slate-500">{competition.code} · {competition.teams?.length || 0} ทีม</p></div>
                    </div>
                    <label className="text-xs">เปลี่ยนโลโก้ {competition.code}
                      <Input className="max-w-40" type="file" accept="image/jpeg,image/png,image/webp" onChange={async event => {
                        const file = event.currentTarget.files?.[0];
                        if (file) {
                          const url = await uploadImage(file);
                          if (url) updateCompetitionMutation.mutate({ competitionId: competition.id, logoImageUrl: url });
                        }
                      }} />
                    </label>
                    <Button size="sm" variant="outline" onClick={() => updateCompetitionMutation.mutate({ competitionId: competition.id, isActive: !competition.isActive })}>{competition.isActive ? "Active" : "Inactive"}</Button>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>ทีม</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              <div className="grid sm:grid-cols-[150px_1fr] gap-2">
                <Input placeholder="Code e.g. ARS" value={teamForm.code} onChange={(e) => setTeamForm({ ...teamForm, code: e.target.value })} />
                <Input placeholder="Team name" value={teamForm.name} onChange={(e) => setTeamForm({ ...teamForm, name: e.target.value })} />
              </div>
              <div className="flex flex-wrap gap-2 items-center">
                <Input className="max-w-xs" type="file" accept="image/jpeg,image/png,image/webp" onChange={async (e) => { const file = e.target.files?.[0]; if (!file) return; const url = await uploadImage(file); if (url) setTeamForm((prev) => ({ ...prev, logoImageUrl: url })); }} />
                <Button disabled={!teamForm.code || !teamForm.name || createTeamMutation.isPending} onClick={() => createTeamMutation.mutate({ ...teamForm, logoImageUrl: teamForm.logoImageUrl || null, isActive: true })}><Plus className="w-4 h-4 mr-1" />Create Team</Button>
                {teamForm.logoImageUrl && <span className="text-xs text-green-700">Logo ready</span>}
              </div>
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {teams.map((team: any) => (
                  <div key={team.id} className="border rounded-lg p-2 flex items-center gap-3">
                    <SportsLogo src={team.logoImageUrl} label={team.name} code={team.code} />
                    <div className="flex-1"><p className="font-medium text-sm">{team.name}</p><p className="text-xs text-slate-500">{team.code}</p></div>
                    <label className="cursor-pointer text-xs border rounded px-2 py-1 hover:bg-slate-50">
                      Replace logo
                      <input className="hidden" type="file" accept="image/jpeg,image/png,image/webp" onChange={async (e) => { const file = e.target.files?.[0]; if (!file) return; const url = await uploadImage(file); if (url) updateTeamMutation.mutate({ teamId: team.id, logoImageUrl: url }); }} />
                    </label>
                    <Button size="sm" variant="outline" onClick={() => updateTeamMutation.mutate({ teamId: team.id, isActive: !team.isActive })}>{team.isActive ? "Active" : "Inactive"}</Button>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Users className="w-5 h-5" />ทีมในรายการแข่งขัน</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="grid md:grid-cols-[1fr_1fr_auto] gap-2">
              <Select value={membershipCompetitionId} onValueChange={setMembershipCompetitionId}>
                <SelectTrigger><SelectValue placeholder="Select competition" /></SelectTrigger>
                <SelectContent>{competitions.map((competition: any) => <SelectItem key={competition.id} value={String(competition.id)}>{competition.name}</SelectItem>)}</SelectContent>
              </Select>
              <Select value={membershipTeamId} onValueChange={setMembershipTeamId}>
                <SelectTrigger><SelectValue placeholder="Select existing team" /></SelectTrigger>
                <SelectContent>{teams.filter((team: any) => !membershipCompetition?.teams?.some((member: any) => member.id === team.id)).map((team: any) => <SelectItem key={team.id} value={String(team.id)}>{team.name} ({team.code})</SelectItem>)}</SelectContent>
              </Select>
              <Button disabled={!membershipCompetitionId || !membershipTeamId} onClick={() => membershipMutation.mutate({ competitionId: Number(membershipCompetitionId), teamId: Number(membershipTeamId), isMember: true })}>Add Existing Team</Button>
            </div>
            {membershipCompetition && <div className="flex flex-wrap gap-2">{membershipCompetition.teams?.map((team: any) => <div key={team.id} className="border rounded-full px-3 py-1 flex items-center gap-2 text-sm"><img src={team.logoImageUrl || "/placeholder.svg"} className="w-5 h-5 object-contain" />{team.name}<button className="text-red-600" onClick={() => membershipMutation.mutate({ competitionId: membershipCompetition.id, teamId: team.id, isMember: false })}>×</button></div>)}</div>}
          </CardContent>
        </Card>

        </>}

        {section === "matches" && showForm && <Card>
          <CardHeader><CardTitle>{editingId ? `แก้ไขแมตช์ #${editingId}` : "สร้างแมตช์"}</CardTitle></CardHeader>
          <CardContent className="grid md:grid-cols-2 gap-4">
            <div><label className="text-xs font-semibold">ชื่อแมตช์ *</label><Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></div>
            <div>
              <label className="text-xs font-semibold">รายการแข่งขัน *</label>
              <Select value={form.competitionId || undefined} onValueChange={(value) => setForm({ ...form, competitionId: value, homeTeamId: "", awayTeamId: "" })}>
                <SelectTrigger><SelectValue placeholder={editingId && !form.competitionId ? "Legacy match (no catalog link)" : "Select competition"} /></SelectTrigger>
                <SelectContent>{competitions.filter((competition: any) => competition.isActive).map((competition: any) => <SelectItem key={competition.id} value={String(competition.id)}>{competition.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            {form.competitionId ? <>
              <div><label className="text-xs font-semibold">ทีมเหย้า *</label><Select value={form.homeTeamId || undefined} onValueChange={(value) => setForm({ ...form, homeTeamId: value })}><SelectTrigger><SelectValue placeholder="Select from competition" /></SelectTrigger><SelectContent>{selectedCompetitionTeams.filter((team: any) => team.isActive && String(team.id) !== form.awayTeamId).map((team: any) => <SelectItem key={team.id} value={String(team.id)}>{team.name} ({team.code})</SelectItem>)}</SelectContent></Select></div>
              <div><label className="text-xs font-semibold">ทีมเยือน *</label><Select value={form.awayTeamId || undefined} onValueChange={(value) => setForm({ ...form, awayTeamId: value })}><SelectTrigger><SelectValue placeholder="Select from competition" /></SelectTrigger><SelectContent>{selectedCompetitionTeams.filter((team: any) => team.isActive && String(team.id) !== form.homeTeamId).map((team: any) => <SelectItem key={team.id} value={String(team.id)}>{team.name} ({team.code})</SelectItem>)}</SelectContent></Select></div>
            </> : editingId ? <div className="md:col-span-2 rounded border border-amber-200 bg-amber-50 p-3 text-sm">Legacy fallback: {form.homeTeamName} vs {form.awayTeamName}. Select a competition above to migrate this match to catalog teams, or leave unchanged.</div> : null}
            <div><label className="text-xs font-semibold" htmlFor="sports-match-start">เวลาเริ่มแข่ง (เวลาไทย)</label><Input id="sports-match-start" type="datetime-local" value={form.matchStartAt} onChange={(e) => setForm({ ...form, matchStartAt: e.target.value })} /></div>
            <div><label className="text-xs font-semibold" htmlFor="sports-vote-deadline">เวลาปิดโหวต (เวลาไทย) *</label><Input id="sports-vote-deadline" type="datetime-local" value={form.voteDeadlineAt} onChange={(e) => setForm({ ...form, voteDeadlineAt: e.target.value })} /></div>
            <div><label className="text-xs font-semibold">แต้มที่ใช้โหวต</label><Input value={form.voteCostPoints} onChange={(e) => setForm({ ...form, voteCostPoints: e.target.value })} /></div>
            <div><label className="text-xs font-semibold">สถานะโหวต</label><Select value={form.status} onValueChange={(value: MatchStatus) => setForm({ ...form, status: value })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="draft">ฉบับร่าง</SelectItem><SelectItem value="open">เปิดโหวต</SelectItem><SelectItem value="closed">ปิดโหวต</SelectItem></SelectContent></Select></div>
            <div><label className="text-xs font-semibold">ประเภทรางวัล</label><Select value={form.rewardKind} onValueChange={(value: RewardKind) => setForm({ ...form, rewardKind: value })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="coupon">คูปอง</SelectItem><SelectItem value="points">แต้ม</SelectItem></SelectContent></Select></div>
            {form.rewardKind === "points" ? <div><label className="text-xs font-semibold">แต้มรางวัลสำหรับผู้ทายถูก *</label><Input value={form.rewardPointsAmount} onChange={(e) => setForm({ ...form, rewardPointsAmount: e.target.value })} /></div> : <>
              <div><label className="text-xs font-semibold">ประเภทคูปอง</label><Select value={form.rewardDiscountType} onValueChange={(value: "flat" | "percentage") => setForm({ ...form, rewardDiscountType: value })}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="flat">ส่วนลดเป็นบาท</SelectItem><SelectItem value="percentage">ส่วนลดเป็นเปอร์เซ็นต์</SelectItem></SelectContent></Select></div>
              <div><label className="text-xs font-semibold">มูลค่าคูปอง</label><Input value={form.rewardDiscountValue} onChange={(e) => setForm({ ...form, rewardDiscountValue: e.target.value })} /></div>
              <div><label className="text-xs font-semibold">ยอดซื้อขั้นต่ำ</label><Input value={form.rewardMinPurchaseAmount} onChange={(e) => setForm({ ...form, rewardMinPurchaseAmount: e.target.value })} /></div>
              <div><label className="text-xs font-semibold">วันหมดอายุคูปอง (เวลาไทย)</label><Input type="datetime-local" value={form.rewardCouponExpiresAt} onChange={(e) => setForm({ ...form, rewardCouponExpiresAt: e.target.value })} /></div>
            </>}
            <div><label className="text-xs font-semibold">ลำดับแสดงผล</label><Input value={form.displayOrder} onChange={(e) => setForm({ ...form, displayOrder: e.target.value })} /></div>
            <div><label className="text-xs font-semibold">ภาพปกแมตช์ (ไม่บังคับ)</label><Input type="file" accept="image/jpeg,image/png,image/webp" onChange={async (e) => { const file = e.target.files?.[0]; if (!file) return; const url = await uploadImage(file); if (url) setForm((prev) => ({ ...prev, coverImageUrl: url })); }} /></div>
            <div className="space-y-2 rounded-lg border bg-slate-50 p-4 md:col-span-2" aria-label="ตัวอย่างแมตช์ก่อนบันทึก">
              <p className="text-sm font-semibold">ตัวอย่างก่อนบันทึก</p>
              <p className="flex items-center gap-2 text-sm">
                <SportsLogo src={selectedCompetition?.logoImageUrl} label={selectedCompetition?.name || "ไม่ระบุรายการ"} code={selectedCompetition?.code} className="size-6" />
                {selectedCompetition?.name || "ไม่ระบุรายการ"}
              </p>
              <p className="break-words font-medium">{previewHome?.name || form.homeTeamName || "เลือกทีมเหย้า"} พบ {previewAway?.name || form.awayTeamName || "เลือกทีมเยือน"}</p>
              <p className="text-sm text-slate-600">แข่ง {displayBangkokTime(parseBangkokInput(form.matchStartAt))} · ปิดโหวต {displayBangkokTime(parseBangkokInput(form.voteDeadlineAt))} (เวลาไทย)</p>
            </div>
            <div className="md:col-span-2 flex gap-2"><Button disabled={createMutation.isPending || updateMutation.isPending} onClick={saveMatch}>{editingId ? "บันทึกการแก้ไข" : form.status === "draft" ? "บันทึกฉบับร่าง" : "บันทึกแมตช์"}</Button><Button variant="outline" onClick={() => { setShowForm(false); setEditingId(null); setForm(emptyForm); }}>ยกเลิก</Button></div>
          </CardContent>
        </Card>}

        {section === "import" && <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Upload className="w-5 h-5" />นำเข้าแมตช์จาก Excel</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-slate-600">เลือกลีกและตรวจตัวอย่างก่อนนำเข้า ใช้รหัสทีม ชื่อทีม หรือ ID ที่อยู่ในลีกนั้น ทีมที่อยู่ในแค็ตตาล็อกไม่ต้องใส่คอลัมน์รูป แมตช์ทั้งหมดบันทึกเป็นฉบับร่าง</p>
            <div className="grid md:grid-cols-[1fr_1fr_auto] gap-2 items-center">
              <Select value={bulkCompetitionId} onValueChange={value => { setBulkCompetitionId(value); setBulkErrors([]); }}><SelectTrigger><SelectValue placeholder="Competition for all imported fixtures" /></SelectTrigger><SelectContent>{competitions.filter((competition: any) => competition.isActive).map((competition: any) => <SelectItem key={competition.id} value={String(competition.id)}>{competition.name}</SelectItem>)}</SelectContent></Select>
              <Input type="file" accept=".xlsx,.xls,.csv" onChange={(e) => e.target.files?.[0] && handleBulkFile(e.target.files[0])} />
              <Button variant="outline" onClick={downloadBulkTemplate}><Download className="w-4 h-4 mr-1" />ดาวน์โหลดแม่แบบ</Button>
            </div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={updateTeamAssets} onChange={(e) => setUpdateTeamAssets(e.target.checked)} />Explicitly update canonical team logos from optional logo URL columns. Off by default.</label>
            {bulkFileName && <p className="text-sm">ไฟล์: <b>{bulkFileName}</b> · {bulkRows.length} แถว</p>}
            {bulkPreview.length > 0 && <div className="max-h-72 space-y-2 overflow-y-auto rounded-lg border p-3" aria-label="ตัวอย่างแมตช์ก่อนนำเข้า">
              {bulkPreview.map(({ row, home, away, errors }) => (
                <div key={row.rowNumber} className="border-b pb-2 text-sm last:border-0">
                  <p><b>แถว {row.rowNumber}:</b> {home?.name || row.homeTeamRef || "—"} พบ {away?.name || row.awayTeamRef || "—"}</p>
                  <p>แข่ง {displayBangkokTime(row.matchStartAt)} · ปิดโหวต {displayBangkokTime(row.voteDeadlineAt)} (เวลาไทย)</p>
                  {errors.length > 0 && <p className="font-medium text-red-700">{errors.join(" · ")}</p>}
                </div>
              ))}
            </div>}
            <Button disabled={!bulkCompetitionId || !bulkRows.length || bulkPreview.some(item => item.errors.length > 0) || bulkMutation.isPending}
              onClick={() => bulkMutation.mutate({ competitionId: Number(bulkCompetitionId), rows: bulkRows, updateTeamAssets })}>
              บันทึก {bulkRows.length || ""} แมตช์เป็นฉบับร่าง
            </Button>
            {bulkErrors.length > 0 && <div className="border border-red-200 bg-red-50 rounded p-3 max-h-56 overflow-y-auto"><p className="font-semibold text-red-800 mb-2">Import rejected — no fixtures were created</p>{bulkErrors.map((error, index) => <p key={`${error.rowNumber}-${error.field}-${index}`} className="text-xs text-red-700">Row {error.rowNumber} · {error.field}: {error.message}</p>)}</div>}
          </CardContent>
        </Card>}

        {section === "matches" && <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl font-bold">รายการแมตช์</h2>
            {!showForm && <Button type="button" onClick={() => { setEditingId(null); setForm(emptyForm); setShowForm(true); window.scrollTo({ top: 0, behavior: "smooth" }); }}><Plus className="mr-1 size-4" />สร้างแมตช์</Button>}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-sm">รายการแข่งขัน
              <select className="block min-h-11 w-full rounded-md border bg-white p-2" value={leagueFilter} onChange={e => setLeagueFilter(e.target.value)}>
                <option value="all">ทุกรายการ</option>
                {visibleLeagues.map(([key, match]) => <option key={key} value={key}>{competitionLabel(match)}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">สถานะแข่ง
              <select className="block min-h-11 w-full rounded-md border bg-white p-2" value={scheduleFilter} onChange={e => setScheduleFilter(e.target.value)}>
                <option value="all">ทุกสถานะแข่ง</option>
                {scheduleOrder.map(state => <option key={state} value={state}>{scheduleLabels[state]}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">สถานะโหวต
              <select className="block min-h-11 w-full rounded-md border bg-white p-2" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
                <option value="all">ทุกสถานะโหวต</option>
                {Object.entries(matchStatusLabels).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
              </select>
            </label>
          </div>
          {matchesError ? <div role="alert" className="flex flex-wrap items-center gap-3"><span>โหลดรายการแมตช์ไม่สำเร็จ</span><Button variant="outline" onClick={() => void retryMatches()}>ลองใหม่</Button></div>
            : isLoading ? <p role="status">กำลังโหลดแมตช์…</p>
              : !filteredMatches.length ? <p>ไม่พบแมตช์ในตัวกรองนี้</p> : null}
          <div className="grid gap-4 lg:grid-cols-2">
            {filteredMatches.map(match => {
              const readOnly = match.status === "settled" || match.status === "cancelled";
              const votingOpen = isVotingOpen(match, now);
              const canSettle = !readOnly && match.status !== "draft" && !votingOpen;
              const result = settleConfirmId === match.id ? settleResult : "";
              return (
                <Card key={match.id}>
                  <CardContent className="space-y-3 pt-5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <span className="flex items-center gap-2 font-medium">
                        <SportsLogo src={match.competitionLogoImageUrl} label={competitionLabel(match)} code={match.competitionCode} className="size-6" />
                        {competitionLabel(match)}
                      </span>
                      <span className="rounded-full bg-slate-100 px-2 py-1">{match.status === "open" && !votingOpen ? "หมดเวลาโหวต" : matchStatusLabels[match.status] || match.status}</span>
                    </div>
                    <h3 className="font-bold">{match.title}</h3>
                    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
                      <span className="flex items-center gap-2"><SportsLogo src={match.homeTeamImageUrl} label={match.homeTeamName} /><span className="min-w-0 break-words">{match.homeTeamName}</span></span>
                      <span className="text-xs font-bold text-slate-500">VS</span>
                      <span className="flex items-center gap-2"><SportsLogo src={match.awayTeamImageUrl} label={match.awayTeamName} /><span className="min-w-0 break-words">{match.awayTeamName}</span></span>
                    </div>
                    <div className="space-y-1 text-sm text-slate-600">
                      <p>{scheduleLabels[scheduleState(match, now)]} · {displayBangkokTime(match.matchStartAt)} (เวลาไทย)</p>
                      <p className="flex items-center gap-1"><Clock className="size-4" /> ปิดโหวต {displayBangkokTime(match.voteDeadlineAt)} · {match.voteCount} โหวต</p>
                      <p>รางวัล: {rewardDescription(match)}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" disabled={readOnly} onClick={() => loadMatchForEdit(match)}>แก้ไข</Button>
                      {match.status === "open" && <Button size="sm" variant="outline" onClick={() => setCloseConfirmId(match.id)}><Eye className="mr-1 size-4" />ปิดโหวต</Button>}
                      <Button size="sm" disabled={!canSettle || settleMutation.isPending} onClick={() => { setSettleResult(""); setSettleConfirmId(match.id); }}>ลงผล</Button>
                      <Button size="sm" variant="destructive" disabled={readOnly} onClick={() => setCancelConfirmId(match.id)}>ยกเลิกแมตช์</Button>
                    </div>
                    <AlertDialog open={settleConfirmId === match.id} onOpenChange={open => {
                      if (!open && !settleMutation.isPending) { setSettleConfirmId(null); setSettleResult(""); }
                    }}>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>ลงผลและแจกรางวัล</AlertDialogTitle>
                          <AlertDialogDescription>ยืนยันแล้ว ระบบจะสรุปผลโหวตและแจกรางวัลให้ผู้ทายถูก</AlertDialogDescription>
                        </AlertDialogHeader>
                        <div className="space-y-3">
                          <p className="flex items-center gap-2 text-sm"><SportsLogo src={match.competitionLogoImageUrl} label={competitionLabel(match)} code={match.competitionCode} className="size-6" />{competitionLabel(match)}</p>
                          <div className="flex flex-wrap items-center gap-2">
                            <SportsLogo src={match.homeTeamImageUrl} label={match.homeTeamName} />{match.homeTeamName}
                            <span className="text-slate-500">พบ</span>
                            <SportsLogo src={match.awayTeamImageUrl} label={match.awayTeamName} />{match.awayTeamName}
                          </div>
                          <label className="block space-y-1 text-sm">ผลการแข่งขัน
                            <select value={result} disabled={settleMutation.isPending} className="block min-h-11 w-full rounded-md border bg-white p-2" onChange={event => {
                              const next = event.target.value;
                              if (next === "home_win" || next === "draw" || next === "away_win") setSettleResult(next);
                            }}>
                              <option value="" disabled>เลือกทีมที่ชนะ หรือเสมอ</option>
                              {(["home_win", "draw", "away_win"] as const).map(value => <option key={value} value={value}>{predictionLabel(match, value)}</option>)}
                            </select>
                          </label>
                          <p className="text-sm">รางวัล: {rewardDescription(match)}</p>
                        </div>
                        <div className="flex flex-wrap justify-end gap-2">
                          <AlertDialogCancel disabled={settleMutation.isPending}>กลับ</AlertDialogCancel>
                          <AlertDialogAction disabled={!result || !canSettle || settleMutation.isPending} onClick={event => {
                            event.preventDefault();
                            if (result && canSettle && !settleMutation.isPending) settleMutation.mutate({ matchId: match.id, result });
                          }}>ยืนยันผลและแจกรางวัล</AlertDialogAction>
                        </div>
                      </AlertDialogContent>
                    </AlertDialog>
                    <AlertDialog open={cancelConfirmId === match.id} onOpenChange={open => !open && setCancelConfirmId(null)}>
                      <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>ยกเลิกแมตช์?</AlertDialogTitle><AlertDialogDescription>ระบบจะคืนแต้มของโหวตที่ยังรอผลทั้งหมด</AlertDialogDescription></AlertDialogHeader>
                        <div className="flex justify-end gap-2"><AlertDialogCancel>กลับ</AlertDialogCancel><AlertDialogAction className="bg-red-600" disabled={cancelMutation.isPending} onClick={() => { cancelMutation.mutate({ matchId: match.id }); setCancelConfirmId(null); }}>ยืนยันยกเลิก</AlertDialogAction></div>
                      </AlertDialogContent>
                    </AlertDialog>
                    <AlertDialog open={closeConfirmId === match.id} onOpenChange={open => !open && setCloseConfirmId(null)}>
                      <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>ปิดรับโหวต?</AlertDialogTitle><AlertDialogDescription>ผู้ใช้จะส่งคำทายใหม่ไม่ได้ แต่ยังไม่ลงผลหรือแจกรางวัล</AlertDialogDescription></AlertDialogHeader>
                        <div className="flex justify-end gap-2"><AlertDialogCancel>กลับ</AlertDialogCancel><AlertDialogAction disabled={updateMutation.isPending} onClick={() => { updateMutation.mutate({ matchId: match.id, status: "closed" }); setCloseConfirmId(null); }}>ยืนยันปิดโหวต</AlertDialogAction></div>
                      </AlertDialogContent>
                    </AlertDialog>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        </>}
      </div>
    </div>
  );
}
