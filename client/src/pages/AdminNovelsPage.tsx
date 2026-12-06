import AdminLayout from "@/components/AdminLayout";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { trpc } from "@/lib/trpc";
import { Edit2, Plus, Trash2, BookOpen, ChevronRight, Upload, X } from "lucide-react";
import { useState, useRef, useEffect } from "react";
import { useScopedPageSelection } from "@/lib/useScopedPageSelection";
import { toast } from "sonner";
import { SectionHeader, StatusBadge, EmptyState, FormSection } from "@/components/AdminComponents";
import { useAuth } from "@/_core/hooks/useAuth";
import { isCatalogOperatorRole } from "@/_core/hooks/catalogAccess";
import { useLocation } from "wouter";
import SafeImage from "@/components/SafeImage";
import { formatContentTimestamp } from "@/lib/formatContentTimestamp";

export default function AdminNovelsPage() {
  const { user, isAuthenticated } = useAuth();
  const [, navigate] = useLocation();
  const [isCreating, setIsCreating] = useState(false);
  const [editingNovelId, setEditingNovelId] = useState<number | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [publicationFilter, setPublicationFilter] = useState<"all" | "published" | "archived">("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [draftFilter, setDraftFilter] = useState<"all" | "with" | "without">("all");
  const [storyFilter, setStoryFilter] = useState<"all" | "finished" | "ongoing">("all");
  const [order, setOrder] = useState<"recent" | "draft" | "created_asc" | "created_desc">("recent");
  const [unmappedPackages, setUnmappedPackages] = useState(false);
  const selection = useScopedPageSelection(JSON.stringify([searchTerm, publicationFilter, draftFilter, storyFilter, order, unmappedPackages]));
  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchTerm.trim()), 350);
    return () => clearTimeout(timer);
  }, [searchTerm]);
  useEffect(() => setPage(1), [search, publicationFilter, draftFilter, storyFilter, order, unmappedPackages]);
  // IPE-063R4 (P2-B): the create-form Author preview must show the
  // authoritative DB-effective pen name (admin.authorProfile.get), not the
  // session account name — the server stores the effective name on create.
  const authorProfileQuery = trpc.admin.authorProfile.get.useQuery(undefined, {
    enabled: isCatalogOperatorRole(user?.role),
    retry: 1,
  });
  const authorProfileReady = authorProfileQuery.isSuccess;
  const createAuthorPreview = authorProfileQuery.isError
    ? "Unable to load Author profile"
    : authorProfileQuery.isLoading
      ? "Loading Author profile…"
      : (authorProfileQuery.data?.effectiveAuthorName ?? "Unable to load Author profile");
  const [formData, setFormData] = useState({
    title: "",
    description: "",
    coverImageUrl: "",
    publicationStatus: "published" as "published" | "archived",
    storyStatus: "ongoing" as "ongoing" | "finished",
  });
  const [selectedCoverFile, setSelectedCoverFile] = useState<File | null>(null);
  const [coverPreview, setCoverPreview] = useState<string | null>(null);
  const [isUploadingCover, setIsUploadingCover] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { data: list, isLoading, isFetching, isError, refetch } = trpc.admin.novels.managementPage.useQuery({
    page, pageSize: 50, search: search || undefined,
    publication: publicationFilter === "all" ? undefined : publicationFilter,
    draft: draftFilter === "all" ? undefined : draftFilter,
    story: storyFilter === "all" ? undefined : storyFilter,
    order, unmappedPackages: unmappedPackages || undefined,
  }, { enabled: isCatalogOperatorRole(user?.role) });
  const novels = list?.novels ?? [];
  const totalPages = Math.max(1, list?.totalPages ?? 1);
  useEffect(() => { if (list && page > totalPages) setPage(totalPages); }, [list, page, totalPages]);
  const currentPageIds = novels.map(novel => novel.id);
  const allChecked = currentPageIds.length > 0 && currentPageIds.every(id => selection.selected.has(id));
  const someChecked = currentPageIds.some(id => selection.selected.has(id));

  const createMutation = trpc.admin.novels.create.useMutation({
    onSuccess: () => {
      toast.success("Novel created!");
      setFormData({ title: "", description: "", coverImageUrl: "", publicationStatus: "published", storyStatus: "ongoing" });
      setIsCreating(false);
      refetch();
    },
    onError: () => {
      toast.error("Failed to create novel");
    },
  });

  const updateMutation = trpc.admin.novels.update.useMutation({
    onSuccess: () => {
      toast.success("Novel updated!");
      setFormData({ title: "", description: "", coverImageUrl: "", publicationStatus: "published", storyStatus: "ongoing" });
      setEditingNovelId(null);
      refetch();
    },
    onError: () => {
      toast.error("Failed to update novel");
    },
  });

  const deleteMutation = trpc.admin.novels.delete.useMutation({
    onSuccess: () => {
      toast.success("Novel deleted");
      refetch();
    },
    onError: () => {
      toast.error("Failed to delete novel");
    },
  });

  const uploadCoverMutation = trpc.admin.novels.uploadCover.useMutation({
    onSuccess: (data) => {
      setFormData({ ...formData, coverImageUrl: data.url });
      setSelectedCoverFile(null);
      setCoverPreview(null);
      setIsUploadingCover(false);
      toast.success("Cover image uploaded!");
    },
    onError: (error) => {
      setIsUploadingCover(false);
      toast.error(error.message || "Failed to upload cover image");
    },
  });

  const handleCoverFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Validate file type
    const validTypes = ["image/jpeg", "image/png", "image/webp"];
    if (!validTypes.includes(file.type)) {
      toast.error("Please select a JPG, PNG, or WebP image");
      return;
    }

    // Validate file size (5MB)
    if (file.size > 5 * 1024 * 1024) {
      toast.error("Image must be 5MB or smaller");
      return;
    }

    setSelectedCoverFile(file);

    // Create preview
    const reader = new FileReader();
    reader.onload = (event) => {
      setCoverPreview(event.target?.result as string);
    };
    reader.readAsDataURL(file);
  };

  const handleUploadCover = async () => {
    if (!selectedCoverFile) return;

    setIsUploadingCover(true);

    const reader = new FileReader();
    reader.onload = (event) => {
      const base64 = event.target?.result as string;
      uploadCoverMutation.mutate({
        fileName: selectedCoverFile.name,
        mimeType: selectedCoverFile.type as "image/jpeg" | "image/png" | "image/webp",
        fileBase64: base64,
      });
    };
    reader.readAsDataURL(selectedCoverFile);
  };

  const handleRemoveCover = () => {
    setFormData({ ...formData, coverImageUrl: "" });
    setSelectedCoverFile(null);
    setCoverPreview(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  if (!isAuthenticated || !isCatalogOperatorRole(user?.role)) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Card className="w-full max-w-md">
          <CardContent className="pt-6 text-center">
            <p className="text-slate-600 mb-4">Admin access required</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  const handleCreate = () => {
    if (!formData.title) {
      toast.error("Title is required");
      return;
    }
    createMutation.mutate(formData);
  };

  const handleEdit = (novel: any) => {
    setEditingNovelId(novel.id);
    setFormData({
      title: novel.title,
      description: novel.description || "",
      coverImageUrl: novel.coverImageUrl || "",
      publicationStatus: novel.publicationStatus || "published",
      storyStatus: novel.storyStatus || "ongoing",
    });
    setSelectedCoverFile(null);
    setCoverPreview(null);
  };

  const handleSaveEdit = () => {
    if (!formData.title) {
      toast.error("Title is required");
      return;
    }
    if (editingNovelId) {
      updateMutation.mutate({
        novelId: editingNovelId,
        ...formData,
      });
    }
  };

  const handleCancel = () => {
    setIsCreating(false);
    setEditingNovelId(null);
    setFormData({ title: "", description: "", coverImageUrl: "", publicationStatus: "published", storyStatus: "ongoing" });
    setSelectedCoverFile(null);
    setCoverPreview(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  return (
    <AdminLayout compactTheme>
      <div className="space-y-8">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-3xl font-bold text-foreground">จัดการนิยาย</h1>
            <p className="text-slate-600 mt-1">จัดการรายการนิยายและติดตามฉบับร่าง</p>
          </div>
          <Button onClick={() => setIsCreating(!isCreating)} size="lg">
            <Plus className="w-5 h-5 mr-2" />
            New Novel
          </Button>
        </div>

        {/* Create/Edit Form */}
        {(isCreating || editingNovelId) && (
          <Card className="border-blue-200 bg-blue-50">
            <CardHeader>
              <CardTitle>{editingNovelId ? "Edit Novel" : "Create New Novel"}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <FormSection title="Basic Information">
                <div className="grid md:grid-cols-2 gap-4">
                  <div>
                    <label className="text-sm font-semibold text-slate-700 block mb-2">Title *</label>
                    <Input
                      value={formData.title}
                      onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                      placeholder="Enter novel title"
                    />
                  </div>
                  <div>
                    <label className="text-sm font-semibold text-slate-700 block mb-2">Author</label>
                    <Input
                      value={
                        editingNovelId
                          ? (novels?.find((novel: any) => novel.id === editingNovelId)?.author || "Unassigned")
                          : createAuthorPreview
                      }
                      readOnly
                      disabled
                      data-testid="novel-author-preview"
                      aria-invalid={editingNovelId ? false : authorProfileQuery.isError}
                    />
                    <p className="mt-1 text-xs text-slate-500">
                      {editingNovelId
                        ? "Author ownership stays with the admin who created this novel."
                        : authorProfileQuery.isError
                          ? "Unable to load Author profile — novel creation is disabled until it loads."
                          : "Assigned automatically from the effective Author name of the admin account that creates this novel."}
                    </p>
                  </div>
                  <div>
                    <label className="text-sm font-semibold text-slate-700 block mb-2">Publication Status</label>
                    <select
                      value={formData.publicationStatus}
                      onChange={(e) => setFormData({ ...formData, publicationStatus: e.target.value as any })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      <option value="published">Published (Visible)</option>
                      <option value="archived">Archived (Hidden)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-sm font-semibold text-slate-700 block mb-2">Story Status</label>
                    <select
                      value={formData.storyStatus}
                      onChange={(e) => setFormData({ ...formData, storyStatus: e.target.value as any })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      <option value="ongoing">Ongoing</option>
                      <option value="finished">Finished</option>
                    </select>
                  </div>
                </div>

                <div>
                  <label className="text-sm font-semibold text-slate-700 block mb-2">Description</label>
                  <textarea
                    value={formData.description}
                    onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                    placeholder="Enter novel description"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                    rows={4}
                  />
                </div>

                <div>
                  <label className="text-sm font-semibold text-slate-700 block mb-2">Cover Image</label>
                  <div className="space-y-3">
                    {/* File Input */}
                    <div className="flex items-center gap-2">
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/jpeg,image/png,image/webp"
                        onChange={handleCoverFileSelect}
                        className="hidden"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => fileInputRef.current?.click()}
                        className="flex-1"
                      >
                        <Upload className="w-4 h-4 mr-2" />
                        Choose Image
                      </Button>
                      {selectedCoverFile && (
                        <Button
                          type="button"
                          variant="outline"
                          onClick={handleUploadCover}
                          disabled={isUploadingCover}
                          className="flex-1"
                        >
                          {isUploadingCover ? "Uploading..." : "Upload"}
                        </Button>
                      )}
                    </div>

                    {/* Selected File Info */}
                    {selectedCoverFile && (
                      <div className="text-sm text-slate-600">
                        Selected: {selectedCoverFile.name} ({(selectedCoverFile.size / 1024).toFixed(1)} KB)
                      </div>
                    )}

                    {/* Preview */}
                    {(coverPreview || formData.coverImageUrl) && (
                      <div className="space-y-2">
                        <p className="text-xs text-slate-600">Preview:</p>
                        <div className="flex items-end gap-3">
                          <SafeImage
                            src={coverPreview || formData.coverImageUrl}
                            alt="Cover preview"
                            className="w-20 h-28 object-cover rounded border border-slate-300"
                          />
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={handleRemoveCover}
                            className="text-red-600 hover:text-red-700"
                          >
                            <X className="w-4 h-4 mr-1" />
                            Remove
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </FormSection>

              <div className="flex gap-2 pt-4 border-t">
                <Button
                  onClick={editingNovelId ? handleSaveEdit : handleCreate}
                  disabled={
                    createMutation.isPending ||
                    updateMutation.isPending ||
                    // IPE-063R4 (P2-B): creation writes the authoritative
                    // effective Author name — block submission while the
                    // profile is unavailable so the byline is never a guess.
                    (!editingNovelId && !authorProfileReady)
                  }
                  className="flex-1"
                >
                  {editingNovelId ? "Save Changes" : "Create Novel"}
                </Button>
                <Button variant="outline" onClick={handleCancel} className="flex-1">
                  Cancel
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {/* Publication Status Filter */}
        <div className="flex gap-2 border-b border-slate-200">
          <button
            onClick={() => setPublicationFilter("all")}
            className={`px-4 py-2 font-medium text-sm border-b-2 transition-colors ${
              publicationFilter === "all"
                ? "border-blue-500 text-blue-600"
                : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            นิยายทั้งหมด
          </button>
          <button
            onClick={() => setPublicationFilter("published")}
            className={`px-4 py-2 font-medium text-sm border-b-2 transition-colors ${
              publicationFilter === "published"
                ? "border-blue-500 text-blue-600"
                : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            เผยแพร่แล้ว
          </button>
          <button
            onClick={() => setPublicationFilter("archived")}
            className={`px-4 py-2 font-medium text-sm border-b-2 transition-colors ${
              publicationFilter === "archived"
                ? "border-blue-500 text-blue-600"
                : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            เก็บถาวร
          </button>
        </div>

        {/* Search Bar */}
        <div className="flex flex-wrap items-end gap-3">
          <Input
            aria-label="ค้นนิยาย"
            placeholder="ค้นจากชื่อเรื่องหรือผู้แต่ง"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="max-w-md"
          />
          <label className="grid gap-1 text-sm">ฉบับร่าง
            <select className="rounded-md border bg-background p-2" value={draftFilter} onChange={e => setDraftFilter(e.target.value as typeof draftFilter)}>
              <option value="all">ทั้งหมด</option><option value="with">มี Draft</option><option value="without">ไม่มี Draft</option>
            </select>
          </label>
          <label className="grid gap-1 text-sm">สถานะเรื่อง
            <select className="rounded-md border bg-background p-2" value={storyFilter} onChange={e => setStoryFilter(e.target.value as typeof storyFilter)}>
              <option value="all">ทั้งหมด</option><option value="ongoing">ยังไม่จบ</option><option value="finished">จบแล้ว</option>
            </select>
          </label>
          <label className="grid gap-1 text-sm">เรียงตาม
            <select className="rounded-md border bg-background p-2" value={order} onChange={e => setOrder(e.target.value as typeof order)}>
              <option value="recent">อัปเดตล่าสุด</option>
              <option value="created_asc">วันที่ลงเรื่อง: เก่าไปใหม่</option>
              <option value="created_desc">วันที่ลงเรื่อง: ใหม่ไปเก่า</option>
              <option value="draft">Draft มากไปน้อย</option>
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={unmappedPackages} onChange={e => setUnmappedPackages(e.target.checked)} /> มีแพ็กที่ยังไม่มีรายการแยก
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <span>{(list?.total ?? 0).toLocaleString("th-TH")} เรื่อง</span>
          <span role="status">เลือก {selection.selected.size} เรื่อง</span>
          <Button size="sm" variant="outline" disabled={!selection.selected.size || selection.selected.size > 100 || isFetching || searchTerm.trim() !== search}
            onClick={() => navigate(`/admin/episodes?status=draft&novels=${Array.from(selection.selected).join(",")}`)}>
            เปิด Draft ของเรื่องที่เลือก (สูงสุด 100 เรื่อง)
          </Button>
          {selection.selected.size > 0 && <Button size="sm" variant="ghost" onClick={selection.clear}>ล้างที่เลือก</Button>}
        </div>

        {isLoading ? (
          <div className="space-y-2">{[1,2,3,4,5].map(i => <Skeleton key={i} className="h-10" />)}</div>
        ) : isError ? (
          <div role="alert" className="flex items-center gap-3">โหลดนิยายไม่สำเร็จ <Button onClick={() => void refetch()}>ลองใหม่</Button></div>
        ) : novels.length === 0 ? (
          <EmptyState icon={BookOpen} title="ไม่พบนิยาย" description="ไม่มีนิยายที่ตรงกับตัวกรอง" />
        ) : (
          <>
            <div className="max-h-[68vh] overflow-auto rounded-lg border" role="region" aria-label="ตารางนิยาย" tabIndex={0}>
              <table className="w-full min-w-[51rem] text-left text-sm">
                <thead className="sticky top-0 z-10 bg-muted">
                  <tr>
                    <th scope="col" className="px-2 py-2"><input type="checkbox" aria-label="เลือกนิยายทั้งหมดในหน้านี้" checked={allChecked} disabled={isFetching || searchTerm.trim() !== search} ref={node => { if (node) node.indeterminate = someChecked && !allChecked; }} onChange={e => selection.update(currentPageIds, e.target.checked)} /></th>
                    {["นิยาย", "สถานะ", "ตอนทั้งหมด", "เผยแพร่", "Draft", "แพ็ก", "สร้าง / อัปเดต", "จัดการ"].map(label => <th scope="col" className="whitespace-nowrap px-2 py-2" key={label}>{label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {novels.map(novel => (
                    <tr key={novel.id} className="border-t hover:bg-muted/50">
                      <td className="px-2 py-1"><input type="checkbox" aria-label={`เลือก ${novel.title}`} checked={selection.selected.has(novel.id)} disabled={isFetching || searchTerm.trim() !== search} onChange={e => selection.update([novel.id], e.target.checked)} /></td>
                      <td className="px-2 py-1">
                        <div className="flex items-center gap-2">
                          {novel.coverImageUrl && <SafeImage src={novel.coverImageUrl} alt="" className="h-9 w-7 shrink-0 rounded object-cover" />}
                          <div className="min-w-0 max-w-60">
                            <div className="truncate font-medium" title={novel.title}>{novel.title}</div>
                            <div className="truncate text-xs text-muted-foreground">{novel.author || "ไม่ระบุผู้แต่ง"}</div>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-2 text-xs">{novel.publicationStatus === "published" ? "เผยแพร่" : "เก็บถาวร"} · {novel.storyStatus === "finished" ? "จบแล้ว" : "ยังไม่จบ"}</td>
                      <td className="px-2 tabular-nums">{novel.episodeCount}</td>
                      <td className="px-2 tabular-nums">{novel.publishedCount}</td>
                      <td className="px-2 tabular-nums">{novel.draftCount > 0
                        ? <Button size="sm" variant="link" aria-label={`ดู Draft ${novel.title}`} onClick={() => navigate(`/admin/episodes/${novel.id}?status=draft`)}>{novel.draftCount}</Button>
                        : 0}</td>
                      <td className="px-2 tabular-nums">{novel.packageCount}</td>
                      <td className="whitespace-nowrap px-2 text-xs text-muted-foreground"><div>{formatContentTimestamp(novel.createdAt) ?? "—"}</div><div>{formatContentTimestamp(novel.displayUpdatedAt) ?? "—"}</div></td>
                      <td className="px-2">
                        <div className="flex">
                          <Button variant="ghost" size="sm" aria-label={`แก้ไข ${novel.title}`} onClick={() => handleEdit(novel)}><Edit2 className="w-4 h-4" /></Button>
                          <Button variant="ghost" size="sm" aria-label={`จัดการ ${novel.title}`} onClick={() => navigate(`/admin/novels/${novel.id}`)}><ChevronRight className="w-4 h-4" /></Button>
                          <Button variant="ghost" size="sm" aria-label={`ลบ ${novel.title}`} onClick={() => {
                            if (confirm("ต้องการลบนิยายเรื่องนี้หรือไม่?")) {
                              selection.update([novel.id], false);
                              deleteMutation.mutate({ novelId: novel.id });
                            }
                          }}><Trash2 className="w-4 h-4 text-destructive" /></Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-center gap-3">
              <Button variant="outline" disabled={page <= 1 || isFetching} onClick={() => setPage(p => p - 1)}>ก่อนหน้า</Button>
              <span className="text-sm text-muted-foreground">หน้า {page} / {totalPages}</span>
              <Button variant="outline" disabled={page >= totalPages || isFetching} onClick={() => setPage(p => p + 1)}>ถัดไป</Button>
            </div>
          </>
        )}
      </div>
    </AdminLayout>
  );
}
