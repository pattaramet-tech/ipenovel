import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { createAuthorNavigationGuard } from "./authorEditorGuards";
import {
  editorStorageKey, episodeEditorPatch, episodeFormChanged, newEpisodeForm,
  parseEditorRecovery, validateEpisodeForm,
  type EditorAction, type EditorRecovery, type EpisodeEditorMode, type EpisodeForm,
} from "./episodeEditorModel";

type Session = { userId: number; novelId: number; episodeId: number | null; openedAt: number };
const modeKey = (id: number) => "ipe:episode-editor-mode:v1:" + id;
function preferredMode(id: number): EpisodeEditorMode {
  try { return localStorage.getItem(modeKey(id)) === "quick" ? "quick" : "studio"; }
  catch { return "studio"; }
}
function loadRecovery(key: string) {
  try { return parseEditorRecovery(sessionStorage.getItem(key)); }
  catch { return null; }
}
function clearRecovery(key: string) {
  try { sessionStorage.removeItem(key); } catch {}
}

export function useEpisodeEditor(userId: number | undefined, scopedNovelId: number | undefined) {
  const [session, setSession] = useState<Session | null>(null);
  const [mode, setMode] = useState<EpisodeEditorMode>("studio");
  const [focusMode, setFocusMode] = useState(false);
  const [form, setForm] = useState<EpisodeForm>(newEpisodeForm);
  const [baseline, setBaseline] = useState<EpisodeForm | null>(null);
  const [revision, setRevision] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<EditorRecovery | null>(null);
  const [status, setStatus] = useState("");
  const [saveError, setSaveError] = useState("");
  const [busy, setBusy] = useState(false);
  const [autoSaving, setAutoSaving] = useState(false);
  const busyRef = useRef(false);
  const history = useRef<{ past: string[]; future: string[]; lastEdit: number }>({ past: [], future: [], lastEdit: 0 });
  const [historyTick, setHistoryTick] = useState(0);
  const resetHistory = () => { history.current = { past: [], future: [], lastEdit: 0 }; setHistoryTick(t => t + 1); };
  const active = !!session && session.userId === userId;
  const key = active && session ? editorStorageKey(session.userId, session.novelId, session.episodeId) : null;
  const utils = trpc.useUtils();
  const create = trpc.admin.episodes.create.useMutation();
  const update = trpc.admin.episodes.update.useMutation();
  const detail = trpc.admin.episodes.detail.useQuery(
    { episodeId: session?.episodeId ?? 0 },
    { enabled: active && !!session?.episodeId, refetchOnWindowFocus: false, refetchOnReconnect: false, staleTime: 0, refetchOnMount: "always" },
  );
  const latest = trpc.admin.episodes.nextNumber.useQuery(
    { novelId: form.novelId },
    { enabled: active && !session?.episodeId && form.novelId > 0 && form.saleMode === "chapter", refetchOnWindowFocus: false },
  );
  const suggestion = latest.isSuccess && !latest.isFetching && form.saleMode === "chapter"
    ? latest.data.number : null;
  const dirty = active && episodeFormChanged(form, baseline);
  const formRef = useRef(form);
  formRef.current = form;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const guardRef = useRef<ReturnType<typeof createAuthorNavigationGuard> | null>(null);
  const persistRef = useRef<() => void>(() => {});

  useEffect(() => {
    const guard = createAuthorNavigationGuard({
      isDirty: () => dirtyRef.current,
      confirmDiscard: () => {
        if (busyRef.current) return false;
        if (!window.confirm("ยังไม่ได้บันทึกตอนนี้ ต้องการออกจากหน้าเขียนหรือไม่?")) return false;
        persistRef.current(); return true;
      },
      windowTarget: window, documentTarget: document,
    });
    guardRef.current = guard;
    return () => { guard.release(); guardRef.current = null; };
  }, []);
  useEffect(() => { guardRef.current?.sync(dirty); }, [dirty]);

  // A detail response initializes exactly once per editor session; cache refetches
  // must not replace text the user is editing.
  useEffect(() => {
    if (!active || !session?.episodeId || baseline || detail.isFetching || detail.isError || !detail.data || detail.dataUpdatedAt < session.openedAt || detail.data.id !== session.episodeId) return;
    const row = detail.data;
    const initial: EpisodeForm = {
      novelId: row.novelId, episodeNumber: String(row.episodeNumber), title: row.title || "",
      description: row.description || "", price: row.price || "0", isFree: !!row.isFree,
      fileUrl: row.fileUrl || "", content: row.content || "",
      contentFormat: row.contentFormat === "html" || row.contentFormat === "markdown" ? row.contentFormat : "plain_text",
      saleMode: row.saleMode === "package" ? "package" : "chapter", isPublished: row.isPublished !== false,
      sortOrder: row.sortOrder ?? 0,
    };
    setForm(initial);
    setBaseline(initial);
    setRevision(row.editorRevision);
    setRecovery(key ? loadRecovery(key) : null);
  }, [active, session, baseline, detail.isFetching, detail.isError, detail.data, key]);
  useEffect(() => {
    if (session && !active) {
      setSession(null); setBaseline(null); setForm(newEpisodeForm()); setRecovery(null); setRevision(null);
      resetHistory();
    }
  }, [active, session]);

  // Local-only, per-account and per-tab recovery. No API writes occur while typing.
  function persist() {
    if (!key || !dirty || recovery) return;
    try {
      sessionStorage.setItem(key, JSON.stringify({ form, revision, savedAt: Date.now() }));
      setStatus("เก็บสำเนาในแท็บนี้แล้ว (ยังไม่บันทึกขึ้นเว็บ)");
    } catch {
      setStatus("เก็บสำเนาในเบราว์เซอร์ไม่ได้ กรุณาบันทึกด้วยตนเอง");
    }
  }
  persistRef.current = persist;
  useEffect(() => {
    if (!dirty || recovery || busy || !key) return;
    setStatus("ยังไม่ได้บันทึก (กำลังเก็บสำเนา)");
    const timer = window.setTimeout(persist, 650);
    window.addEventListener("beforeunload", persist);
    return () => { clearTimeout(timer); window.removeEventListener("beforeunload", persist); };
  }, [dirty, form, key, revision, recovery, busy]);

  function startNew(novelId = scopedNovelId ?? 0) {
    if (!userId) return;
    const initial = newEpisodeForm(novelId);
    setMode(preferredMode(userId)); setFocusMode(false);
    setForm(initial); setBaseline(initial); setRevision(null); setStatus(""); resetHistory();
    setSession({ userId, novelId, episodeId: null, openedAt: Date.now() });
    setSaveError("");
    setRecovery(loadRecovery(editorStorageKey(userId, novelId, null)));
  }
  function startEdit(episodeId: number, novelId: number) {
    if (!userId) return;
    setMode(preferredMode(userId)); setFocusMode(false);
    setForm(newEpisodeForm(novelId)); setBaseline(null); setRevision(null);
    setRecovery(null); setStatus(""); resetHistory();
    setSession({ userId, novelId, episodeId, openedAt: Date.now() });
    setSaveError("");
  }
  function switchMode(next: EpisodeEditorMode) {
    if (busyRef.current || !userId) return;
    setMode(next);
    if (next === "quick") setFocusMode(false);
    try { localStorage.setItem(modeKey(userId), next); } catch {}
  }
  function close() {
    if (busyRef.current) return;
    if (dirty && !window.confirm("ยังไม่ได้บันทึก ต้องการออกจากหน้าเขียนและเก็บสำเนาไว้ในแท็บนี้หรือไม่?")) return;
    persist(); setSession(null); setBaseline(null); setForm(newEpisodeForm()); setRecovery(null); setRevision(null); resetHistory();
  }
  const recoveryMatches = !!recovery && recovery.revision === revision &&
    (session?.episodeId ? recovery.form.novelId === form.novelId : !session?.novelId || recovery.form.novelId === session.novelId);
  function restore() {
    if (!recovery || !recoveryMatches) return;
    // Never restore a local publication intent; the loaded server status is authoritative.
    setForm({ ...recovery.form, isPublished: baseline?.isPublished ?? false });
    setRecovery(null); setStatus("กู้คืนสำเนาแล้ว กรุณาตรวจสอบก่อนบันทึก"); resetHistory();
  }
  function discardRecovery() {
    if (!window.confirm("ลบเฉพาะสำเนางานที่เก็บในเบราว์เซอร์นี้หรือไม่?")) return;
    if (key) clearRecovery(key); setRecovery(null);
  }
  function changeContent(value: string, separate = false) {
    if (value === form.content || busy) return;
    const h = history.current;
    const now = Date.now();
    if (!h.past.length || separate || now - h.lastEdit > 800) h.past.push(form.content);
    while (h.past.length > 20 || (h.past.length > 1 && h.past.reduce((n, s) => n + s.length, 0) > 2000000)) h.past.shift();
    h.lastEdit = now; h.future = [];
    setForm(current => ({ ...current, content: value })); setHistoryTick(t => t + 1);
  }
  function undo() {
    const h = history.current;
    if (busy) return;
    const previous = h.past.pop(); if (previous === undefined) return;
    h.future.push(form.content); h.lastEdit = 0;
    setForm(current => ({ ...current, content: previous })); setHistoryTick(t => t + 1);
  }
  function redo() {
    const h = history.current;
    if (busy) return;
    const following = h.future.pop(); if (following === undefined) return;
    h.past.push(form.content); h.lastEdit = 0;
    setForm(current => ({ ...current, content: following })); setHistoryTick(t => t + 1);
  }
  // Existing, unpublished drafts autosave to the server after a quiet period.
  // New unsaved episodes and edits to published episodes remain local until
  // explicit Save. Never create or publish an episode in the background.
  useEffect(() => {
    if (!active || !session?.episodeId || !baseline || baseline.isPublished ||
        !revision || !dirty || recovery || busy || autoSaving || saveError ||
        validateEpisodeForm(form, false)) return;
    const timer = window.setTimeout(async () => {
      if (busyRef.current) return;
      const snapshot = form;
      const saved = { ...snapshot, episodeNumber: snapshot.episodeNumber.trim(),
        price: snapshot.price.trim(), isPublished: false };
      const patch = episodeEditorPatch(saved, baseline);
      if (!Object.keys(patch).length) return;
      busyRef.current = true; setAutoSaving(true);
      try {
        const result = await update.mutateAsync({ episodeId: session.episodeId!,
          expectedEditorRevision: revision, ...patch });
        if (!result || !("editorRevision" in result) || typeof result.editorRevision !== "string") throw Error("ไม่ได้รับข้อมูลรุ่นหลังบันทึก กรุณาเปิดตอนใหม่");
        const nextRevision = result.editorRevision;
        const current = formRef.current;
        const moreEdits = episodeFormChanged(current, snapshot);
        setBaseline(saved); setRevision(nextRevision);
        if (!moreEdits) setForm(saved);
        if (key) {
          if (!moreEdits) clearRecovery(key);
          else try { sessionStorage.setItem(key, JSON.stringify({ form: current, revision: nextRevision, savedAt: Date.now() })); } catch {}
        }
        setStatus("บันทึกแบบร่างอัตโนมัติแล้ว");
        void utils.admin.episodes.list.invalidate();
        void utils.admin.episodes.nextNumber.invalidate();
        void utils.admin.episodes.detail.invalidate({ episodeId: session.episodeId! });
      } catch (error) {
        setSaveError(error instanceof Error ? error.message : "บันทึกแบบร่างอัตโนมัติไม่สำเร็จ");
      } finally { busyRef.current = false; setAutoSaving(false); }
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [active, session, form, baseline, revision, dirty, recovery, busy, autoSaving, saveError, key]);

  async function save(action: EditorAction) {
    if (!active || !session || !baseline || recovery || busyRef.current) return;
    if (session.episodeId && !revision) return;
    const publishing = action === "publish" && !baseline.isPublished;
    const error = validateEpisodeForm(form, publishing);
    if (error) { setSaveError(error); toast.error(error); return; }
    if (publishing && !window.confirm("ยืนยันเผยแพร่ตอนนี้ให้ผู้อ่านเข้าถึงตามราคาและสิทธิ์ที่ตั้งไว้?")) return;
    const next = { ...form, episodeNumber: form.episodeNumber.trim(), price: form.price.trim(),
      isPublished: baseline.isPublished || publishing };
    busyRef.current = true; setBusy(true); setSaveError(""); setStatus("กำลังบันทึก...");
    try {
      let savedId = session.episodeId;
      let nextRevision = revision;
      if (session.episodeId) {
        const patch = episodeEditorPatch(next, baseline);
        if (Object.keys(patch).length) {
          const result = await update.mutateAsync({ episodeId: session.episodeId, expectedEditorRevision: revision!,
            ...patch, ...(publishing ? { publishedAt: new Date() } : {}) });
          if (!result || !("editorRevision" in result) || typeof result.editorRevision !== "string") throw Error("ไม่ได้รับข้อมูลรุ่นหลังบันทึก กรุณาเปิดตอนใหม่");
          nextRevision = result.editorRevision;
        }
        void utils.admin.episodes.detail.invalidate({ episodeId: session.episodeId });
      } else {
        const result = await create.mutateAsync({ ...next, writerEditor: true,
          fileUrl: next.fileUrl || undefined, ...(publishing ? { publishedAt: new Date() } : {}) });
        if (!result || typeof result.editorRevision !== "string" || !Number.isSafeInteger(result.id)) throw Error("ไม่ได้รับข้อมูลรุ่นหลังบันทึก กรุณาตรวจสอบรายการตอน");
        savedId = result.id; nextRevision = result.editorRevision;
      }
      if (key) clearRecovery(key);
      void utils.admin.episodes.list.invalidate();
        void utils.admin.episodes.nextNumber.invalidate();
      toast.success(publishing ? "เผยแพร่สำเร็จ" : "บันทึกสำเร็จ");
      if (action === "next") {
        const initial = newEpisodeForm(next.novelId);
        // Carry the intentionally selected pricing and sale type, not content,
        // title, publication state, or a guessed number that could collide.
        initial.isFree = next.isFree; initial.price = next.price; initial.saleMode = next.saleMode;
        setSession({ userId: session.userId, novelId: next.novelId, episodeId: null, openedAt: Date.now() });
        setForm(initial); setBaseline(initial); setRevision(null); resetHistory();
        setRecovery(loadRecovery(editorStorageKey(session.userId, next.novelId, null)));
        setStatus("บันทึกตอนก่อนหน้าสำเร็จ");
      } else if (mode === "studio") {
        if (!session.episodeId) setSession({ userId: session.userId, novelId: next.novelId, episodeId: savedId, openedAt: Date.now() });
        setForm(next); setBaseline(next); setRevision(nextRevision);
        setStatus(publishing ? "เผยแพร่สำเร็จ" : "บันทึกสำเร็จ");
      } else {
        setSession(null); setForm(newEpisodeForm()); setBaseline(null); setRevision(null); resetHistory();
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "บันทึกไม่สำเร็จ";
      setSaveError(message); toast.error(message);
      // Keep form + original revision on conflict. No force overwrite.
    } finally { busyRef.current = false; setBusy(false); }
  }
  return {
    active, session, mode, switchMode, focusMode, setFocusMode, form, setForm,
    ready: baseline !== null, detailError: detail.isError || detail.fetchStatus === "paused", retryDetail: () => detail.refetch(),
    dirty, busy, autoSaving, status: autoSaving ? "กำลังบันทึกแบบร่างอัตโนมัติ..." : saveError || status, recovery, recoveryMatches, restore, discardRecovery, suggestion,
    startNew, startEdit, close, save, changeContent, undo, redo,
    canUndo: historyTick >= 0 && history.current.past.length > 0,
    canRedo: historyTick >= 0 && history.current.future.length > 0,
  };
}
export type EpisodeEditorController = ReturnType<typeof useEpisodeEditor>;
