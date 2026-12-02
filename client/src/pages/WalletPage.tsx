import { useAuth } from "@/_core/hooks/useAuth";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { useState, useEffect } from "react";
import { toast } from "sonner";
import { useLanguage } from "@/contexts/LanguageContext";
import { Upload, CheckCircle, AlertCircle, X, Loader2 } from "lucide-react";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import { PaymentQr } from "@/components/PaymentQr";
import { Link } from "wouter";
import { getLoginUrl } from "@/const";
import { formatPurchaseMoney, formatPurchaseTime, purchaseActionHref } from "@shared/purchaseHistory";

/**
 * Map technical storage errors to user-friendly Thai messages
 */
function getUserFriendlyUploadError(error: any, t: any): string {
  const msg = String(error?.message || "").toLowerCase();

  // Detect JSON parsing errors (HTML response)
  if (
    msg.includes("unexpected token") ||
    msg.includes("<!doctype") ||
    msg.includes("not valid json") ||
    msg.includes("did not match the expected pattern") ||
    msg.includes("invalid url") ||
    msg.includes("non-json response")
  ) {
    return "อัปโหลดสลิปไม่สำเร็จ ระบบอัปโหลดขัดข้อง กรุณาลองใหม่อีกครั้ง หรือติดต่อแอดมิน";
  }

  // Configuration errors
  if (msg.includes("credentials not configured") || msg.includes("configuration")) {
    return "ระบบอัปโหลดไฟล์ยังไม่พร้อมใช้งาน กรุณาติดต่อแอดมิน";
  }

  // Network errors
  if (msg.includes("network") || msg.includes("timeout") || msg.includes("abort")) {
    return "เชื่อมต่อระบบอัปโหลดไม่สำเร็จ กรุณาลองใหม่อีกครั้ง";
  }

  // Default to translation key
  return error?.message || t("payment.uploadError") || "อัปโหลดสลิปไม่สำเร็จ กรุณาลองใหม่อีกครั้ง";
}

export default function WalletPage() {
  useDocumentHead({ robots: "noindex,nofollow" });
  const auth = useAuth();
  const { t } = useLanguage();
  const [showTopupForm, setShowTopupForm] = useState(false);
  const [topupAmount, setTopupAmount] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [activeTopupId, setActiveTopupId] = useState<number | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [isCreatingRequest, setIsCreatingRequest] = useState(false);
  const [filePreview, setFilePreview] = useState<string | null>(null);

  const { data: summary, isLoading, error, refetch: refetchSummary } = trpc.wallet.getSummary.useQuery(
    auth.user ? { expectedUserId: auth.user.id } : undefined,
    { enabled: auth.isAuthenticated && !!auth.user && !auth.authMeError && !auth.isLoggingOut, staleTime: 0, refetchOnMount: "always" }
  );
  const createTopupMutation = trpc.wallet.createTopupRequest.useMutation();
  const uploadSlipFileMutation = trpc.payment.uploadSlipFile.useMutation();
  const { data: maintenance } = trpc.checkout.maintenanceStatus.useQuery(undefined, {
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const slipBlocked = maintenance?.enabled && (maintenance.scope === "slip_only" || maintenance.scope === "all_checkout");

  // Bonus preview state and hooks
  const [bonusPreview, setBonusPreview] = useState<any>(null);
  const getBonusPreviewQuery = trpc.wallet.getBonusPreview.useQuery(
    { amount: topupAmount },
    { enabled: !!topupAmount && parseFloat(topupAmount) > 0 }
  );
  const { data: bonusTiers } = trpc.wallet.getBonusTiers.useQuery();

  // Update bonus preview when query data changes
  useEffect(() => {
    if (getBonusPreviewQuery.data) {
      setBonusPreview(getBonusPreviewQuery.data);
    }
  }, [getBonusPreviewQuery.data]);

  const handleFileSelect = (file: File | null) => {
    if (!file) {
      setSelectedFile(null);
      setFilePreview(null);
      return;
    }

    // Validate MIME type
    const validMimeTypes = ["image/jpeg", "image/png", "application/pdf"];
    if (!validMimeTypes.includes(file.type)) {
      toast.error(t("payment.invalidFileType"));
      return;
    }

    // Validate file size (max 5MB)
    if (file.size > 5 * 1024 * 1024) {
      toast.error(t("payment.fileTooLarge"));
      return;
    }

    setSelectedFile(file);
    if (file.type.startsWith("image/")) {
      const reader = new FileReader();
      reader.onload = (e) => {
        setFilePreview(e.target?.result as string);
      };
      reader.readAsDataURL(file);
    } else {
      setFilePreview(null);
    }
  };

  const handleCreateTopupWithSlip = async () => {
    if (slipBlocked) {
      toast.error("ช่องทางแนบสลิปปิดให้บริการชั่วคราว");
      return;
    }
    // Validate amount
    if (!topupAmount || parseFloat(topupAmount) <= 0) {
      toast.error(t("wallet.pleaseEnterValidAmount"));
      return;
    }
    // Validate file
    if (!selectedFile) {
      toast.error(t("wallet.pleaseSelectFile"));
      return;
    }

    let slipImageUrl: string | null = null;

    try {
      setIsUploading(true);
      setIsCreatingRequest(true);

      // Step 1: Upload slip first
      try {
        slipImageUrl = await uploadFile(selectedFile);
      } catch (uploadError: any) {
        // Upload failed before creating record
        console.error("[WalletPage] Slip upload error:", uploadError);
        toast.error(getUserFriendlyUploadError(uploadError, t));
        return;
      }

      // Step 2: Create top-up request with slip URL
      try {
        const result = await createTopupMutation.mutateAsync({
          requestedAmount: topupAmount,
          slipImageUrl,
        });

        // Success: Reset form and show confirmation based on OCR outcome
        setTopupAmount("");
        setSelectedFile(null);
        setShowTopupForm(false);

        // Display OCR outcome message
        const ocrDecision = (result as any)?.ocrDecision;
        const reviewReason = (result as any)?.reviewReason;
        const userMessage = (result as any)?.userMessage;

        if (ocrDecision === "approved") {
          // Auto-approved by OCR
          toast.success(userMessage || t("payment.autoApprovedOrderMessage"));
        } else if (ocrDecision === "needs_review") {
          // Pending manual review
          const reason = reviewReason || "UNKNOWN";
          if (reason === "DUPLICATE_REFERENCE" || reason === "DUPLICATE_FINGERPRINT") {
            toast.info(userMessage || t("payment.duplicateReviewMessage"));
          } else if (reason === "LOW_CONFIDENCE") {
            toast.info(userMessage || t("payment.lowConfidenceReviewMessage"));
          } else {
            toast.info(userMessage || t("payment.pendingReviewOrderMessage"));
          }
        } else if (reviewReason === "OCR_PROCESSING_ERROR") {
          // OCR technical error
          toast.warning(userMessage || t("payment.ocrErrorReviewMessage"));
        } else {
          // Fallback message
          toast.success(t("wallet.topupRequestCreated"));
        }

        refetchSummary();
      } catch (createError: any) {
        // Create topup request failed, but slip was uploaded
        console.error("[WalletPage] Create topup error:", createError, { slipImageUrl });
        toast.error(
          "อัปโหลดสลิปแล้ว แต่บันทึกรายการเติมเงินไม่สำเร็จ กรุณาติดต่อแอดมิน"
        );
      }
    } catch (error: any) {
      // Catch-all for unexpected errors
      console.error("[WalletPage] Unexpected error:", error, { slipImageUrl });
      toast.error(t("wallet.failedToCreateTopup") || "Failed to create top-up request");
    } finally {
      setIsUploading(false);
      setIsCreatingRequest(false);
    }
  };

  const uploadFile = async (file: File): Promise<string> => {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const result = e.target?.result as string;
        resolve(result);
      };
      reader.onerror = () => reject(new Error("File read failed"));
      reader.readAsDataURL(file);
    });

    const mimeType = file.type as "image/jpeg" | "image/png" | "application/pdf";
    const result = await uploadSlipFileMutation.mutateAsync({
      fileName: file.name,
      mimeType,
      fileBase64: base64,
      context: "wallet",
    });

    return result.slipImageUrl;
  };

  if (!auth.loading && (!auth.isAuthenticated || auth.authMeError || auth.isLoggingOut)) {
    return <div className="container max-w-2xl py-8"><Card className="p-6 text-center">
      <p>กรุณาเข้าสู่ระบบเพื่อดูข้อมูลกระเป๋าเงิน</p><Button className="mt-3" asChild><a href={getLoginUrl()}>เข้าสู่ระบบ</a></Button>
    </Card></div>;
  }
  // Loading state: show skeleton
  if (auth.loading || isLoading) {
    return (
      <div className="container max-w-2xl py-8">
        <div className="space-y-6">
          <div>
            <h1 className="text-3xl font-bold mb-6">{t("wallet.title")}</h1>
          </div>
          <Card className="p-6 bg-slate-100 animate-pulse">
            <div className="space-y-3">
              <div className="h-4 bg-slate-300 rounded w-32"></div>
              <div className="h-8 bg-slate-300 rounded w-48"></div>
            </div>
          </Card>
          <Card className="p-6 bg-slate-100 animate-pulse">
            <div className="space-y-3">
              <div className="h-4 bg-slate-300 rounded w-40"></div>
              <div className="h-10 bg-slate-300 rounded w-full"></div>
            </div>
          </Card>
          <div className="flex items-center justify-center gap-2 text-slate-600">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{t("common.loading") || "กำลังโหลดกระเป๋าเงิน..."}</span>
          </div>
        </div>
      </div>
    );
  }

  // Error state: show error card with retry button
  if (error) {
    return (
      <div className="container max-w-2xl py-8">
        <h1 className="text-3xl font-bold mb-6">{t("wallet.title")}</h1>
        <Card className="p-8 border-red-200 bg-red-50">
          <div className="flex gap-4">
            <AlertCircle className="w-8 h-8 text-red-600 shrink-0" />
            <div className="flex-1">
              <h2 className="text-lg font-bold text-red-900 mb-2">
                ไม่สามารถโหลดกระเป๋าเงินได้
              </h2>
              <p className="text-red-800 text-sm mb-4">
                เกิดข้อผิดพลาดในการโหลดข้อมูล กรุณาลองใหม่อีกครั้ง
              </p>
              <Button
                onClick={() => refetchSummary()}
                className="bg-red-600 hover:bg-red-700"
              >
                ลองใหม่
              </Button>
            </div>
          </div>
        </Card>
      </div>
    );
  }

  // Policy message for non-refundable wallet (use translation keys)

  // Find the active top-up for payment step
  const activeTopup = activeTopupId
    ? summary?.recentTopups?.find((t: any) => t.id === activeTopupId)
    : null;

  // Old payment step is now removed - slip is uploaded before creating the top-up request
  // This keeps the UI cleaner and prevents incomplete records

  // Main wallet page
  return (
    <div className="container max-w-2xl py-8">
      <h1 className="text-3xl font-bold mb-6">{t("wallet.title")}</h1>

      {/* Policy Notice Card - Visible and Prominent */}
      <Card className="p-6 mb-6 border-l-4 border-l-red-500 bg-red-50">
        <div className="flex gap-3">
          <AlertCircle className="w-6 h-6 text-red-600 flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <h2 className="text-lg font-bold text-red-900 mb-3">{t("wallet.policyTitle")}</h2>
            <ul className="space-y-2 text-sm text-red-800">
              <li className="flex gap-2">
                <span className="text-red-600 font-bold">•</span>
                <span>{t("wallet.policyPoint1")}</span>
              </li>
              <li className="flex gap-2">
                <span className="text-red-600 font-bold">•</span>
                <span>{t("wallet.policyPoint2")}</span>
              </li>
              <li className="flex gap-2">
                <span className="text-red-600 font-bold">•</span>
                <span>{t("wallet.policyPoint3")}</span>
              </li>
              <li className="flex gap-2">
                <span className="text-red-600 font-bold">•</span>
                <span>{t("wallet.policyPoint4")}</span>
              </li>
              <li className="flex gap-2">
                <span className="text-red-600 font-bold">•</span>
                <span>{t("wallet.policyPoint5")}</span>
              </li>
              <li className="flex gap-2">
                <span className="text-red-600 font-bold">•</span>
                <span>{t("wallet.policyPoint6")}</span>
              </li>
              <li className="flex gap-2">
                <span className="text-red-600 font-bold">•</span>
                <span>{t("wallet.policyPoint7")}</span>
              </li>
            </ul>
          </div>
        </div>
      </Card>

      {/* Balance Card */}
      <Card className="p-6 mb-6">
        <div className="text-sm text-gray-600">{t("wallet.currentBalance")}</div>
        <div className="text-4xl font-bold">฿{summary?.balance || "0.00"}</div>
      </Card>

      {/* Top-up Section */}
      <Card className="p-6 mb-6">
        <h2 className="text-xl font-semibold mb-4">{t("wallet.topupRequests")}</h2>
        {!showTopupForm ? (
          <Button onClick={() => setShowTopupForm(true)}>{t("wallet.requestTopup")}</Button>
        ) : (
          <div className="space-y-6">
            {/* 1. Amount Input with Live Bonus Preview */}
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-2">
                {t("wallet.topupAmount")}
              </label>
              <input
                type="number"
                placeholder={t("wallet.topupAmount")}
                value={topupAmount}
                onChange={(e) => setTopupAmount(e.target.value)}
                disabled={isUploading || isCreatingRequest}
                className="w-full px-3 py-2 border rounded"
              />
              
              {/* Live Bonus Preview */}
              {topupAmount && parseFloat(topupAmount) > 0 && (
                <div className="mt-3 p-4 bg-blue-50 border border-blue-200 rounded-lg">
                  {getBonusPreviewQuery.isLoading ? (
                    <div className="flex items-center gap-2 text-sm text-slate-600">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>{t("wallet.loadingBonusInfo")}</span>
                    </div>
                  ) : bonusPreview ? (
                    <div className="space-y-2">
                      <div className="flex justify-between text-sm">
                        <span className="text-slate-700">{t("wallet.requestedAmountLabel")}:</span>
                        <span className="font-semibold">฿{bonusPreview.requestedAmount?.toFixed(2) || topupAmount}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span className="text-slate-700">{t("wallet.bonusLabel")}:</span>
                        <span className="font-semibold text-green-600">
                          {bonusPreview.bonusAmount > 0 ? `+฿${bonusPreview.bonusAmount.toFixed(2)}` : t("wallet.noBonus")}
                        </span>
                      </div>
                      <div className="border-t border-blue-200 pt-2 mt-2 flex justify-between">
                        <span className="font-semibold text-slate-900">{t("wallet.totalToBeCredited")}:</span>
                        <span className="font-bold text-lg text-green-700">
                          ฿{bonusPreview.creditedAmount?.toFixed(2)}
                        </span>
                      </div>
                      {bonusPreview.nextTier && (
                        <div className="mt-3 p-3 bg-white border border-blue-100 rounded text-xs text-slate-700">
                          <p className="font-semibold text-slate-900 mb-1">{t("wallet.nextTierLabel")}:</p>
                          <p>
                            {t("wallet.topupMoreForBonus").replace("{amount}", bonusPreview.nextTier.amountNeeded?.toFixed(2) || "0").replace("{bonus}", bonusPreview.nextTier.bonusAmount || "0")}
                          </p>
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              )}
            </div>

            {/* 2. QR Payment Block */}
            <div>
              <h3 className="text-lg font-semibold mb-3 text-slate-800">{t("wallet.scanQRToPayment")}</h3>
              <Card className="p-6 bg-slate-50 border-2 border-slate-200">
                <div className="flex flex-col items-center">
                  {topupAmount && /^\d+(\.\d{1,2})?$/.test(topupAmount.trim()) && Number(topupAmount) > 0 ? (
                    <PaymentQr request={{ kind: "wallet", amount: topupAmount }} expectedAmount={topupAmount} />
                  ) : <p className="text-sm text-slate-600">กรอกยอดเติมเงินเพื่อแสดง QR รับเงิน</p>}
                </div>
              </Card>
              <p className="text-sm text-slate-600 mt-3 text-center">
                {t("wallet.qrPaymentHelper")}
              </p>
              <p className="text-sm text-slate-500 mt-2 text-center">
                โอนตามยอดที่กรอกด้านบน
              </p>
            </div>

            {/* 3. Slip Upload */}
            <div className="space-y-3">
              <label className="block text-sm font-medium text-slate-700">
                {t("wallet.selectPaymentSlip")}
              </label>
              
              {/* Custom File Input */}
              <div className="relative">
                <input
                  type="file"
                  accept="image/jpeg,image/png,application/pdf"
                  onChange={(e) => handleFileSelect(e.target.files?.[0] || null)}
                  disabled={Boolean(slipBlocked) || isUploading || isCreatingRequest}
                  className="hidden"
                  id="slip-file-input"
                />
                <label
                  htmlFor="slip-file-input"
                  className="flex items-center justify-center gap-2 w-full px-4 py-3 border-2 border-dashed border-slate-300 rounded-lg cursor-pointer hover:border-slate-400 hover:bg-slate-50 transition"
                >
                  <Upload className="w-5 h-5 text-slate-600" />
                  <span className="text-sm font-medium text-slate-700">
                    {selectedFile ? t("wallet.selected") : "เลือกรูปสลิป"}
                  </span>
                </label>
              </div>
              
              {/* Selected File Info */}
              {selectedFile && (
                <div className="bg-green-50 p-3 rounded-lg border border-green-200 flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 flex-1 min-w-0">
                    <CheckCircle className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-green-900 truncate">{selectedFile.name}</p>
                      <p className="text-xs text-green-700">{(selectedFile.size / 1024).toFixed(1)} KB</p>
                    </div>
                  </div>
                  <button
                    onClick={() => {
                      setSelectedFile(null);
                      setFilePreview(null);
                      const input = document.getElementById("slip-file-input") as HTMLInputElement;
                      if (input) input.value = "";
                    }}
                    className="text-green-600 hover:text-green-700 flex-shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}
              
              {/* Image Preview */}
              {filePreview && (
                <div className="rounded-lg overflow-hidden border border-slate-200 bg-slate-50 p-2">
                  <img
                    src={filePreview}
                    alt="Slip preview"
                    className="w-full max-h-48 object-contain rounded"
                  />
                </div>
              )}
              
              <p className="text-xs text-slate-500">
                {t("wallet.acceptedFormats")}
              </p>
            </div>

            {/* 4. Submit Button */}
            <div className="flex gap-2">
              <Button
                onClick={handleCreateTopupWithSlip}
                disabled={Boolean(slipBlocked) || !topupAmount || !selectedFile || isUploading || isCreatingRequest}
                className="flex-1"
              >
                {isUploading || isCreatingRequest ? t("common.pleaseWait") : t("wallet.createRequest")}
              </Button>
              {slipBlocked && <p className="text-sm text-amber-800">ช่องทางแนบสลิปปิดให้บริการชั่วคราว</p>}
              <Button variant="outline" onClick={() => {
                setShowTopupForm(false);
                setTopupAmount("");
                setSelectedFile(null);
              }} disabled={isUploading || isCreatingRequest}>
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        )}

        {/* Bonus Rule Hint */}
        {bonusTiers?.enabled && bonusTiers.tiers.length > 0 && (
          <div className="bg-blue-50 border border-blue-200 rounded p-3 mb-4 text-sm">
            <p className="font-semibold text-blue-900 mb-1">กติกาโบนัส:</p>
            <ul className="text-blue-800 text-xs space-y-1">
              <li>• ยอดเติมต่ำกว่า ฿{bonusTiers.tiers[0].minAmount}: ไม่มีโบนัส</li>
              {bonusTiers.tiers.map((tier, index) => (
                <li key={tier.minAmount}>
                  • ยอดเติมตั้งแต่ ฿{tier.minAmount} ขึ้นไป: รับโบนัส Tier {index + 1} (+฿{tier.bonusAmount})
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Top-up Requests List */}
        <div className="mt-6 space-y-3">
          {summary?.recentTopups && summary.recentTopups.length > 0 ? (
            summary.recentTopups.map((topup: any) => (
              <div key={topup.id} className="border rounded p-3 flex justify-between items-start">
                <div className="flex-1">
                  <div className="font-semibold">฿{topup.requestedAmount}</div>
                  {topup.status === "approved" && (topup.bonusAmount || topup.creditedAmount) && (
                    <div className="text-xs text-gray-600 mt-1">
                      {Number(topup.bonusAmount) > 0 && <div>โบนัส: +฿{formatPurchaseMoney(topup.bonusAmount)}</div>}
                      {topup.creditedAmount !== null && topup.creditedAmount !== undefined && <div className="font-semibold text-green-700">ยอดเงินที่ได้รับ: ฿{formatPurchaseMoney(topup.creditedAmount)}</div>}
                    </div>
                  )}
                  <div className="text-sm text-gray-600 mt-1">{formatPurchaseTime(topup.createdAt)}</div>
                </div>
                <div className="flex flex-col items-end gap-2">
                  <Badge variant={topup.status === "pending" ? "outline" : topup.status === "approved" ? "default" : "destructive"}>
                    {topup.status === "pending" && t("order.status.pending")}
                    {topup.status === "approved" && t("order.status.approved")}
                    {topup.status === "rejected" && t("order.status.rejected")}
                    {topup.status === "pending_review" && "รอตรวจสอบ"}
                    {topup.status === "cancelled" && "ยกเลิก"}
                  </Badge>
                  {topup.status === "rejected" && topup.rejectionReason && (
                    <p className="text-xs text-red-600 max-w-xs text-right">{topup.rejectionReason}</p>
                  )}

                </div>
              </div>
            ))
          ) : (
            <p className="text-sm text-gray-500">{t("wallet.noTopups")}</p>
          )}
        </div>
      </Card>

      {/* Transactions */}
      <Card className="p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h2 className="text-xl font-semibold">{t("wallet.recentTransactions")}</h2>
          <Link href="/orders/chapters" className="text-sm text-primary underline">ดูประวัติการซื้อ</Link>
        </div>
        <div className="space-y-2">
          {summary?.recentTransactions && summary.recentTransactions.length > 0 ? (
            summary.recentTransactions.map((tx) => {
              const chapter = tx.chapterPurchase;
              const order = tx.orderReceipt;
              const target = chapter ? purchaseActionHref({ kind: "chapter", id: chapter.id }) : order
                ? purchaseActionHref({ kind: "order", id: order.id }) : null;
              const delta = Math.round(Number(tx.balanceAfter) * 100) - Math.round(Number(tx.balanceBefore) * 100);
              const label = tx.referenceType === "episode_purchase" ? "ซื้อรายบท"
                : tx.referenceType === "order" ? "ชำระคำสั่งซื้อ"
                : tx.type === "adjust" ? "ปรับยอดเงิน"
                : tx.type === "topup_pending" ? "เติมเงินรอตรวจสอบ"
                : tx.type === "topup_rejected" ? "เติมเงินไม่ผ่าน"
                : tx.type === "topup_approved" ? "เติมเงินสำเร็จ"
                : tx.type === "refund" ? "คืนเงิน" : tx.type === "debit" ? "หักเงิน" : "รายการกระเป๋าเงิน";
              return <div key={tx.id} className="flex items-start gap-3 justify-between text-sm py-3 border-b">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{label}</p>
                  {chapter && <p className="break-words">{chapter.novelTitle ?? "ไม่พบชื่อนิยาย"} · ตอน {chapter.episodeNumber ?? "—"}{chapter.episodeTitle ? ` • ${chapter.episodeTitle}` : ""}</p>}
                  {order && <div className="break-words">
                    {order.novelTitle && <p>{order.novelTitle}{order.episodeNumber ? ` · ตอน ${order.episodeNumber}` : ""}{order.episodeTitle ? ` • ${order.episodeTitle}` : ""}{order.itemCount && order.itemCount > 1 ? ` และอีก ${order.itemCount - 1} รายการ` : ""}</p>}
                    <p className="text-xs text-muted-foreground">คำสั่งซื้อ {order.orderNumber}</p>
                  </div>}
                  {tx.referenceType === "episode_purchase" && !chapter && <p className="text-xs text-muted-foreground">ไม่พบรายละเอียดที่เชื่อมกับธุรกรรมนี้</p>}
                  <p className="text-xs text-muted-foreground">{formatPurchaseTime(tx.createdAt)}</p>
                  {target && <Link href={target} className="text-primary underline inline-block mt-1">ดูรายละเอียด</Link>}
                </div>
                <div className="shrink-0 text-right">
                  <div className={delta < 0 ? "text-red-600" : delta > 0 ? "text-green-600" : "text-muted-foreground"}>
                    {delta < 0 ? "-" : delta > 0 ? "+" : ""}฿{formatPurchaseMoney(Math.abs(delta) / 100)}
                  </div>
                  {delta === 0 && Number(tx.amount) !== 0 && <p className="text-xs text-muted-foreground">ยอดรายการ ฿{formatPurchaseMoney(Math.abs(Number(tx.amount)))}</p>}
                  <div className="text-xs text-muted-foreground">คงเหลือ ฿{formatPurchaseMoney(tx.balanceAfter)}</div>
                </div>
              </div>;
            })
          ) : (
            <p className="text-sm text-gray-500">{t("wallet.noTransactions")}</p>
          )}
        </div>
      </Card>
    </div>
  );
}
