import { SportsLogo } from "@/components/SportsLogo";
import {
  competitionKey, competitionLabel, displayBangkokTime, isVotingOpen,
  predictionLabel, scheduleLabels, scheduleOrder, scheduleSections, scheduleState,
  type ScheduleState, type SportsPrediction,
} from "@/lib/sportsVotePresentation";
import { useAuth } from "@/_core/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { trpc } from "@/lib/trpc";
import { useLocation } from "wouter";
import { Trophy, Gift, Clock, Coins, Copy, AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { useLanguage } from "@/contexts/LanguageContext";
import { useState, useEffect } from "react";
import { formatDateThai, getCountdownText } from "@/lib/utils";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type TabType = "schedule" | "voted" | "rewards";

const predictionLabelMap: Record<string, string> = {
  home_win: "sports.homeWin",
  draw: "sports.draw",
  away_win: "sports.awayWin",
};

const rewardStatusConfig: Record<string, { text: string; color: string; badgeVariant: string }> = {
  granted: { text: "Granted", color: "bg-emerald-50", badgeVariant: "default" },
  issued: { text: "sports.available", color: "bg-blue-50", badgeVariant: "secondary" },
  used: { text: "sports.alreadyUsed", color: "bg-green-50", badgeVariant: "default" },
  expired: { text: "sports.expired", color: "bg-slate-50", badgeVariant: "outline" },
  void: { text: "sports.voided", color: "bg-red-50", badgeVariant: "destructive" },
};

const sportStatusMap: Record<string, string> = {
  open: "sports.open",
  closed: "sports.closed",
  pending: "sports.pending",
  won: "sports.won",
  lost: "sports.lost",
  settled: "sports.settled",
  cancelled: "sports.cancelled",
  draft: "sports.draft",
};

function getSportStatusLabel(t: any, status?: string): string {
  if (!status) return "-";
  return t(sportStatusMap[status] || status);
}

function rewardText(match: any): string {
  if (match.rewardKind === "points") return `${Number(match.rewardPointsAmount || 0).toFixed(2)} pts`;
  const value = Number(match.rewardDiscountValue || 0);
  if (match.rewardDiscountType === "percentage") return `${value}% coupon`;
  return `฿${value.toFixed(2)} coupon`;
}

import { TrialPage } from "@/components/SportsTrial";
export default function SportsVotesPage() {
 if (new URLSearchParams(window.location.search).get("simulation")==="1") return <TrialPage/>;
 return <LiveSportsVotesPage/>;
}
function LiveSportsVotesPage() {
  const { isAuthenticated } = useAuth();
  const [, navigate] = useLocation();
  const { t } = useLanguage();
  const [activeTab, setActiveTab] = useState<TabType>("schedule");
  const [league, setLeague] = useState("all");
  const [scheduleFilter, setScheduleFilter] = useState<ScheduleState | "all">("all");
  const [pendingOnly, setPendingOnly] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const refresh = () => setNow(Date.now());
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const [confirmVoteData, setConfirmVoteData] = useState<{
    matchId: number;
    prediction: string;
    homeTeam: string;
    awayTeam: string;
    cost: string;
  } | null>(null);

  const utils = trpc.useUtils();
  const { data: points } = trpc.points.balance.useQuery(undefined, { enabled: isAuthenticated });
  const { data: matches = [], isLoading, isError: matchesError, refetch: retryMatches } = trpc.sports.list.useQuery(undefined, { enabled: isAuthenticated });
  const { data: rewards = [], isLoading: rewardsLoading, isError: rewardsError, refetch: retryRewards } = trpc.sports.myRewards.useQuery(undefined, {
    enabled: isAuthenticated,
  });

  const voteMutation = trpc.sports.vote.useMutation({
    onSuccess: () => {
      toast.success(t("sports.voteSubmitted"));
      setConfirmVoteData(null);
      utils.sports.list.invalidate();
      utils.points.balance.invalidate();
    },
    onError: (error) => toast.error(error.message || t("sports.voteFailed")),
  });

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen bg-slate-50 py-8">
        <div className="container mx-auto px-4 max-w-xl">
          <Card>
            <CardContent className="pt-6 text-center">{t("common.pleaseSignIn")}</CardContent>
          </Card>
        </div>
      </div>
    );
  }

  const pointBalance = Number(points?.balance || 0);

  const visibleMatches = matches.filter(match => match.status !== "draft");
  const votedMatches = visibleMatches.filter(match => match.myVote);
  const pendingMatches = votedMatches.filter(match => match.myVote?.status === "pending");
  const competitions = Array.from(new Map(visibleMatches.map(match => [competitionKey(match), match])).entries());
  const tabs: { id: TabType; label: string; count: number }[] = [
    { id: "schedule", label: "โปรแกรมแข่ง", count: visibleMatches.length },
    { id: "voted", label: t("sports.tabs.myVotes"), count: votedMatches.length },
    { id: "rewards", label: t("sports.tabs.myRewards"), count: rewards.length },
  ];
  const sections = activeTab === "schedule" ? scheduleSections(visibleMatches, league, scheduleFilter, now)
    : activeTab === "voted" && (pendingOnly ? pendingMatches : votedMatches).length
      ? [{ state: null, matches: pendingOnly ? pendingMatches : votedMatches }]
      : [];
  const visibleError = activeTab === "rewards" ? rewardsError : matchesError;

  const handleVoteClick = (match: any, prediction: string) => {
    if (!isVotingOpen(match, Date.now()) || match.myVote) {
      toast.error(t("sports.closedForVoting"));
      return;
    }
    const cost = Number(match.voteCostPoints);
    if (pointBalance < cost) {
      toast.error(t("sports.insufficientPoints").replace("{cost}", cost.toString()));
      return;
    }

    setConfirmVoteData({
      matchId: match.id,
      prediction,
      homeTeam: match.homeTeamName,
      awayTeam: match.awayTeamName,
      cost: cost.toString(),
    });
  };

  const confirmVote = () => {
    if (!confirmVoteData) return;
    voteMutation.mutate({
      matchId: confirmVoteData.matchId,
      prediction: confirmVoteData.prediction as "home_win" | "draw" | "away_win",
    });
  };

  const confirmDialogMessage = () => {
    if (!confirmVoteData) return "";
    return t("sports.confirmVoteDescription").replace("{cost}", confirmVoteData.cost);
  };

  const getPredictionText = () => {
    if (!confirmVoteData) return "";
    if (confirmVoteData.prediction === "home_win") {
      return `${confirmVoteData.homeTeam} ${t("sports.homeWinLabel")}`;
    } else if (confirmVoteData.prediction === "away_win") {
      return `${confirmVoteData.awayTeam} ${t("sports.awayWinLabel")}`;
    } else {
      return t("sports.drawLabel");
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 py-8">
      <div className="container mx-auto max-w-6xl px-4">
        {/* Header */}
        <div className="mb-5 flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-5 md:flex-row md:items-center md:justify-between">
          <div>
            <h1 className="text-3xl font-bold flex items-center gap-2">
              <Trophy className="w-7 h-7 text-amber-600" /> {t("sports.title")}
            </h1>
            <p className="text-slate-600">{t("sports.subtitle")}</p>
          </div>
          <Badge variant="secondary" className="text-base px-4 py-2 w-fit">
            <Coins className="w-4 h-4 mr-1" /> {t("sports.points")}: {pointBalance.toFixed(2)}
          </Badge>
        </div>

        {/* Tabs */}
        <div className="mb-6 border-b">
          <div className="flex gap-2 overflow-x-auto">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                aria-pressed={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`min-h-11 px-4 py-2 font-medium text-sm whitespace-nowrap border-b-2 transition ${
                  activeTab === tab.id
                    ? "border-blue-600 text-blue-600"
                    : "border-transparent text-slate-600 hover:text-slate-900"
                }`}
              >
                {tab.label}
                {tab.count > 0 && <span className="ml-2 text-xs bg-blue-100 text-blue-700 px-2 py-1 rounded-full">{tab.count}</span>}
              </button>
            ))}
          </div>
        </div>

        {activeTab === "schedule" && (
          <div className="mb-5 space-y-3">
            <div role="group" aria-label="รายการแข่งขัน" className="flex gap-2 overflow-x-auto p-1">
              <Button type="button" variant={league === "all" ? "default" : "outline"} aria-pressed={league === "all"}
                className="min-h-11 shrink-0" onClick={() => setLeague("all")}>ทุกรายการ</Button>
              {competitions.map(([key, match]) => (
                <Button key={key} type="button" variant={league === key ? "default" : "outline"} aria-pressed={league === key}
                  className="min-h-11 shrink-0 gap-2" onClick={() => setLeague(key)}>
                  <SportsLogo src={match.competitionLogoImageUrl} label={competitionLabel(match)} code={match.competitionCode} className="size-6" />
                  {competitionLabel(match)}
                </Button>
              ))}
            </div>
            <div role="group" aria-label="สถานะการแข่งขัน" className="flex gap-2 overflow-x-auto p-1">
              {(["all", ...scheduleOrder] as const).map(state => (
                <Button key={state} type="button" variant={scheduleFilter === state ? "secondary" : "ghost"} aria-pressed={scheduleFilter === state}
                  className="min-h-11 shrink-0" onClick={() => setScheduleFilter(state)}>
                  {state === "all" ? "ทุกสถานะ" : scheduleLabels[state]}
                </Button>
              ))}
            </div>
          </div>
        )}
        {activeTab === "voted" && (
          <div role="group" aria-label="สถานะโหวตของฉัน" className="mb-4 flex gap-2">
            <Button type="button" variant={!pendingOnly ? "secondary" : "ghost"} aria-pressed={!pendingOnly} onClick={() => setPendingOnly(false)}>ทั้งหมด</Button>
            <Button type="button" variant={pendingOnly ? "secondary" : "ghost"} aria-pressed={pendingOnly} onClick={() => setPendingOnly(true)}>รอผล ({pendingMatches.length})</Button>
          </div>
        )}
        {/* Rewards Section */}
        {activeTab === "rewards" && rewards.length > 0 && (
          <div className="mb-8">
            <h2 className="text-2xl font-bold mb-4 flex items-center gap-2">
              <Gift className="w-6 h-6 text-pink-600" /> {t("sports.myRewards")}
            </h2>
            <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-4">
              {rewards.map((reward: any) => {
                const config = rewardStatusConfig[reward.rewardStatus] || rewardStatusConfig.expired;
                return (
                  <Card key={`${reward.matchId}-${reward.pointsTransactionId || reward.couponCode || reward.issuedAt}`} className={config.color}>
                    <CardHeader className="pb-3">
                      <CardTitle className="text-base">{reward.matchTitle}</CardTitle>
                      <p className="text-xs text-slate-600">
                        {reward.homeTeamName} vs {reward.awayTeamName}
                      </p>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <div className="text-xs space-y-1">
                        <p>
                          {t("sports.yourPrediction")}: <b>{t(predictionLabelMap[reward.prediction])}</b>
                        </p>
                        <p>
                          {t("sports.result")}: <b>{reward.result || t("sports.pending")}</b>
                        </p>
                        <p className="flex items-center gap-1">
                          {t("sports.status")}:
                          <Badge variant={config.badgeVariant as any}>
                            {reward.rewardStatus === "granted" ? "Granted" : t(config.text)}
                          </Badge>
                          {reward.rewardStatus === "void" && <AlertCircle className="w-3 h-3 text-red-500" />}
                        </p>
                      </div>

                      {reward.rewardKind === "points" ? (
                        <>
                          <div className="bg-white rounded p-3 text-center">
                            <p className="text-xs text-slate-600">Winner reward</p>
                            <p className="text-2xl font-bold text-emerald-700">+{Number(reward.pointsAmount || 0).toFixed(2)} pts</p>
                          </div>
                              <div className="text-xs text-slate-600 space-y-1">
                            {reward.balanceAfterGrant != null && <p>Balance after grant: {Number(reward.balanceAfterGrant).toFixed(2)} pts</p>}
                            {reward.pointsTransactionId != null && <p>Transaction #{reward.pointsTransactionId}</p>}
                          </div>
                          <Button size="sm" className="w-full" disabled>Credited to points balance</Button>
                        </>
                      ) : (
                        <>
                          <div className="bg-white rounded p-2 text-center">
                            <p className="text-xs text-slate-600">{t("sports.couponCode")}</p>
                            <code className="font-bold text-sm">{reward.couponCode}</code>
                          </div>
                          <div className="text-xs text-slate-600 space-y-1">
                            <p>
                              {t("sports.discount")}: {reward.discountType === "percentage" ? `${reward.discountValue}%` : `฿${reward.discountValue}`}
                            </p>
                            {reward.minPurchaseAmount && <p>{t("sports.minPurchase")}: ฿{reward.minPurchaseAmount}</p>}
                            {reward.expiresAt && <p>{t("sports.expires")}: {formatDateThai(reward.expiresAt)}</p>}
                          </div>
                          {reward.rewardStatus === "issued" ? (
                            <div className="flex flex-col gap-2">
                              <Button
                                size="sm"
                                className="w-full"
                                onClick={() => {
                                  navigator.clipboard.writeText(reward.couponCode);
                                  toast.success(t("sports.copyAs"));
                                }}
                              >
                                <Copy className="w-3 h-3 mr-1" /> {t("sports.btnCopyCoupon")}
                              </Button>
                              <Button size="sm" variant="outline" className="w-full" onClick={() => navigate("/cart")}>
                                {t("sports.btnUseCoupon")}
                              </Button>
                            </div>
                          ) : (
                            <Button size="sm" className="w-full" disabled>
                              {reward.rewardStatus === "used"
                                ? t("sports.alreadyUsed")
                                : reward.rewardStatus === "void"
                                  ? t("sports.voided")
                                  : t("sports.expired")}
                            </Button>
                          )}
                        </>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </div>
        )}

        {/* Matches Grid */}
        {visibleError ? (
          <Card><CardContent className="flex flex-wrap items-center justify-between gap-3 pt-6">
            <span role="alert">โหลดข้อมูลไม่สำเร็จ</span>
            <Button type="button" variant="outline" onClick={() => void (activeTab === "rewards" ? retryRewards() : retryMatches())}>ลองใหม่</Button>
          </CardContent></Card>
        ) : (activeTab === "rewards" ? rewardsLoading : isLoading) ? (
          <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-64 rounded-xl" />
            ))}
          </div>
        ) : (activeTab === "rewards" ? rewards.length === 0 : sections.length === 0) ? (
          <Card>
            <CardContent className="pt-6 text-center text-slate-500">
              <p>{activeTab === "rewards" ? "ยังไม่มีรางวัล" : activeTab === "voted" ? "ไม่พบรายการโหวต" : "ไม่พบแมตช์ในตัวกรองนี้"}</p>
              {activeTab === "schedule" && (league !== "all" || scheduleFilter !== "all") && (
                <Button type="button" variant="outline" className="mt-3" onClick={() => { setLeague("all"); setScheduleFilter("all"); }}>ล้างตัวกรอง</Button>
              )}
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-6">
            {sections.map(section => (
              <section key={section.state || "votes"} className="space-y-3">
                {section.state && <h2 className="text-xl font-bold">{scheduleLabels[section.state]}</h2>}
                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {section.matches.map(match => {
              const myVote = match.myVote;
              const isOpen = isVotingOpen(match, now);
              const cost = Number(match.voteCostPoints);
              const disabled = !isOpen || voteMutation.isPending;
              const insufficientPoints = pointBalance < cost;

              return (
                <Card key={match.id} className="overflow-hidden">
                  {match.coverImageUrl && (
                    <div className="w-full h-40 sm:h-44 bg-slate-100 flex items-center justify-center overflow-hidden">
                      <img src={match.coverImageUrl} alt={match.title} className="w-full h-full object-contain" />
                    </div>
                  )}
                  <CardHeader className="pb-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <CardTitle className="text-lg line-clamp-1">{match.title}</CardTitle>
                        <p className="mt-1 flex items-center gap-2 text-sm text-slate-600">
                          <SportsLogo src={match.competitionLogoImageUrl} label={competitionLabel(match)} code={match.competitionCode} className="size-6" />
                          {competitionLabel(match)}
                        </p>
                      </div>
                      <Badge variant={isOpen ? "default" : "secondary"}>{isOpen ? "เปิดโหวต" : match.status === "open" ? "หมดเวลาโหวต" : getSportStatusLabel(t, match.status)}</Badge>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <div className="grid grid-cols-[1fr_auto_1fr] gap-2 items-center text-center">
                      <div>
                        <SportsLogo src={match.homeTeamImageUrl} label={match.homeTeamName} className="size-12 sm:size-14" />
                        <p className="mt-1 break-words text-sm font-semibold">{match.homeTeamName}</p>
                      </div>
                      <div className="font-bold text-slate-500">VS</div>
                      <div>
                        <SportsLogo src={match.awayTeamImageUrl} label={match.awayTeamName} className="size-12 sm:size-14" />
                        <p className="mt-1 break-words text-sm font-semibold">{match.awayTeamName}</p>
                      </div>
                    </div>

                    <div className="space-y-1 text-sm text-slate-600">
                      <p><b>เวลาแข่ง:</b> {displayBangkokTime(match.matchStartAt)} <span className="text-xs">เวลาไทย</span></p>
                      {activeTab !== "schedule" && <p><b>สถานะแข่ง:</b> {scheduleLabels[scheduleState(match, now)]}</p>}
                      {match.status === "settled" && (match.result === "home_win" || match.result === "away_win" || match.result === "draw") &&
                        <p><b>ผล:</b> {predictionLabel(match, match.result)}</p>}
                      <div className="flex items-center gap-1">
                        <Clock className="w-3 h-3" /> {t("sports.deadline")}: {displayBangkokTime(match.voteDeadlineAt)} {isOpen && `· ${getCountdownText(match.voteDeadlineAt)}`}
                      </div>
                      <div className="flex items-center gap-1">
                        <Coins className="w-3 h-3" /> {t("sports.cost")}: {cost} {t("sports.pts")}
                      </div>
                      <div className="flex items-center gap-1">
                        <Gift className="w-3 h-3" /> {t("sports.reward")}: {rewardText(match)}
                      </div>
                    </div>

                    {myVote ? (
                      <div className="rounded-lg bg-slate-100 p-3 text-sm">
                        <p>
                          {t("sports.yourPrediction")}: <b>{predictionLabel(match, myVote.prediction as SportsPrediction)}</b>
                        </p>
                        <p>
                          {t("sports.status")}: <b>{getSportStatusLabel(t, myVote.status)}</b>
                        </p>
                        {myVote.rewardCouponCode && (
                          <p className="mt-1">
                            {t("sports.couponCode")}: <code className="font-bold">{myVote.rewardCouponCode}</code>
                          </p>
                        )}
                      </div>
                    ) : (
                      <div>
                        {!isOpen ? (
                          <Button disabled className="w-full">
                            {t("sports.closedForVoting")}
                          </Button>
                        ) : insufficientPoints ? (
                          <Button disabled className="w-full">
                            {t("sports.insufficientPoints").replace("{cost}", cost.toString())}
                          </Button>
                        ) : (
                          <div className="grid grid-cols-3 gap-1 sm:gap-2">
                            <Button
                              size="sm"
                              disabled={disabled}
                              onClick={() => handleVoteClick(match, "home_win")}
                              className="h-auto min-h-11 whitespace-normal px-2 py-2 text-xs"
                            >
                              {predictionLabel(match, "home_win")}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={disabled}
                              onClick={() => handleVoteClick(match, "draw")}
                              className="h-auto min-h-11 whitespace-normal px-2 py-2 text-xs"
                            >
                              {t("sports.draw")}
                            </Button>
                            <Button
                              size="sm"
                              disabled={disabled}
                              onClick={() => handleVoteClick(match, "away_win")}
                              className="h-auto min-h-11 whitespace-normal px-2 py-2 text-xs"
                            >
                              {predictionLabel(match, "away_win")}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </CardContent>
                </Card>
              );
            })}
                </div>
              </section>
            ))}
          </div>
        )}

        {/* Confirmation Dialog */}
        <AlertDialog open={!!confirmVoteData} onOpenChange={(open) => !open && setConfirmVoteData(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("sports.confirmVote")}</AlertDialogTitle>
              <AlertDialogDescription>{confirmDialogMessage()}</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="bg-blue-50 p-4 rounded text-sm space-y-2">
              <div>
                <p className="text-slate-600">{t("sports.matchup")}</p>
                <p className="font-semibold text-slate-900">
                  {confirmVoteData?.homeTeam} vs {confirmVoteData?.awayTeam}
                </p>
              </div>
              <div>
                <p className="text-slate-600">{t("sports.yourPrediction")}</p>
                <p className="font-semibold text-slate-900">{getPredictionText()}</p>
              </div>
              <div>
                <p className="text-slate-600">{t("sports.pointsUsed")}</p>
                <p className="font-semibold text-slate-900">{confirmVoteData?.cost} {t("sports.pts")}</p>
              </div>
            </div>
            <div className="flex gap-2 justify-end">
              <AlertDialogCancel>{t("sports.btnCancel")}</AlertDialogCancel>
              <AlertDialogAction onClick={confirmVote} disabled={voteMutation.isPending}>
                {voteMutation.isPending ? t("common.loading") : t("sports.btnConfirm")}
              </AlertDialogAction>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  );
}
