import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, Eye, Maximize2, Minimize2, Redo2, Undo2, Search, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { episodeTextStats, type EpisodeForm } from "./episodeEditorModel";
import type { EpisodeEditorController } from "./useEpisodeEditor";
import readerStyles from "./ReaderPage.module.css";

type Props = { editor: EpisodeEditorController; novels: Array<{ id: number; title: string }> };
export function EpisodeEditorForm({ editor: e, novels }: Props) {
  const id = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [find, setFind] = useState("");
  const [replace, setReplace] = useState("");
  const [fontSize, setFontSize] = useState(18);
  const [lineHeight, setLineHeight] = useState(1.85);
  const [stats, setStats] = useState({ words: 0, chars: 0 });
  const studio = e.mode === "studio";
  const f = e.form;
  const blocked = e.busy || !!e.recovery;
  const selectedNovel = novels.find(n => n.id === f.novelId);
  const set = <K extends keyof EpisodeForm>(key: K, value: EpisodeForm[K]) =>
    e.setForm(form => ({ ...form, [key]: value }));
  useEffect(() => {
    const timer = setTimeout(() => setStats(episodeTextStats(f.content)), 280);
    return () => clearTimeout(timer);
  }, [f.content]);

  function findNext() {
    if (!find || !textarea.current) return;
    const input = textarea.current;
    let offset = f.content.indexOf(find, input.selectionEnd);
    if (offset < 0) offset = f.content.indexOf(find);
    if (offset >= 0) {
      input.focus();
      input.setSelectionRange(offset, offset + find.length);
    } else input.focus();
  }
  let matches = 0;
  if (findOpen && find) {
    for (let at = f.content.indexOf(find); at >= 0; at = f.content.indexOf(find, at + find.length)) matches++;
  }
  function replaceAll() {
    if (find && matches && window.confirm("แทนที่ข้อความทั้งหมด " + matches + " จุดหรือไม่?")) {
      e.changeContent(f.content.split(find).join(replace), true);
    }
  }

  return (
    <section aria-label={studio ? "Writer Studio" : "Quick Add"} className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {studio && <Button type="button" variant="ghost" onClick={e.close} disabled={e.busy || e.autoSaving}><ArrowLeft className="mr-1 h-4 w-4"/>กลับรายการตอน</Button>}
        <div className="order-first min-w-0 basis-full sm:order-none sm:basis-auto sm:flex-1">
          <h2 className="text-lg font-semibold">{e.session?.episodeId ? "แก้ไขตอน" : "สร้างตอนใหม่"}</h2>
          {selectedNovel && <p className="truncate text-sm text-muted-foreground">{selectedNovel.title}</p>}
        </div>
        <Button type="button" variant="outline" size="sm" disabled={e.busy || e.autoSaving} onClick={() => e.switchMode(studio ? "quick" : "studio")}>
          {studio ? "สลับเป็นเพิ่มตอนด่วน" : "เปิดหน้าเขียนเต็มจอ"}
        </Button>
        {studio && e.focusMode && e.ready && <Button type="button" size="sm" disabled={blocked || e.autoSaving} onClick={() => void e.save("save")}>
          {f.isPublished ? "บันทึกการแก้ไข" : "บันทึกแบบร่าง"}
        </Button>}
        {studio && <Button type="button" variant="outline" size="sm" disabled={e.busy || e.autoSaving} onClick={() => e.setFocusMode(!e.focusMode)} aria-pressed={e.focusMode}>
          {e.focusMode ? <Minimize2 className="mr-1 h-4 w-4"/> : <Maximize2 className="mr-1 h-4 w-4"/>}
          {e.focusMode ? "ออกจากโหมดจดจ่อ" : "โหมดจดจ่อ"}
        </Button>}
      </div>
      {!e.ready ? <div className="flex flex-col items-center gap-3 py-20">
        {e.detailError ? <><p role="alert">ไม่สามารถโหลดตอนนี้ได้</p><Button variant="outline" onClick={e.retryDetail}>ลองใหม่</Button></> : <Loader2 aria-label="กำลังโหลดตอน" className="animate-spin"/>}
      </div> : <>
        {e.recovery && <div role="alert" className="space-y-2 rounded-lg border border-amber-500 bg-background p-3 text-sm">
          <p>{e.recoveryMatches ? "พบสำเนาที่ยังไม่ได้บันทึกในแท็บนี้" : "ต้นฉบับเปลี่ยนจากสำเนาที่เคยบันทึกไว้ เพื่อป้องกันการเขียนทับจะไม่กู้คืนอัตโนมัติ"}</p>
          <div className="flex flex-wrap gap-2">
            {e.recoveryMatches && <Button size="sm" onClick={e.restore}>กู้คืนสำเนา</Button>}
            {!e.recoveryMatches && <Button size="sm" variant="outline" onClick={() => {
              const blob = new Blob([e.recovery!.form.content], { type: "text/plain;charset=utf-8" });
              const url = URL.createObjectURL(blob); const link = document.createElement("a");
              link.href = url; link.download = "episode-recovery.txt"; link.click(); URL.revokeObjectURL(url);
            }}>เก็บสำเนาเป็นไฟล์ข้อความ</Button>}
            <Button size="sm" variant="outline" onClick={e.discardRecovery}>ไม่ใช้สำเนานี้</Button>
          </div>
        </div>}
        <fieldset disabled={blocked} className={studio && !e.focusMode ? "grid min-w-0 gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(250px,1fr)]" : "grid min-w-0 gap-4"}>
          <div className="min-w-0 space-y-3">
            <div>
              <Label htmlFor={id + "-title"}>ชื่อตอน</Label>
              <Input id={id + "-title"} value={f.title} maxLength={500} placeholder="ระบุชื่อตอน"
                onChange={event => set("title", event.target.value)}
                className={studio ? "mt-1 h-14 text-xl font-semibold" : "mt-1"}/>
              <p className="mt-1 text-right text-xs text-muted-foreground">{f.title.length}/500</p>
            </div>
            <div className="min-w-0 overflow-hidden rounded-lg border bg-card">
              <div className="flex flex-wrap items-center gap-1 border-b bg-muted/40 p-2">
                <Button type="button" variant="ghost" size="sm" aria-label="Undo" onClick={e.undo} disabled={!e.canUndo || preview}><Undo2 className="h-4 w-4"/></Button>
                <Button type="button" variant="ghost" size="sm" aria-label="Redo" onClick={e.redo} disabled={!e.canRedo || preview}><Redo2 className="h-4 w-4"/></Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => { setFindOpen(!findOpen); setPreview(false); }} aria-pressed={findOpen}><Search className="mr-1 h-4 w-4"/>ค้นหา/แทนที่</Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setPreview(!preview)} aria-pressed={preview}><Eye className="mr-1 h-4 w-4"/>{preview ? "กลับไปเขียน" : "ตัวอย่างหน้าอ่าน"}</Button>
                <label className="flex items-center gap-1 text-xs text-muted-foreground">ขนาด
                  <select aria-label="ขนาดตัวอักษร" className="rounded border bg-background p-1 text-foreground" value={fontSize} onChange={event => setFontSize(Number(event.target.value))}>
                    {[14,16,18,20,22,24].map(v => <option key={v} value={v}>{v}</option>)}
                  </select>
                </label>
                <label className="flex items-center gap-1 text-xs text-muted-foreground">ระยะบรรทัด
                  <select aria-label="ระยะห่างบรรทัด" className="rounded border bg-background p-1 text-foreground" value={lineHeight} onChange={event => setLineHeight(Number(event.target.value))}>
                    {[1.5,1.85,2,2.3].map(v => <option key={v} value={v}>{v}</option>)}
                  </select>
                </label>
              </div>
              {findOpen && !preview && <div className="grid gap-2 border-b p-2 sm:grid-cols-2">
                <Input aria-label="ข้อความที่ค้นหา" placeholder="ค้นหา" value={find} onChange={event => setFind(event.target.value)}/>
                <Input aria-label="ข้อความแทนที่" placeholder="แทนที่ด้วย" value={replace} onChange={event => setReplace(event.target.value)}/>
                <Button size="sm" type="button" variant="outline" onClick={findNext} disabled={!matches}>ค้นหาถัดไป ({matches})</Button>
                <Button size="sm" type="button" variant="outline" onClick={replaceAll} disabled={!matches}>แทนที่ทั้งหมด</Button>
              </div>}
              {preview ? <article aria-label="ตัวอย่างหน้าอ่าน" className={"min-h-[45vh] break-words p-4 sm:p-8"}
                style={{ fontSize, lineHeight, overflowWrap: "anywhere" }}>
                <h3 className="mb-4 text-xl font-semibold">{f.title}</h3>
                <div className={readerStyles.episodeContent}>{f.content.split("\n").map((line, i) => <p key={i} className="min-h-[1em] whitespace-pre-wrap">{line}</p>)}</div>
              </article> : <textarea ref={textarea} aria-label="เนื้อหาตอน" value={f.content}
                onChange={event => e.changeContent(event.target.value)}
                onPaste={event => {
                  const pasted = event.clipboardData.getData("text/plain");
                  if (pasted.length < 20000) return;
                  // Chrome's native insertText path can be extremely slow for
                  // long Thai passages. Apply one bounded plain-text update.
                  event.preventDefault();
                  const input = event.currentTarget, start = input.selectionStart, end = input.selectionEnd;
                  const normalized = pasted.replace(/\r\n?/g, "\n");
                  e.changeContent(f.content.slice(0, start) + normalized + f.content.slice(end), true);
                  requestAnimationFrame(() => {
                    if (textarea.current === input) input.setSelectionRange(start + normalized.length, start + normalized.length);
                  });
                }}
                onKeyDown={event => {
                  if ((event.ctrlKey || event.metaKey) && !event.altKey && ["z", "y"].includes(event.key.toLowerCase())) {
                    event.preventDefault(); event.key.toLowerCase() === "y" || event.shiftKey ? e.redo() : e.undo();
                  }
                }}
                placeholder="เริ่มเขียนหรือวางเนื้อหานิยายที่นี่..."
                className={"block w-full min-w-0 resize-y bg-card p-4 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:p-6 " + (studio ? "min-h-[60vh]" : "min-h-48")}
                style={{ fontSize, lineHeight, overflowWrap: "anywhere" }} />}
              <div className="flex flex-wrap justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
                <span>{stats.words.toLocaleString("th-TH")} คำ (โดยประมาณ) · {stats.chars.toLocaleString("th-TH")} ตัวอักษร</span>
                <span>{f.contentFormat === "plain_text" ? "ข้อความธรรมดา" : "รูปแบบเดิม: " + f.contentFormat}</span>
              </div>
            </div>
          </div>
          {(!studio || !e.focusMode) && <aside className={"min-w-0 space-y-3 " + (studio ? "xl:sticky xl:top-24 xl:self-start" : "")}>
            <div className="space-y-2 rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <h3 className="font-semibold">การเผยแพร่</h3>
                <span className="rounded bg-muted px-2 py-1 text-xs">{f.isPublished ? "เผยแพร่แล้ว" : "แบบร่าง"}</span>
              </div>
              <Button type="button" variant="outline" className="w-full" disabled={e.autoSaving} onClick={() => void e.save("save")}>
                {f.isPublished ? "บันทึกการแก้ไข" : "บันทึกแบบร่าง"}
              </Button>
              {!f.isPublished && <Button type="button" className="w-full" disabled={e.autoSaving} onClick={() => void e.save("publish")}>เผยแพร่ทันที</Button>}
              <Button type="button" variant="outline" className="w-full whitespace-normal" disabled={e.autoSaving} onClick={() => void e.save("next")}>บันทึกและสร้างตอนถัดไป</Button>
              <p role="status" className="break-words text-xs text-muted-foreground">{e.status || (e.dirty ? "ยังไม่ได้บันทึก" : "ยังไม่มีการเปลี่ยนแปลง")}</p>
            </div>
            <div className="space-y-3 rounded-lg border bg-card p-3">
              <h3 className="font-semibold">ข้อมูลตอน</h3>
              {!e.session?.novelId && !e.session?.episodeId && <div>
                <Label htmlFor={id + "-novel"}>นิยาย</Label>
                <select id={id + "-novel"} value={f.novelId} onChange={event => set("novelId", Number(event.target.value))} className="mt-1 w-full rounded-md border bg-background p-2">
                  <option value={0}>เลือกนิยาย</option>
                  {novels.map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
                </select>
              </div>}
              <div>
                <Label htmlFor={id + "-number"}>หมายเลขตอน</Label>
                <Input id={id + "-number"} className="mt-1" value={f.episodeNumber} maxLength={100} placeholder="เช่น 351 หรือ 351 - 400" onChange={event => set("episodeNumber", event.target.value)}/>
                {!e.session?.episodeId && e.suggestion && <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => set("episodeNumber", e.suggestion!)}>ใช้เลขตอนถัดไป: {e.suggestion}</Button>}
              </div>
              <div>
                <Label htmlFor={id + "-mode"}>ประเภทการขาย</Label>
                <select id={id + "-mode"} value={f.saleMode} onChange={event => set("saleMode", event.target.value as EpisodeForm["saleMode"])} className="mt-1 w-full rounded-md border bg-background p-2">
                  <option value="chapter">รายบท</option><option value="package">แพ็กอ่านบนเว็บ</option>
                </select>
                <p className="mt-1 text-xs text-muted-foreground">{f.saleMode === "chapter" ? "ซื้อรายบทผ่านกระเป๋าเงิน" : "ซื้อแพ็กผ่านตะกร้า"}</p>
              </div>
              <div className="space-y-1">
                <Label>ราคา</Label>
                <div className="grid grid-cols-2 gap-2">
                  <Button type="button" variant={f.isFree ? "default" : "outline"} aria-pressed={f.isFree} onClick={() => e.setForm(current => ({ ...current, isFree: true, price: "0" }))}>ฟรี</Button>
                  <Button type="button" variant={!f.isFree ? "default" : "outline"} aria-pressed={!f.isFree} onClick={() => set("isFree", false)}>ขาย</Button>
                </div>
                {!f.isFree && <Input aria-label="ราคา (บาท)" type="text" inputMode="decimal" value={f.price} placeholder="ราคา (บาท)" onChange={event => set("price", event.target.value)}/>}
              </div>
              <details className="space-y-2 border-t pt-2">
                <summary className="cursor-pointer text-sm font-medium">ตั้งค่าเพิ่มเติม</summary>
                <Label htmlFor={id + "-desc"}>คำอธิบาย</Label>
                <Input id={id + "-desc"} value={f.description} onChange={event => set("description", event.target.value)}/>
                <Label htmlFor={id + "-sort"}>ลำดับการแสดงผล</Label>
                <Input id={id + "-sort"} type="number" step="1" value={f.sortOrder} onChange={event => set("sortOrder", Number(event.target.value))}/>
                {f.saleMode === "package" && <>
                  <Label htmlFor={id + "-file"}>URL ไฟล์เดิม (ถ้ามี)</Label>
                  <Input id={id + "-file"} value={f.fileUrl} onChange={event => set("fileUrl", event.target.value)}/>
                </>}
                {f.contentFormat !== "plain_text" && <p className="text-xs text-muted-foreground">คงรูปแบบข้อมูลเดิม ไม่แปลงเป็น HTML อัตโนมัติ</p>}
              </details>
            </div>
          </aside>}
        </fieldset>
        {studio && e.focusMode && <p role="status" className="text-sm text-muted-foreground">{e.status}</p>}
        {e.busy && <p role="status" className="text-sm">กำลังบันทึก กรุณาอย่าปิดหน้า...</p>}
      </>}
    </section>
  );
}
