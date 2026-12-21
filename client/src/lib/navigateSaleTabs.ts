import type { KeyboardEvent } from "react";

/** Move focus and activate a visible sale tab, skipping unavailable modes. */
export function navigateSaleTabs(event: KeyboardEvent<HTMLDivElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const { key } = event;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]:enabled'));
  const index = tabs.findIndex(tab => tab === event.target);
  if (index < 0) return;
  event.preventDefault();
  const next = key === "Home" ? 0 : key === "End" ? tabs.length - 1
    : (index + (key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next].focus();
  if (next !== index) tabs[next].click();
}
