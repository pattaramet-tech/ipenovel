// @vitest-environment jsdom
import React, { createElement } from "react";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { LanguageProvider, translations } from "@/contexts/LanguageContext";

const state = vi.hoisted(() => ({ signedIn: true, loading: false, navigate: vi.fn() }));
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ isAuthenticated: state.signedIn, user: state.signedIn ? { id: 42 } : null }),
}));
vi.mock("wouter", () => ({
  useLocation: () => ["/", state.navigate], useParams: () => ({ orderId: "37" }),
}));
vi.mock("@/hooks/useDocumentHead", () => ({ useDocumentHead: vi.fn() }));
vi.mock("@/const", () => ({ getLoginUrl: () => "/qa/login" }));

function show(lang = "th") {
  localStorage.setItem("language", lang);
  render(createElement(LanguageProvider, null, createElement(Page)));
}
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
  state.signedIn = true;
  state.loading = false;
});
afterEach(() => {
  cleanup();
  localStorage.removeItem("language");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
import Page from "./PaymentPage";

const api = vi.hoisted(() => ({
  detail: vi.fn(), upload: vi.fn(), submit: vi.fn(), success: vi.fn(), error: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: api.success, error: api.error } }));
vi.mock("@/lib/trpc", () => ({ trpc: {
  paymentQr: { get: { useQuery: () => ({ data: { amount: "49.00", mode: "static", imageUrl: "/qa/qr.png" } }) } },
  checkout: { maintenanceStatus: { useQuery: () => ({ data: { enabled: false } }) } },
  payment: { uploadSlipFile: { useMutation: () => ({ mutateAsync: api.upload }) } },
  orders: {
    detail: { useQuery: api.detail },
    uploadPaymentSlip: { useMutation: ({ onSuccess }: { onSuccess: () => void }) => ({
      mutateAsync: async (payload: unknown) => {
        const result = await api.submit(payload);
        onSuccess();
        return result;
      },
    }) },
  },
} }));
beforeEach(() => {
  api.detail.mockImplementation(() => ({ isLoading: state.loading, data: {
    order: { id: 37, orderNumber: "QA-0037", totalAmount: "49.00", subtotal: "49.00" },
    payment: { status: "pending" },
  } }));
  api.upload.mockResolvedValue({ slipImageUrl: "/qa/slip.png" });
  api.submit.mockResolvedValue({ providerVerification: { outcome: "REVIEW_REQUIRED" } });
});
function input() {
  return document.querySelector<HTMLInputElement>('input[type="file"]')!;
}
function select(type = "image/png", size = 3) {
  const file = new File([new Uint8Array(size)], "qa.png", { type });
  fireEvent.change(input(), { target: { files: [file] } });
}
function submit() {
  show();
  select();
  fireEvent.click(screen.getByRole("button"));
}

describe("PaymentPage", () => {
  it("should render the Payment page component", () => {
    show(); expect(screen.getByText("สรุปคำสั่งซื้อ")).toBeTruthy();
  });

  it("should have Payment route in App.tsx", () => {
    expect(readFileSync("client/src/App.tsx", "utf8")).toContain('<Route path={"/payment/:orderId"} component={PaymentPage}');
  });

  it("should display QR payment image", () => {
    show(); expect(screen.getByRole("img").getAttribute("src")).toBe("/qa/qr.png");
  });

  it("should display order summary", () => {
    show(); expect(screen.getByText("QA-0037")).toBeTruthy();
    expect(document.body.textContent).toContain("49.00");
  });

  it("should display payment instructions in Thai", () => {
    show(); expect(screen.getByText("สแกน QR")).toBeTruthy();
  });

  it("should allow slip file upload", () => {
    show(); expect(input().accept).toBe("image/jpeg,image/png,application/pdf");
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    select(); expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(false);
  });

  it("should validate file type", () => {
    show(); select("text/plain");
    expect(api.error).toHaveBeenCalledWith(translations.th["payment.invalidFileType"]);
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("should validate file size", () => {
    show(); select("image/png", 5242881);
    expect(api.error).toHaveBeenCalledWith(translations.th["payment.fileTooLarge"]);
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("should show file selection feedback", () => {
    show(); select(); expect(document.body.textContent).toContain("qa.png");
  });

  it("should submit slip and update order status", async () => {
    submit();
    await waitFor(() => expect(api.submit).toHaveBeenCalledWith({ orderId: 37, slipImageUrl: "/qa/slip.png" }));
    expect(api.upload).toHaveBeenCalledWith({ fileName: "qa.png", mimeType: "image/png", context: "payment_page", fileBase64: "data:image/png;base64,AAAA" });
    expect(api.submit).toHaveBeenCalledTimes(1);
  });

  it("should show pending review state after submission", async () => {
    submit(); await waitFor(() => expect(api.success).toHaveBeenCalledWith(expect.stringContaining("requires admin review")));
  });

  it("should redirect to orders page after submission", async () => {
    submit(); await waitFor(() => expect(state.navigate).toHaveBeenCalledWith("/orders"));
  });

  it("should require authentication", () => {
    state.signedIn = false; show();
    expect(api.detail.mock.calls[0][1].enabled).toBe(false);
    expect(input()).toBeNull();
    expect(screen.getByRole("link").getAttribute("href")).toBe("/qa/login");
  });

  it("should show loading state while fetching order", () => {
    state.loading = true; show();
    expect(document.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
    expect(input()).toBeNull();
  });

  it("should handle upload errors gracefully", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    api.upload.mockRejectedValueOnce(new Error("QA upload failure"));
    submit();
    await waitFor(() => expect(api.error).toHaveBeenCalledWith("QA upload failure"));
    expect(api.submit).not.toHaveBeenCalled();
    expect(state.navigate).not.toHaveBeenCalled();
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(false);
  });

  it("should support Thai language", () => {
    show("th"); expect(screen.getByText("สรุปคำสั่งซื้อ")).toBeTruthy();
  });

  it("should support English language", () => {
    show("en"); expect(screen.getByText("Order Summary")).toBeTruthy();
  });

  it("should have mobile-friendly layout", () => {
    show();
    expect(input().closest(".container.mx-auto.px-4.max-w-2xl")).not.toBeNull();
    expect(screen.getByRole("button").classList.contains("w-full")).toBe(true);
    expect(screen.getByRole("img").classList.contains("w-full")).toBe(true);
  });
});
