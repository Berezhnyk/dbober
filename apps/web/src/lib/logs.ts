import type { App } from "vue";
import { api, ApiError, type LogKind } from "./api.ts";
import { errorText, saveFile, state, toast } from "./state.ts";

export const LOG_KINDS: Record<LogKind, string> = {
  slow: "Slow",
  failed: "Failed",
  stopped: "Stopped",
  exception: "Exception",
  silent: "Handled",
  ui: "Page error",
  server: "Server",
};

/** A page that keeps failing sends its first errors, not all of them. */
const MAX_REPORTS = 50;
const REPEAT_MS = 10_000;
let reports = 0;
const last = new Map<string, number>();

/** Sends an error in the page to DBober's log. Failed requests are left out: the server logs those itself. */
export function reportError(error: unknown, where: string) {
  if (error instanceof ApiError || (error as { name?: string } | null)?.name === "AbortError") return;
  const message = errorText(error);
  // Browsers report this one for layouts that settle a frame later; it means nothing.
  if (!message || message.startsWith("ResizeObserver loop")) return;
  const now = Date.now();
  if (reports >= MAX_REPORTS || now - (last.get(message) ?? -REPEAT_MS) < REPEAT_MS) return;
  last.set(message, now);
  reports++;
  const e = error instanceof Error ? error : undefined;
  api.reportUiError({ message, name: e?.name, stack: e?.stack, where }).catch(() => {
    // The server is not answering, and there is nowhere else to write.
  });
}

/** Catches what nothing else in the page did. */
export function captureUiErrors(app: App) {
  app.config.errorHandler = (error, _instance, info) => {
    console.error(error);
    reportError(error, info);
  };
  window.addEventListener("error", (event) => reportError(event.error ?? event.message, "window"));
  window.addEventListener("unhandledrejection", (event) => reportError(event.reason, "unhandled rejection"));
}

/** Saves the whole log as a text file. */
export async function exportLogs() {
  const { name, content } = await api.exportLogs();
  await saveFile(name, content, "text/plain");
  if (!state.info?.desktop) toast("Logs downloaded.", "success");
}
