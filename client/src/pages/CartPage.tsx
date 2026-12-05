import { useAuth } from "@/_core/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { trpc } from "@/lib/trpc";
import { useLocation } from "wouter";
import { getLoginUrl } from "@/const";
import {
  Trash2,
  ShoppingCart,
  Maximize2,
  X,
  TicketPercent,
  CheckCircle2,
  ChevronRight,
  Tag,
  AlertCircle,
  Info,
} from "lucide-react";
import { toast } from "sonner";
import { useLanguage } from "@/contexts/LanguageContext";
import { useEffect, useState } from "react";
import { PAYMENT_DETAILS } from "@/constants/payment";
import { PaymentQr } from "@/components/PaymentQr";
import { useDocumentHead } from "@/hooks/useDocumentHead";
import { resolveUploadFailureMessage, resolveCheckoutFailureMessage, resolveCheckoutSuccessMessage } from "./checkoutOutcome";
import { CheckoutMaintenanceBanner } from "@/components/CheckoutMaintenanceBanner";

export default function CartPage() {
  useDocumentHead({ robots: "noindex,nofollow" });
  const { isAuthenticated, user } = useAuth();
  const [, navigate] = useLocation();
  const { t } = useLanguage();
  const [couponInput, setCouponInput] = useState("");
  const [appliedCouponCode, setAppliedCouponCode] = useState("");
  const [pointsToRedeem, setPointsToRedeem] = useState("");
  const [discountAmount, setDiscountAmount] = useState("0.00");
  const [showSlipUpload, setShowSlipUpload] = useState(false);
  const [selectedSlipFile, setSelectedSlipFile] = useState<File | null>(null);
  const [isUploadingSlip, setIsUploadingSlip] = useState(false);
  const [showQRFullscreen, setShowQRFullscreen] = useState(false);
  const [slipPreview, setSlipPreview] = useState<string | null>(null);
  const [appliedCoupon, setAppliedCoupon] = useState<any | null>(null);
  const [showCouponPicker, setShowCouponPicker] = useState(false);
  const utils = trpc.useUtils();
  const maintenanceQuery = trpc.checkout.maintenanceStatus.useQuery(undefined, {
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const maintenance = maintenanceQuery.data;
  const slipBlocked = maintenance?.enabled && (maintenance.scope === "slip_only" || maintenance.scope === "all_checkout");
  const allCheckoutBlocked = maintenance?.enabled && maintenance.scope === "all_checkout";

  useEffect(() => {
    if (maintenanceQuery.error) {
      console.warn("[checkout-maintenance] status unavailable; checkout remains enabled");
    }
  }, [maintenanceQuery.error]);

  const { data: cartData, isLoading: cartLoading, refetch: refetchCart } = trpc.cart.get.useQuery(undefined, {
    enabled: isAuthenticated,
  });

  const { data: pointsData } = trpc.points.balance.useQuery(undefined, { enabled: isAuthenticated });

  const items = cartData?.items || [];
  const subtotal = items.reduce((sum, item) => sum + parseFloat(item.price.toString()), 0).toFixed(2);

  const { data: activeCoupons = [], isLoading: couponsLoading, error: couponsError } = trpc.checkout.activeCoupons.useQuery(
    items.length > 0 ? { subtotal } : undefined,
    { enabled: isAuthenticated && items.length > 0 }
  );

  useEffect(() => {
    setCouponInput("");
    setAppliedCouponCode("");
    setAppliedCoupon(null);
    setDiscountAmount("0.00");
  }, [subtotal]);

  const removeFromCartMutation = trpc.cart.remove.useMutation({
    onSuccess: () => {
      toast.success(t("common.success"));
      utils.cart.get.invalidate();
    },
    onError: () => {
      toast.error(t("common.error"));
    },
  });

  const formatBaht = (value: string | number | undefined | null) => {
    const amount = Number.parseFloat(String(value ?? "0"));
    const safeAmount = Number.isFinite(amount) ? amount : 0;
    return safeAmount.toLocaleString("th-TH", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  };

  const handleApplyCoupon = async (code: string, coupon?: any) => {
    const normalizedCode = String(code || "").trim().toUpperCase();

    if (!normalizedCode) {
      toast.error(t("common.error"));
      return;
    }

    try {
      const result = await utils.checkout.validateCoupon.fetch({
        couponCode: normalizedCode,
        subtotal,
      });

      setAppliedCouponCode(normalizedCode);
      setDiscountAmount(result.discountAmount);
      setAppliedCoupon(result.coupon || coupon || { code: normalizedCode });
      setShowCouponPicker(false);
      toast.success(t("common.success"));
    } catch (error: any) {
      const errorMessage = error?.message || t("common.error");
      toast.error(errorMessage);
    }
  };

  const handleValidateCoupon = () => handleApplyCoupon(couponInput);

  const handleClearCoupon = () => {
    setCouponInput("");
    setAppliedCouponCode("");
    setDiscountAmount("0.00");
    setAppliedCoupon(null);
    toast.success("Coupon removed");
  };

  const createOrderMutation = trpc.checkout.create.useMutation({
    onSuccess: (order) => {
      // Don't show toast here - handleCheckoutWithSlip shows OCR/payment result message
      setShowSlipUpload(false);
      setSelectedSlipFile(null);
      utils.cart.get.invalidate();
    },
    onError: (error: any) => {
      const errorMessage = error?.message || t("common.error");
      toast.error(errorMessage);
    },
  });

  const walletCheckoutMutation = trpc.checkout.walletCheckout.useMutation({
    onSuccess: () => {
      toast.success(t("wallet.walletCheckoutSuccess"));
      utils.cart.get.invalidate();
      navigate("/my-novels");
    },
    onError: (error: any) => {
      const errorMessage = error?.message || t("wallet.walletCheckoutFailed");
      toast.error(errorMessage);
    },
  });

  const uploadSlipFileMutation = trpc.payment.uploadSlipFile.useMutation();

  const fileToBase64 = async (file: File): Promise<string> => {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const result = e.target?.result as string;
        resolve(result);
      };
      reader.onerror = () => reject(new Error("File read failed"));
      reader.readAsDataURL(file);
    });
  };

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Card className="w-full max-w-md">
          <CardContent className="pt-6 text-center">
            <p className="text-slate-600 mb-4">{t("common.pleaseSignIn")}</p>
            <Button asChild>
              <a href={getLoginUrl()}>{t("nav.login")}</a>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (cartLoading) {
    return (
      <div className="container max-w-4xl py-8">
        <div className="space-y-4">
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-20 w-full" />
          ))}
        </div>
      </div>
    );
  }

  // Safe points redemption clamping
  const subtotalNum = Number(subtotal) || 0;
  const discountNum = Number(discountAmount) || 0;
  const requestedPoints = Math.max(0, Number(pointsToRedeem) || 0);
  const pointBalance = Number(pointsData?.balance) || 0;
  const maxRedeemable = Math.max(0, subtotalNum - discountNum);
  const safePointsToRedeem = Math.min(requestedPoints, pointBalance, maxRedeemable);
  const total = Math.max(0, subtotalNum - discountNum - safePointsToRedeem).toFixed(2);

  const handleCheckoutWithSlip = async () => {
    if (slipBlocked) return;
    if (items.length === 0) {
      toast.error(t("cart.empty"));
      return;
    }
    if (!selectedSlipFile) {
      toast.error(t("payment.selectFileFirst"));
      return;
    }

    setIsUploadingSlip(true);

    // Step 1: Upload file to S3. Kept in its own try/catch, separate from
    // checkout.create below - an error here is genuinely an upload failure
    // (no Order exists yet), so it is the only case allowed to show
    // payment.uploadFailed.
    let uploadResult: { slipImageUrl: string };
    try {
      const base64 = await fileToBase64(selectedSlipFile);
      const mimeType = selectedSlipFile.type as "image/jpeg" | "image/png" | "application/pdf";
      uploadResult = await uploadSlipFileMutation.mutateAsync({
        fileName: selectedSlipFile.name,
        mimeType,
        fileBase64: base64,
        context: "checkout",
        orderTotal: Number(total),
      });
    } catch (error: any) {
      toast.error(resolveUploadFailureMessage(error, t));
      setIsUploadingSlip(false);
      return;
    }

    // Step 2: Create the order with the uploaded slip URL. The upload above
    // already succeeded, so any error here is a checkout-specific failure
    // (e.g. the cart was already consumed by a concurrent submission) - it
    // must never be shown as "upload failed", and no Order was committed at
    // this point, so retrying is safe. A successful response here always
    // means the Order/Payment already committed server-side, even if
    // post-commit OCR processing was deferred - see resolveCheckoutSuccessMessage.
    try {
      const orderResult = await createOrderMutation.mutateAsync({
        couponCode: appliedCouponCode || undefined,
        pointsToRedeem: safePointsToRedeem > 0 ? safePointsToRedeem.toFixed(2) : undefined,
        slipImageUrl: uploadResult.slipImageUrl,
      });

      toast.success(resolveCheckoutSuccessMessage(orderResult?.slipResult, t));
      navigate("/orders");
    } catch (error: any) {
      toast.error(resolveCheckoutFailureMessage(error, t));
    } finally {
      setIsUploadingSlip(false);
    }
  };

  const handleCheckout = async () => {
    if (slipBlocked || createOrderMutation.isPending || walletCheckoutMutation.isPending) return;
    if (items.length === 0) {
      toast.error(t("cart.empty"));
      return;
    }
    if (appliedCoupon?.requiresOrderBeforePayment) {
      // Bind the campaign award to an order before displaying any payment QR.
      // PaymentPage uploads the slip to that same order using the saved total.
      try {
        const order = await createOrderMutation.mutateAsync({couponCode:appliedCouponCode,pointsToRedeem:safePointsToRedeem>0?safePointsToRedeem.toFixed(2):undefined});
        navigate(`/payment/${order.id}`);
      } catch { /* mutation reports the error; no QR or transfer prompt */ }
      return;
    }
    setShowSlipUpload(true);
  };

  const handleSlipFileSelect = (file: File | null) => {
    if (!file) {
      setSelectedSlipFile(null);
      setSlipPreview(null);
      return;
    }

    if (!["image/jpeg", "image/png", "application/pdf"].includes(file.type)) {
      toast.error(t("payment.invalidFileType"));
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      toast.error(t("payment.fileTooLarge"));
      return;
    }

    setSelectedSlipFile(file);

    const reader = new FileReader();
    reader.onload = (e) => {
      setSlipPreview(e.target?.result as string);
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="container max-w-4xl py-8">
      <div className="flex items-center justify-between mb-8">
        <h1 className="text-3xl font-bold">{t("nav.cart")}</h1>
        <ShoppingCart className="w-8 h-8 text-blue-600" />
      </div>

      {items.length === 0 ? (
        <Card>
          <CardContent className="pt-6 text-center">
            <ShoppingCart className="w-12 h-12 text-slate-400 mx-auto mb-4" />
            <p className="text-slate-600">{t("cart.empty")}</p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-4">
            {items.map((item: any) => (
              <Card key={item.id}>
                <CardContent className="pt-6">
                  <div className="flex justify-between items-start">
                    <div className="flex-1">
                      <h3 className="font-semibold text-lg">{item.novel?.title || t("cart.selectedItem")}</h3>
                      <p className="text-sm text-slate-600">
                        {item.episode?.episodeNumber && item.episode?.title
                          ? `ตอนที่ ${item.episode.episodeNumber}: ${item.episode.title}`
                          : item.episode?.episodeNumber
                          ? `ตอนที่ ${item.episode.episodeNumber}`
                          : t("cart.selectedItem")}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="font-bold text-lg">{formatBaht(item.price)} {t("common.baht")}</p>
                      <button
                        onClick={() => removeFromCartMutation.mutate({ cartItemId: item.id })}
                        className="text-red-600 hover:text-red-700 mt-2 flex items-center gap-1"
                      >
                        <Trash2 className="w-4 h-4" />
                        {t("common.remove")}
                      </button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          <div className="lg:col-span-1">
            <Card className="sticky top-4">
              <CardHeader>
                <CardTitle>{t("cart.summary")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex justify-between text-sm">
                  <span>{t("cart.subtotal")}</span>
                  <span>{formatBaht(subtotal)} {t("common.baht")}</span>
                </div>

                {appliedCoupon && (
                  <div className="flex justify-between text-sm text-green-600">
                    <span>{t("cart.discount")}</span>
                    <span>-{formatBaht(discountAmount)} {t("common.baht")}</span>
                  </div>
                )}

                {safePointsToRedeem > 0 && (
                  <div className="flex justify-between text-sm text-blue-600">
                    <span>{t("cart.pointsRedeemed")}</span>
                    <span>-{formatBaht(safePointsToRedeem)} {t("common.baht")}</span>
                  </div>
                )}

                <div className="border-t pt-4 flex justify-between font-bold">
                  <span>{t("cart.total")}</span>
                  <span>{formatBaht(total)} {t("common.baht")}</span>
                </div>

                {!appliedCoupon && (
                  <div className="space-y-2">
                    <button
                      onClick={() => setShowCouponPicker(true)}
                      className="w-full px-3 py-2 border rounded text-sm hover:bg-slate-50 flex items-center justify-center gap-2"
                    >
                      <TicketPercent className="w-4 h-4" />
                      {t("cart.applyCoupon")}
                    </button>
                  </div>
                )}

                {appliedCoupon && (
                  <div className="bg-green-50 p-3 rounded border border-green-200 flex items-center justify-between">
                    <span className="text-sm text-green-700 font-semibold">{appliedCoupon.code}</span>
                    <button onClick={handleClearCoupon} className="text-green-600 hover:text-green-700">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}

                <div className="border-t pt-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-sm font-semibold">{t("cart.redeemPoints")}</p>
                    <p className="text-xs text-slate-600">
                      {t("cart.availablePoints")}: {formatBaht(pointsData?.balance || "0")} pts
                    </p>
                  </div>

                  <Input
                    placeholder={t("cart.pointsToRedeem")}
                    type="number"
                    min="0"
                    max={Math.min(pointBalance, maxRedeemable)}
                    value={pointsToRedeem}
                    onChange={(e) => setPointsToRedeem(e.target.value)}
                    disabled={pointBalance <= 0 || maxRedeemable <= 0}
                  />

                  {requestedPoints > safePointsToRedeem && (
                    <p className="text-xs text-orange-600">
                      ระบบจะใช้พอยท์ได้สูงสุด {formatBaht(safePointsToRedeem)} พอยท์ ตามยอดคงเหลือและยอดหลังหักคูปอง
                    </p>
                  )}
                </div>

                <div className="space-y-2 pt-4 border-t">
                  <CheckoutMaintenanceBanner status={maintenance} className="mb-3" />
                  <Button
                    onClick={handleCheckout}
                    className="w-full bg-blue-600 hover:bg-blue-700"
                    disabled={Boolean(slipBlocked) || isUploadingSlip || createOrderMutation.isPending || walletCheckoutMutation.isPending}
                  >
                    {isUploadingSlip ? t("common.loading") : t("cart.proceedToPayment")}
                  </Button>
                  <Button
                    onClick={() => walletCheckoutMutation.mutate({ couponCode: appliedCouponCode || undefined, pointsToRedeem: safePointsToRedeem > 0 ? safePointsToRedeem.toFixed(2) : undefined })}
                    variant="outline"
                    className="w-full"
                    disabled={Boolean(allCheckoutBlocked) || walletCheckoutMutation.isPending || createOrderMutation.isPending}
                  >
                    {t("wallet.payWithWallet")}
                  </Button>
                  {slipBlocked && (
                    <p className="text-sm text-amber-800 flex items-center gap-2">
                      <Info className="h-4 w-4" aria-hidden="true" />
                      ช่องทางแนบสลิปปิดให้บริการชั่วคราว
                    </p>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      )}

      {showCouponPicker && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <Card className="w-full max-w-md">
            <CardHeader>
              <CardTitle>{t("cart.applyCoupon")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex gap-2">
                <Input
                  value={couponInput}
                  onChange={(e) => setCouponInput(e.target.value)}
                  placeholder={t("cart.couponCode")}
                  onKeyPress={(e) => e.key === "Enter" && handleValidateCoupon()}
                />
                <Button onClick={handleValidateCoupon} className="bg-blue-600 hover:bg-blue-700">
                  {t("common.apply")}
                </Button>
              </div>

              {activeCoupons.length > 0 && (
                <div className="space-y-2">
                  <p className="text-sm font-semibold text-slate-700">{t("cart.availableCoupons")}</p>
                  {activeCoupons.map((coupon: any) => (
                    <button
                      key={coupon.id}
                      onClick={() => handleApplyCoupon(coupon.code, coupon)}
                      className="w-full p-3 border rounded text-left hover:bg-blue-50 transition"
                    >
                      <div className="flex justify-between items-center">
                        <span className="font-semibold text-blue-600">{coupon.code}</span>
                        <span className="text-sm text-slate-600">
                          {coupon.discountType === "percentage" ? `${coupon.discountValue}%` : `${formatBaht(coupon.discountValue)}`}
                        </span>
                      </div>
                    </button>
                  ))}
                </div>
              )}

              <Button onClick={() => setShowCouponPicker(false)} variant="outline" className="w-full">
                {t("common.close")}
              </Button>
            </CardContent>
          </Card>
        </div>
      )}

      {showSlipUpload && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4 overflow-y-auto">
          <Card className="w-full max-w-md my-8">
            <CardHeader>
              <CardTitle>{t("payment.uploadSlip")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="bg-blue-50 p-4 rounded-lg border border-blue-200">
                <p className="text-sm text-blue-700 mb-1">{t("payment.transferAmount")}</p>
                <p className="text-2xl font-bold text-blue-900">{formatBaht(total)} {t("common.baht")}</p>
              </div>

              <div className="bg-white p-4 rounded-lg border border-slate-200">
                <p className="text-sm font-medium text-slate-700 mb-3">{t("payment.qrPayment")}</p>
                <PaymentQr request={{ kind: "cart", couponCode: appliedCouponCode || undefined, pointsToRedeem: safePointsToRedeem.toString() }} expectedAmount={total} />
              </div>

              <div className="bg-slate-50 p-3 rounded-lg border border-slate-200 text-sm">
                <p className="font-medium text-slate-700 mb-2">{t("payment.bankDetails")}</p>
                <div className="space-y-1 text-slate-600 text-xs">
                  <p><span className="font-medium">{t("payment.bank")}:</span> {PAYMENT_DETAILS.bankName}</p>
                  <p><span className="font-medium">{t("payment.accountName")}:</span> {PAYMENT_DETAILS.accountName}</p>
                  <p><span className="font-medium">{t("payment.accountNumber")}:</span> {PAYMENT_DETAILS.accountNumber}</p>
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-sm font-medium text-slate-700">{t("payment.selectFile")}</label>
                <input
                  type="file"
                  accept="image/jpeg,image/png,application/pdf"
                  onChange={(e) => handleSlipFileSelect(e.target.files?.[0] || null)}
                  disabled={Boolean(slipBlocked) || isUploadingSlip}
                  className="w-full px-3 py-2 border rounded text-sm"
                />
                <p className="text-xs text-slate-500">{t("payment.fileRequirements")}</p>

                {selectedSlipFile && (
                  <div className="bg-green-50 p-3 rounded border border-green-200 flex items-center justify-between">
                    <div>
                      <p className="text-sm font-semibold text-green-700">{selectedSlipFile.name}</p>
                      <p className="text-xs text-green-700">{(selectedSlipFile.size / 1024).toFixed(1)} KB</p>
                    </div>
                    <button
                      onClick={() => handleSlipFileSelect(null)}
                      className="text-green-600 hover:text-green-700 flex-shrink-0"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                )}

                {slipPreview && (
                  <div className="relative">
                    <img src={slipPreview} alt="Preview" className="w-full h-48 object-cover rounded border" />
                    <button
                      onClick={() => setShowQRFullscreen(true)}
                      className="absolute top-2 right-2 bg-white/80 hover:bg-white p-2 rounded"
                    >
                      <Maximize2 className="w-4 h-4" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex gap-2">
                <Button
                  onClick={handleCheckoutWithSlip}
                  className="flex-1 bg-blue-600 hover:bg-blue-700"
                  disabled={Boolean(slipBlocked) || !selectedSlipFile || isUploadingSlip}
                >
                  {isUploadingSlip ? t("common.uploading") : t("payment.uploadAndCheckout")}
                </Button>
                <Button
                  onClick={() => {
                    setShowSlipUpload(false);
                    setSelectedSlipFile(null);
                    setSlipPreview(null);
                  }}
                  variant="outline"
                >
                  {t("common.cancel")}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {showQRFullscreen && slipPreview && (
        <div className="fixed inset-0 bg-black/90 flex items-center justify-center z-50 p-4">
          <div className="relative max-w-2xl w-full">
            <img src={slipPreview} alt="Full Preview" className="w-full h-auto rounded" />
            <button
              onClick={() => setShowQRFullscreen(false)}
              className="absolute top-4 right-4 bg-white/80 hover:bg-white p-2 rounded"
            >
              <X className="w-6 h-6" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
