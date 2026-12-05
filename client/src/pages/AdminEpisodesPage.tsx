import AdminLayout from "@/components/AdminLayout";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { trpc } from "@/lib/trpc";
import { useState, useEffect, useMemo, useRef } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import { toast } from "sonner";
import { Plus, Edit2, Trash2, Loader2, ArrowLeft, Search } from "lucide-react";
import { useLocation, useSearch } from "wouter";
import { useScopedPageSelection } from "@/lib/useScopedPageSelection";
import { csvCell } from "@/lib/adminManagementCsv";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { formatContentTimestamp } from "@/lib/formatContentTimestamp";

interface AdminEpisodesPageProps {
  params?: {
    novelId?: string;
  };
}

type SortOption = "newest" | "oldest" | "title_asc" | "title_desc" | "number";
type PublishFilter = "all" | "draft" | "published";
const statusFromSearch = (search: string): PublishFilter => {
  const status = new URLSearchParams(search).get("status");
  return status === "draft" || status === "published" ? status : "all";
};

const SORT_OPTION_MAP: Record<SortOption, { sortBy: "createdAt" | "title" | "episodeNumber"; sortOrder: "asc" | "desc" }> = {
  number: { sortBy: "episodeNumber", sortOrder: "asc" },
  newest: { sortBy: "createdAt", sortOrder: "desc" },
  oldest: { sortBy: "createdAt", sortOrder: "asc" },
  title_asc: { sortBy: "title", sortOrder: "asc" },
  title_desc: { sortBy: "title", sortOrder: "desc" },
};

const SEARCH_DEBOUNCE_MS = 400;

export default function AdminEpisodesPage({ params }: AdminEpisodesPageProps) {
  const [, navigate] = useLocation();
  const { user } = useAuth();
  const urlSearch = useSearch();
  const linkedNovels = useMemo(() => {
    const raw = new URLSearchParams(urlSearch).get("novels");
    if (!raw) return { ids: undefined, invalid: false };
    const values = raw.split(",");
    if (values.length > 100 || values.some(value => !/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647)) {
      return { ids: undefined, invalid: true };
    }
    return { ids: Array.from(new Set(values.map(Number))), invalid: false };
  }, [urlSearch]);
  const scopedNovelId = params?.novelId ? parseInt(params.novelId) : undefined;
  const isScoped = !!scopedNovelId;

  const [novelFilter, setNovelFilter] = useState<number | undefined>(scopedNovelId);
  const [searchTerm, setSearchTerm] = useState("");
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState("");
  const [sortOption, setSortOption] = useState<SortOption>("newest");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const fromPackage = useMemo(() => {
    const raw = new URLSearchParams(urlSearch).get("packageId");
    const id = raw && /^[1-9]\d{0,9}$/.test(raw) && Number(raw) <= 2147483647 ? Number(raw) : undefined;
    return { id, invalid: Boolean(raw && !id) };
  }, [urlSearch]);
  const [splitOnly, setSplitOnly] = useState(false);
  const [contentState, setContentState] = useState<"all" | "with" | "without">("all");
  const [recovery, setRecovery] = useState<"all" | "before_latest" | "between">("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [dateField, setDateField] = useState<"created" | "updated" | "published">("created");
  const dateValid = !dateFrom || !dateTo || dateFrom <= dateTo;
  const [rangeFrom, setRangeFrom] = useState("");
  const [rangeTo, setRangeTo] = useState("");
  const validNumber = (v: string) => !v || /^[0-9]{1,14}([.][0-9]{1,6})?$/.test(v);
  const rangeValid = validNumber(rangeFrom) && validNumber(rangeTo) &&
    (!rangeFrom || !rangeTo || Number(rangeFrom) <= Number(rangeTo));
  const [density, setDensity] = useState<"compact" | "comfortable">("compact");
  const [publication, setPublication] = useState<PublishFilter>(() => statusFromSearch(urlSearch));
  const [saleMode, setSaleMode] = useState<"all" | "chapter" | "package">("all");
  useEffect(() => {
    setPublication(statusFromSearch(urlSearch));
    setNovelFilter(scopedNovelId);
  }, [urlSearch, scopedNovelId]);
  const selectionScope = JSON.stringify([
    scopedNovelId, novelFilter, searchTerm, publication, saleMode, sortOption, pageSize, urlSearch, rangeFrom, rangeTo, splitOnly, contentState, recovery, dateFrom, dateTo, dateField,
  ]);
  const selection = useScopedPageSelection(selectionScope);
  const latestScope = useRef(selectionScope);
  useEffect(() => { latestScope.current = selectionScope; }, [selectionScope]);
  const [selectingFiltered, setSelectingFiltered] = useState(false);
  const [publishPlan, setPublishPlan] = useState<{
    ids: number[]; scope: string; planHash: string; publishableCount: number;
    action: { kind: "publish" } | { kind: "draft" } | { kind: "price"; price: string };
    items: { id: number; number: string; title: string; reason: string | null; currentPrice: string | null }[];
  } | null>(null);
  const [openDialog, setOpenDialog] = useState(false);
  const [editingEpisodeId, setEditingEpisodeId] = useState<number | null>(null);
  const [editingEpisode, setEditingEpisode] = useState<any>(null);
  const [formData, setFormData] = useState({
    novelId: scopedNovelId || 0,
    episodeNumber: "",
    title: "",
    description: "",
    price: "0",
    isFree: false,
    fileUrl: "",
    content: "",
    contentFormat: "plain_text" as "plain_text" | "markdown" | "html",
    // "chapter" = single episode, sold via direct wallet purchase ("ซื้อทันที").
    // "package" = multi-chapter bundle, sold via cart/checkout, web-read only.
    saleMode: "chapter" as "chapter" | "package",
    isPublished: true,
    publishedAt: new Date() as Date | undefined,
    sortOrder: 0,
  });

  // Debounce search ~400ms and reset to page 1 whenever search/filter/sort change.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearchTerm(searchTerm), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearchTerm, novelFilter, sortOption, saleMode, publication, pageSize, rangeFrom, rangeTo, urlSearch, splitOnly, contentState, recovery, dateFrom, dateTo, dateField]);

  const utils = trpc.useUtils();

  const queryInput = useMemo(
    () => ({
      page,
      pageSize,
      novelId: scopedNovelId ?? novelFilter,
      novelIds: linkedNovels.ids,
      episodeFrom: rangeValid && rangeFrom ? Number(rangeFrom) : undefined,
      episodeTo: rangeValid && rangeTo ? Number(rangeTo) : undefined,
      isPublished: recovery !== "all" ? false : publication === "all" ? undefined : publication === "published",
      splitOnly: splitOnly || undefined,
      sourcePackageId: fromPackage.id,
      contentState: contentState === "all" ? undefined : contentState,
      recovery: recovery === "all" ? undefined : recovery,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      dateField,
      includeSplitOrigin: true,
      saleMode: saleMode === "all" ? undefined : saleMode,
      search: debouncedSearchTerm.trim() || undefined,
      ...SORT_OPTION_MAP[sortOption],
    }),
    [page, pageSize, scopedNovelId, novelFilter, debouncedSearchTerm, publication, saleMode, sortOption, linkedNovels.ids, rangeValid, rangeFrom, rangeTo, splitOnly, fromPackage.id, contentState, recovery, dateFrom, dateTo, dateField]
  );

  // Lightweight, paginated, backend-filtered list - never ships full episode
  // content to the browser. See server/db.ts getAdminEpisodesList.
  const { data: listData, isLoading, isFetching, isError, refetch } = trpc.admin.episodes.list.useQuery(queryInput, { enabled: rangeValid && dateValid && !linkedNovels.invalid && !fromPackage.invalid });
  const episodesList = listData?.episodes ?? [];
  const [bulkKind, setBulkKind] = useState<"publish" | "draft" | "price">("publish");
  const [bulkPrice, setBulkPrice] = useState("");
  const priceValid = /^\d{1,8}(\.\d{1,2})?$/.test(bulkPrice.trim()) && Number(bulkPrice) > 0;
  const actionLabel = { publish: "เผยแพร่", draft: "เปลี่ยนเป็น Draft", price: "ปรับราคา" };
  const publishPreview = trpc.admin.episodes.compactPublishPreview.useMutation();
  const publishApply = trpc.admin.episodes.compactPublishApply.useMutation();
  const reasonText: Record<string, string> = {
    missing: "ไม่พบตอน", already_published: "เผยแพร่แล้ว",
    package: "แพ็กต้องจัดการในหน้า Package Split", no_content: "ไม่มีเนื้อหาพร้อมเผยแพร่",
    already_draft: "เป็น Draft อยู่แล้ว", paid_chapter: "ไม่ซ่อนตอนเสียเงินแบบกลุ่ม",
    protected_access: "มีสิทธิ์ซื้อ ของขวัญ หรือลิงก์แพ็ก",
    published_price: "ปรับราคาแบบกลุ่มได้เฉพาะ Draft", free_price: "ไม่เปลี่ยนตอนฟรีเป็นตอนเสียเงินแบบกลุ่ม",
    same_price: "ราคาเท่าเดิม",
  };
  const selectFiltered = async () => {
    const scope = selectionScope;
    setSelectingFiltered(true);
    try {
      const result = await utils.admin.episodes.list.fetch({ ...queryInput, page: 1, pageSize: 100 });
      if (latestScope.current !== scope) return;
      if (result.total > 100) {
        toast.error("เลือกทั้งหมดได้สูงสุด 100 ตอน กรุณากรองให้แคบลง");
        return;
      }
      if (result.episodes.length !== result.total) {
        toast.error("รายการเปลี่ยนระหว่างโหลด กรุณาเลือกใหม่");
        return;
      }
      selection.clear();
      selection.update(result.episodes.map((row: { id: number }) => row.id), true);
    } catch {
      toast.error("เลือกตอนตามตัวกรองไม่สำเร็จ");
    } finally {
      setSelectingFiltered(false);
    }
  };
  const [exporting, setExporting] = useState(false);
  const exportSelection = async () => {
    const ids = Array.from(selection.selected);
    const scope = selectionScope;
    setExporting(true);
    try {
      const result = await utils.admin.episodes.list.fetch({ ...queryInput, page: 1, pageSize: 100, episodeIds: ids });
      if (latestScope.current !== scope) return;
      if (result.episodes.length !== ids.length || result.total !== ids.length) {
        toast.error("บางตอนเปลี่ยนสถานะหรือไม่ตรงตัวกรอง กรุณาเลือกใหม่");
        return;
      }
      const header = ["ID", "เลขตอน", "ชื่อตอน", "นิยาย", "สถานะ", "ประเภท", "ราคา"];
      const rows = result.episodes.map((row: any) => [
        row.id, row.episodeNumber, row.title, row.novelTitle,
        row.isPublished ? "เผยแพร่แล้ว" : "Draft", row.saleMode === "package" ? "แพ็ก" : "รายบท", row.price,
      ]);
      const csv = [header, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n");
      const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "ipenovel-selected-episodes.csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      toast.error("ส่งออกตอนที่เลือกไม่สำเร็จ");
    } finally {
      setExporting(false);
    }
  };
  const previewPublish = async () => {
    const scope = selectionScope;
    const ids = Array.from(selection.selected);
    try {
      const action = bulkKind === "price" ? { kind: "price" as const, price: bulkPrice.trim() } : { kind: bulkKind };
      const plan = await publishPreview.mutateAsync({ episodeIds: ids, action });
      if (latestScope.current === scope) setPublishPlan({ ...plan, ids, scope });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "สร้างตัวอย่างไม่สำเร็จ");
    }
  };
  const applyPublish = async () => {
    if (!publishPlan || publishPlan.scope !== selectionScope) return;
    try {
      const result = await publishApply.mutateAsync({ episodeIds: publishPlan.ids, planHash: publishPlan.planHash, action: publishPlan.action });
      toast.success(`${actionLabel[publishPlan.action.kind]}สำเร็จ ${result.published} ตอน · ข้าม ${result.items.length - result.published} ตอน`);
      setPublishPlan(null);
      selection.clear();
      await utils.admin.episodes.list.invalidate();
      await utils.admin.novels.managementPage.invalidate();
    } catch (error) {
      setPublishPlan(null);
      toast.error(error instanceof Error ? error.message : "เผยแพร่ไม่สำเร็จ");
    }
  };
  const visibleIds: number[] = episodesList.map((episode: { id: number }) => episode.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every(id => selection.selected.has(id));
  const anyVisibleSelected = visibleIds.some(id => selection.selected.has(id));
  const rowPadding = density === "compact" ? "py-1.5" : "py-3";
  const total = listData?.total ?? 0;
  const totalPages = Math.max(1, listData?.totalPages ?? 1);
  useEffect(() => {
    if (listData && page > totalPages) setPage(totalPages);
  }, [listData, page, totalPages]);

  // Novel picker - capped list from the admin-scoped, paginated novel search
  // (never the full unlimited table) for both the filter dropdown and the
  // create/edit dialog's novel select.
  const { data: novelOptions } = trpc.admin.novels.list.useQuery({ limit: 50 });

  // Full episode row (content/fileUrl) is only fetched once an admin opens
  // the Edit dialog for a specific episode - not part of the list payload.
  const { data: episodeDetail, isLoading: detailLoading } = trpc.admin.episodes.detail.useQuery(
    { episodeId: editingEpisodeId! },
    { enabled: !!editingEpisodeId }
  );

  useEffect(() => {
    if (!episodeDetail) return;
    setEditingEpisode(episodeDetail);
    setFormData({
      novelId: episodeDetail.novelId,
      episodeNumber: String(episodeDetail.episodeNumber) || "",
      title: episodeDetail.title || "",
      description: episodeDetail.description || "",
      price: episodeDetail.price || "0",
      isFree: episodeDetail.isFree || false,
      fileUrl: episodeDetail.fileUrl || "",
      content: episodeDetail.content || "",
      contentFormat: (episodeDetail.contentFormat as "plain_text" | "markdown" | "html") || "plain_text",
      saleMode: episodeDetail.saleMode === "package" ? "package" : "chapter",
      isPublished: episodeDetail.isPublished !== false,
      // Omit an absent legacy value on update instead of inventing a publish date.
      publishedAt: episodeDetail.publishedAt ? new Date(episodeDetail.publishedAt) : undefined,
      sortOrder: episodeDetail.sortOrder || 0,
    });
  }, [episodeDetail]);

  const createMutation = trpc.admin.episodes.create.useMutation({
    onSuccess: () => {
      toast.success("Episode created successfully!");
      setOpenDialog(false);
      resetForm();
      utils.admin.episodes.list.invalidate();
    },
    onError: (error) => {
      toast.error(error.message || "Failed to create episode");
    },
  });

  const updateMutation = trpc.admin.episodes.update.useMutation({
    onSuccess: () => {
      toast.success("Episode updated successfully!");
      setOpenDialog(false);
      setEditingEpisode(null);
      setEditingEpisodeId(null);
      utils.admin.episodes.list.invalidate();
    },
    onError: (error) => {
      toast.error(error.message || "Failed to update episode");
    },
  });

  const deleteMutation = trpc.admin.episodes.delete.useMutation({
    onSuccess: () => {
      toast.success("Episode deleted successfully!");
      utils.admin.episodes.list.invalidate();
    },
    onError: (error) => {
      toast.error(error.message || "Failed to delete episode");
    },
  });

  const resetForm = () => {
    setFormData({
      novelId: scopedNovelId || 0,
      episodeNumber: "",
      title: "",
      description: "",
      price: "0",
      isFree: false,
      fileUrl: "",
      content: "",
      contentFormat: "plain_text",
      saleMode: "chapter",
      isPublished: true,
      publishedAt: new Date(),
      sortOrder: 0,
    });
  };

  const handleSubmit = () => {
    if (!formData.title || !formData.novelId) {
      toast.error("Title and novel are required");
      return;
    }

    if (!formData.isFree && (!formData.price || parseFloat(formData.price) <= 0)) {
      toast.error("Paid episodes must have a price greater than 0");
      return;
    }

    if (editingEpisode) {
      updateMutation.mutate({
        episodeId: editingEpisode.id,
        episodeNumber: formData.episodeNumber || undefined,
        title: formData.title || undefined,
        description: formData.description || undefined,
        price: formData.price || undefined,
        isFree: formData.isFree,
        fileUrl: formData.fileUrl || undefined,
        content: formData.content || undefined,
        contentFormat: formData.contentFormat || undefined,
        saleMode: formData.saleMode,
        isPublished: formData.isPublished,
        publishedAt: formData.publishedAt || undefined,
        sortOrder: formData.sortOrder || undefined,
      });
    } else {
      createMutation.mutate(formData as any);
    }
  };

  const handleEdit = (episode: any) => {
    setEditingEpisode(null);
    setEditingEpisodeId(episode.id);
    setOpenDialog(true);
  };

  const handleCloseDialog = () => {
    setOpenDialog(false);
    setEditingEpisode(null);
    setEditingEpisodeId(null);
    resetForm();
  };

  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const rangeEnd = Math.min(page * pageSize, total);

  return (
    <AdminLayout compactTheme>
      <div className="space-y-6">
        {/* Header with Back Button if Scoped */}
        <div className="flex items-center justify-between">
          <div className="flex min-w-0 items-center gap-2 sm:gap-4">
            {isScoped && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => navigate(`/admin/novels/${scopedNovelId}`)}
                className="gap-2"
              >
                <ArrowLeft className="w-4 h-4" />
                Back
              </Button>
            )}
            <h1 className="truncate text-2xl font-bold text-foreground sm:text-3xl">
              {isScoped ? "ตอนในเรื่อง" : "จัดการตอน"}
            </h1>
          </div>
        </div>

        {/* Filters and Create Button */}
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            {!isScoped && (
              <select
                value={novelFilter || ""}
                onChange={(e) => setNovelFilter(e.target.value ? parseInt(e.target.value) : undefined)}
                className="min-h-10 min-w-0 max-w-full flex-1 rounded-md border bg-background px-3 sm:flex-none"
              >
                <option value="">นิยายทุกเรื่อง</option>
                {novelOptions?.map((novel: any) => (
                  <option key={novel.id} value={novel.id}>
                    {novel.title}
                  </option>
                ))}
              </select>
            )}
            <Dialog open={openDialog} onOpenChange={(open) => (open ? setOpenDialog(true) : handleCloseDialog())}>
              <DialogTrigger asChild>
                <Button
                  onClick={() => {
                    setEditingEpisode(null);
                    setEditingEpisodeId(null);
                    resetForm();
                  }}
                >
                  <Plus className="w-4 h-4 mr-2" />
                  สร้างตอน
                </Button>
              </DialogTrigger>
              <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>{editingEpisodeId ? "Edit Episode" : "Create New Episode"}</DialogTitle>
                </DialogHeader>
                {editingEpisodeId && detailLoading ? (
                  <div className="flex items-center justify-center py-16">
                    <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
                  </div>
                ) : (
                <div className="space-y-6 py-4">
                  {/* Basic Info Section */}
                  <div>
                    <h3 className="font-semibold text-sm mb-3">Basic Info</h3>
                    <div className="space-y-3">
                      {!isScoped && (
                        <div>
                          <Label>Novel</Label>
                          <select
                            value={formData.novelId}
                            onChange={(e) => setFormData({ ...formData, novelId: parseInt(e.target.value) })}
                            className="w-full px-3 py-2 border rounded-md"
                          >
                            <option value={0}>Select a novel</option>
                            {novelOptions?.map((novel: any) => (
                              <option key={novel.id} value={novel.id}>
                                {novel.title}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                      <div>
                        <Label>Episode Number</Label>
                        <Input
                          type="text"
                          value={formData.episodeNumber}
                          onChange={(e) => setFormData({ ...formData, episodeNumber: e.target.value })}
                          placeholder="e.g., 001 - 030 or 1"
                        />
                      </div>
                      <div>
                        <Label>Title</Label>
                        <Input
                          value={formData.title}
                          onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                          placeholder="Episode title"
                        />
                      </div>
                      <div>
                        <Label>Description</Label>
                        <Input
                          value={formData.description}
                          onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                          placeholder="Brief episode description"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Pricing & Access Section */}
                  <div>
                    <h3 className="font-semibold text-sm mb-3">Pricing & Access</h3>
                    <div className="space-y-3">
                      <div>
                        <Label>ประเภทการขาย (Sale Mode)</Label>
                        <select
                          value={formData.saleMode}
                          onChange={(e) => setFormData({ ...formData, saleMode: e.target.value as "chapter" | "package" })}
                          className="w-full px-3 py-2 border rounded-md"
                        >
                          <option value="chapter">รายบท (single chapter - direct wallet purchase)</option>
                          <option value="package">แพ็กอ่านบนเว็บ (multi-chapter package - cart/checkout, web-read only)</option>
                        </select>
                        <p className="text-xs text-muted-foreground mt-1">
                          {formData.saleMode === "package"
                            ? "ใช้ content เป็นเนื้อหาหลายบทรวมกัน ขายผ่านตะกร้า ไม่มีดาวน์โหลด"
                            : "ใช้ content เป็นเนื้อหาตอนเดียว ขายผ่านปุ่มซื้อทันที"}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={formData.isFree}
                          onChange={(e) => setFormData({ ...formData, isFree: e.target.checked })}
                          id="isFree"
                        />
                        <Label htmlFor="isFree" className="cursor-pointer">Free Episode</Label>
                      </div>
                      {!formData.isFree && (
                        <div>
                          <Label>Price (฿)</Label>
                          <Input
                            type="number"
                            step="0.01"
                            value={formData.price}
                            onChange={(e) => setFormData({ ...formData, price: e.target.value })}
                            placeholder="0.00"
                          />
                        </div>
                      )}
                      {formData.saleMode === "package" && (
                        <div>
                          <Label>File URL (Legacy, optional - not used by the web reader)</Label>
                          <Input
                            value={formData.fileUrl}
                            onChange={(e) => setFormData({ ...formData, fileUrl: e.target.value })}
                            placeholder="https://... (leave empty for new packages)"
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Content Section */}
                  <div>
                    <h3 className="font-semibold text-sm mb-3">Web Reader Content</h3>
                    <div className="space-y-3">
                      <div>
                        <Label>Content Format</Label>
                        <select
                          value={formData.contentFormat}
                          onChange={(e) => setFormData({ ...formData, contentFormat: e.target.value as any })}
                          className="w-full px-3 py-2 border rounded-md"
                        >
                          <option value="plain_text">Plain Text</option>
                          <option value="markdown">Markdown (future)</option>
                          <option value="html">HTML (future)</option>
                        </select>
                      </div>
                      <div>
                        <Label>Episode Content</Label>
                        <textarea
                          value={formData.content}
                          onChange={(e) => setFormData({ ...formData, content: e.target.value })}
                          placeholder="Enter episode content here..."
                          rows={6}
                          className="w-full px-3 py-2 border rounded-md font-mono text-sm"
                        />
                        {formData.content && (
                          <p className="text-xs text-muted-foreground mt-1">
                            ~{Math.round(formData.content.split(/\s+/).length)} words
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={formData.isPublished}
                          onChange={(e) => setFormData({ ...formData, isPublished: e.target.checked })}
                          id="isPublished"
                        />
                        <Label htmlFor="isPublished" className="cursor-pointer">Published</Label>
                      </div>
                      <div>
                        <Label>Sort Order</Label>
                        <Input
                          type="number"
                          value={formData.sortOrder}
                          onChange={(e) => setFormData({ ...formData, sortOrder: parseInt(e.target.value) || 0 })}
                          placeholder="0"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Save Button */}
                  <Button
                    onClick={handleSubmit}
                    disabled={createMutation.isPending || updateMutation.isPending}
                    className="w-full"
                  >
                    {createMutation.isPending || updateMutation.isPending ? (
                      <>
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                        Saving...
                      </>
                    ) : (
                      "Save"
                    )}
                  </Button>
                </div>
                )}
              </DialogContent>
            </Dialog>
          </div>

          {/* Search and Sort Controls */}
          <div className="flex gap-4 items-end flex-wrap">
            <div className="min-w-0 basis-full sm:min-w-64 sm:flex-1">
              <Label htmlFor="search" className="text-sm mb-2 block">
                ค้นหาตอน
              </Label>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  id="search"
                  type="text"
                  placeholder="ค้นจากชื่อหรือเลขตอน"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="pl-10"
                />
              </div>
            </div>
            <div className="min-w-36 flex-1 sm:flex-none">
              <Label htmlFor="sort" className="text-sm mb-2 block">
                เรียงตาม
              </Label>
              <select
                id="sort"
                value={sortOption}
                onChange={(e) => setSortOption(e.target.value as SortOption)}
                className="min-h-11 w-full rounded-md border px-3 py-2 sm:w-auto"
              >
                <option value="number">เลขตอน (น้อยไปมาก)</option>
                <option value="newest">สร้างล่าสุด</option>
                <option value="oldest">สร้างเก่าสุด</option>
                <option value="title_asc">Title A-Z</option>
                <option value="title_desc">Title Z-A</option>
              </select>
            </div>
            <label className="grid gap-2 text-sm">สถานะ
              <select aria-label="สถานะ" className="rounded-md border bg-background p-2" value={publication} onChange={e => { setPublication(e.target.value as PublishFilter); if (e.target.value === "published") setRecovery("all"); }}>
                <option value="all">ทุกสถานะ</option><option value="draft">ฉบับร่าง (Draft)</option><option value="published">เผยแพร่แล้ว</option>
              </select>
            </label>
            <details className="w-full rounded-md border px-3 py-2">
              <summary className="cursor-pointer text-sm font-medium">ตัวกรองเพิ่มเติมและรูปแบบตาราง</summary>
              <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="grid gap-2 text-sm">ประเภท
              <select className="rounded-md border bg-background p-2" value={saleMode} onChange={e => setSaleMode(e.target.value as typeof saleMode)}>
                <option value="all">ทุกประเภท</option><option value="chapter">รายบท</option><option value="package">แพ็ก</option>
              </select>
            </label>
            <label className="grid gap-2 text-sm">เนื้อหา
              <select className="rounded-md border bg-background p-2" value={contentState} onChange={e => setContentState(e.target.value as typeof contentState)}>
                <option value="all">ทั้งหมด</option><option value="with">มีเนื้อหา</option><option value="without">ไม่มีเนื้อหา</option>
              </select>
            </label>
            <label className="grid gap-2 text-sm">ค้น Draft ตกค้าง
              <select className="rounded-md border bg-background p-2" value={recovery} onChange={e => {
                const value = e.target.value as typeof recovery;
                setRecovery(value);
                if (value !== "all") { setPublication("draft"); setSaleMode("chapter"); }
              }}>
                <option value="all">ไม่จำกัด</option><option value="before_latest">ก่อนตอนล่าสุดที่เผยแพร่</option><option value="between">มีตอนเผยแพร่ประกบทั้งสองด้าน</option>
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={splitOnly || Boolean(fromPackage.id)} disabled={Boolean(fromPackage.id)} onChange={e => setSplitOnly(e.target.checked)} />
              จาก Package Split{fromPackage.id ? ` #${fromPackage.id}` : ""}
            </label>
            <label className="grid gap-2 text-sm">กรองตามวันที่
              <select className="rounded-md border bg-background p-2" value={dateField} onChange={e => setDateField(e.target.value as typeof dateField)}>
                <option value="created">สร้าง</option><option value="updated">อัปเดต</option><option value="published">เผยแพร่</option>
              </select>
            </label>
            <label className="grid gap-2 text-sm">วันที่เริ่ม (ไทย)<Input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /></label>
            <label className="grid gap-2 text-sm">วันที่สิ้นสุด (ไทย)<Input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} /></label>
            <label className="grid gap-2 text-sm">รายการต่อหน้า
              <select className="rounded-md border bg-background p-2" value={pageSize} onChange={e => setPageSize(Number(e.target.value))}>
                {[25, 50, 100].map(size => <option key={size} value={size}>{size}</option>)}
              </select>
            </label>
            <label className="grid gap-2 text-sm">เลขตอนเริ่ม
              <Input className="w-24" inputMode="decimal" value={rangeFrom} onChange={e => setRangeFrom(e.target.value)} />
            </label>
            <label className="grid gap-2 text-sm">เลขตอนสิ้นสุด
              <Input className="w-24" inputMode="decimal" value={rangeTo} onChange={e => setRangeTo(e.target.value)} />
            </label>
            <label className="grid gap-2 text-sm">ความหนาแน่น
              <select className="rounded-md border bg-background p-2" value={density} onChange={e => setDensity(e.target.value as typeof density)}>
                <option value="compact">กะทัดรัด</option><option value="comfortable">สบายตา</option>
              </select>
            </label>
              </div>
            </details>
          </div>
        </div>

        {/* Episodes List */}
        {linkedNovels.invalid || fromPackage.invalid || !rangeValid || !dateValid ? (
          <p role="alert" className="text-destructive">ตัวกรองไม่ถูกต้อง กรุณาตรวจช่วงเลขตอนและรายการนิยาย</p>
        ) : isLoading ? (
          <div className="flex items-center justify-center h-64">
            <Loader2 className="w-8 h-8 animate-spin text-blue-600" />
          </div>
        ) : isError ? (
          <div role="alert" className="flex items-center gap-3">โหลดรายการไม่สำเร็จ <Button onClick={() => void refetch()}>ลองใหม่</Button></div>
        ) : episodesList.length === 0 ? (
          <Card className="p-8 text-center">
            <p className="text-muted-foreground">
              ไม่พบตอนที่ตรงกับตัวกรอง
            </p>
          </Card>
        ) : (
          <div className="space-y-3">
            {linkedNovels.ids && (
              <div className="flex items-center gap-2 text-sm">กรองเฉพาะ {linkedNovels.ids.length} เรื่อง
                <Button size="sm" variant="ghost" onClick={() => navigate(`/admin/episodes?status=${publication}`)}>ล้างตัวกรองนิยายที่เลือก</Button>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
              <span>{rangeStart}–{rangeEnd} จาก {total.toLocaleString("th-TH")} ตอน</span>
              <span role="status">เลือก {selection.selected.size} ตอน</span>
              <Button size="sm" variant="outline" disabled={isFetching || selectingFiltered || searchTerm !== debouncedSearchTerm || total > 100} onClick={() => void selectFiltered()}>เลือกทั้งหมดตามตัวกรอง (สูงสุด 100)</Button>
              <Button size="sm" variant="outline" disabled={selection.selected.size < 1 || selection.selected.size > 100 || exporting || selectingFiltered || isFetching}
                onClick={() => void exportSelection()}>ส่งออก CSV</Button>
              {user?.role === "admin" && selection.selected.size > 0 && <>
                <select className="h-8 rounded-md border bg-background px-2" aria-label="การจัดการตอนที่เลือก" value={bulkKind} onChange={e => setBulkKind(e.target.value as typeof bulkKind)}>
                  <option value="publish">เผยแพร่</option><option value="draft">เปลี่ยนเป็น Draft</option><option value="price">ปรับราคา Draft</option>
                </select>
                {bulkKind === "price" && <Input className="h-8 w-28" aria-label="ราคาใหม่" placeholder="ราคา (฿)" inputMode="decimal" value={bulkPrice} onChange={e => setBulkPrice(e.target.value)} />}
                <Button size="sm" disabled={selection.selected.size > 100 || publishPreview.isPending || selectingFiltered || isFetching || (bulkKind === "price" && !priceValid)} onClick={() => void previewPublish()}>ตรวจตัวอย่าง</Button>
              </>}
              {selection.selected.size > 0 && <Button size="sm" variant="ghost" onClick={selection.clear}>ล้างที่เลือก</Button>}
            </div>
            <div className="max-h-[68vh] overflow-auto rounded-md border" role="region" aria-label="ตารางตอน" tabIndex={0}>
              <table className="w-full min-w-[56rem] text-left text-sm">
                <thead className="sticky top-0 z-10 bg-muted">
                  <tr>
                    <th scope="col" className="px-2 py-2"><input type="checkbox" aria-label="เลือกตอนทั้งหมดในหน้านี้" checked={allVisibleSelected} disabled={isFetching || searchTerm !== debouncedSearchTerm} ref={node => { if (node) node.indeterminate = anyVisibleSelected && !allVisibleSelected; }} onChange={e => selection.update(visibleIds, e.target.checked)} /></th>
                    {["เลขตอน", "ชื่อตอน / นิยาย", "สถานะ", "ราคา", "ประเภท", "เนื้อหา", "แพ็กต้นทาง", "สร้าง / อัปเดต / เผยแพร่", "จัดการ"].map(label => (
                      <th key={label} scope="col" className="px-2 py-2 font-semibold">{label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {episodesList.map((episode: any) => (
                    <tr key={episode.id} className="border-t hover:bg-muted/50">
                      <td className={`px-2 ${rowPadding}`}><input type="checkbox" aria-label={`เลือกตอน ${episode.episodeNumber} ${episode.title}`} disabled={isFetching || searchTerm !== debouncedSearchTerm} checked={selection.selected.has(episode.id)} onChange={e => selection.update([episode.id], e.target.checked)} /></td>
                      <td className="whitespace-nowrap px-2 tabular-nums">{episode.episodeNumber}</td>
                      <td className="max-w-64 px-2">
                        <div className="truncate font-medium" title={episode.title}>{episode.title}</div>
                        {!isScoped && <div className="truncate text-xs text-muted-foreground">{episode.novelTitle}</div>}
                      </td>
                      <td className="px-2"><Badge variant={episode.isPublished ? "secondary" : "outline"}>{episode.isPublished ? "เผยแพร่แล้ว" : "Draft"}</Badge></td>
                      <td className="whitespace-nowrap px-2 tabular-nums">{episode.isFree ? "ฟรี" : `฿${episode.price}`}</td>
                      <td className="px-2">{episode.saleMode === "package" ? "แพ็ก" : "รายบท"}</td>
                      <td className="px-2">{episode.hasContent ? "มีเนื้อหา" : episode.hasLegacyFile ? "มีไฟล์" : "ไม่มี"}</td>
                      <td className="px-2 text-xs">{episode.splitOriginRanges?.join(", ") || "—"}</td>
                      <td className="px-2 text-xs text-muted-foreground">
                        <div>{formatContentTimestamp(episode.createdAt) ?? "—"}</div>
                        <div>{formatContentTimestamp(episode.updatedAt) ?? "—"} / {formatContentTimestamp(episode.publishedAt) ?? "—"}</div>
                      </td>
                      <td className="px-2">
                        <div className="flex">
                          <Button size="sm" variant="ghost" aria-label={`แก้ไข ${episode.title}`} onClick={() => handleEdit(episode)}><Edit2 className="h-4 w-4" /></Button>
                          <Button size="sm" variant="ghost" aria-label={`ลบ ${episode.title}`} onClick={() => {
                            if (confirm("ต้องการลบตอนนี้หรือไม่?")) {
                              selection.update([episode.id], false);
                              deleteMutation.mutate({ episodeId: episode.id });
                            }
                          }}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            <div className="mt-2 flex flex-wrap items-center justify-center gap-2 sm:gap-4">
              <Button
                variant="outline"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                ก่อนหน้า
              </Button>
              <span className="text-sm text-muted-foreground">
                หน้า {page} / {totalPages}
              </span>
              <Button
                variant="outline"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                ถัดไป
              </Button>
            </div>
          </div>
        )}
        <Dialog open={Boolean(publishPlan && publishPlan.scope === selectionScope)} onOpenChange={open => { if (!open && !publishApply.isPending) setPublishPlan(null); }}>
          <DialogContent aria-describedby="compact-publish-description" className="max-w-xl">
            <DialogHeader><DialogTitle>ตรวจตัวอย่าง: {publishPlan && actionLabel[publishPlan.action.kind]}</DialogTitle></DialogHeader>
            <p id="compact-publish-description">ทำได้ {publishPlan?.publishableCount ?? 0} ตอน รายการที่ไม่ผ่านเงื่อนไขจะไม่ถูกเปลี่ยน</p>
            <ul className="max-h-64 overflow-auto divide-y text-sm">
              {publishPlan?.items.map(item => <li key={item.id} className="py-1">{item.number} {item.title || `#${item.id}`} · {item.reason ? (reasonText[item.reason] ?? item.reason) : publishPlan.action.kind === "price" ? `฿${item.currentPrice} → ฿${publishPlan.action.price}` : "พร้อมดำเนินการ"}</li>)}
            </ul>
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={publishApply.isPending} onClick={() => setPublishPlan(null)}>ยกเลิก</Button>
              <Button disabled={!publishPlan?.publishableCount || publishApply.isPending} onClick={() => void applyPublish()}>ยืนยัน {publishPlan?.publishableCount ?? 0} ตอน</Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </AdminLayout>
  );
}
