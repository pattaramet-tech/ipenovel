import { useState } from "react";

/** The team/competition name is always printed next to the decorative logo. */
export function SportsLogo({ src, label, code, className = "size-8" }: {
  src?: string | null; label: string; code?: string | null; className?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const letters = Array.from((code?.trim() || label.trim() || "?").replace(/\s+/g, "")).slice(0, 3).join("").toUpperCase();
  return (
    <span aria-hidden="true" className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-slate-100 ring-1 ring-slate-200 ${className}`}>
      {src && src !== failedSrc
        ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailedSrc(src)} className="size-full object-contain p-0.5" />
        : <span className="text-[10px] font-bold leading-none text-slate-700">{letters}</span>}
    </span>
  );
}
