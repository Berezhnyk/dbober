/**
 * Exports a report as a PDF file: the page is drawn to an image (charts included) and laid out on
 * A4 pages, breaking between widget rows rather than through a widget. The libraries load only
 * when someone exports.
 */

/** Elements left out of the PDF: buttons, menus and anything marked no-print. */
const SKIP = ["report__actions", "widget__tools", "no-print", "add-widget"];

/** Waits until no widget is loading (spinners and skeletons gone), at most `timeoutMs`. */
async function settled(root: HTMLElement, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!root.querySelector(".widget .spinner, .widget__skeleton")) {
      // Let charts finish their entry animation.
      await new Promise((r) => setTimeout(r, 700));
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Y offsets (CSS px from the top of root) where a page may end without cutting a block in two. */
function breakPoints(root: HTMLElement): number[] {
  const top = root.getBoundingClientRect().top - root.scrollTop;
  const blocks = root.querySelectorAll<HTMLElement>(".report__head, .filters, .report__notice, .widget, .report__knowledge");
  const points = new Set<number>();
  for (const el of blocks) {
    const r = el.getBoundingClientRect();
    points.add(Math.floor(r.top - top) - 6);
    points.add(Math.ceil(r.bottom - top) + 6);
  }
  // Long lists may break between items, but never right after their heading.
  for (const el of root.querySelectorAll<HTMLElement>(".report__knowledge li")) points.add(Math.ceil(el.getBoundingClientRect().bottom - top) + 4);
  return [...points].filter((p) => p > 0).sort((a, b) => a - b);
}

export function pdfFileName(title: string) {
  const base = title.trim().replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").slice(0, 80) || "report";
  return `${base} ${new Date().toISOString().slice(0, 10)}.pdf`;
}

export async function exportReportPdf(root: HTMLElement, title: string, subtitle: string): Promise<void> {
  const [{ domToCanvas }, { jsPDF }] = await Promise.all([import("modern-screenshot"), import("jspdf")]);
  await settled(root);
  // Lay the report out at paper width (980px, see .report--pdf) for a moment, so text has the same
  // size on paper whatever the window; charts redraw to fit (they watch their size).
  // That relayout would show as the page jumping to another width, so a cover hides it meanwhile.
  // The cover sits outside the report, so it is not in the PDF.
  const cover = document.createElement("div");
  cover.className = "pdf-cover";
  cover.setAttribute("role", "status");
  cover.innerHTML = '<span class="spinner"></span><span>Preparing the PDF…</span>';
  document.body.append(cover);
  root.classList.add("report--pdf");
  try {
    await new Promise((r) => setTimeout(r, 900));
    await render(root, title, subtitle, domToCanvas, jsPDF);
  } finally {
    root.classList.remove("report--pdf");
    cover.remove();
  }
}

async function render(
  root: HTMLElement,
  title: string,
  subtitle: string,
  domToCanvas: typeof import("modern-screenshot").domToCanvas,
  jsPDF: typeof import("jspdf").jsPDF,
) {
  const scale = 2;
  const background = getComputedStyle(root).backgroundColor || "#ffffff";
  const cuts = breakPoints(root);
  const canvas = await domToCanvas(root, {
    scale,
    backgroundColor: background,
    filter: (node) => !(node instanceof HTMLElement && SKIP.some((c) => node.classList.contains(c))),
    // The report scrolls inside the app; draw all of it, not only what is on screen.
    height: root.scrollHeight,
    style: { height: `${root.scrollHeight}px`, overflow: "visible", maxHeight: "none" },
  });

  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
  pdf.setProperties({ title, subject: subtitle, creator: "DBober" });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const margin = 10;
  const footer = 8;
  const contentW = pageW - margin * 2;
  const contentH = pageH - margin * 2 - footer;
  const mmPerPx = contentW / (canvas.width / scale);
  const pagePx = Math.floor(contentH / mmPerPx); // in CSS px
  const totalPx = canvas.height / scale;

  // Slice the drawing into pages, ending each page at the last break point that fits.
  const slices: [number, number][] = [];
  let y = 0;
  while (y < totalPx - 1) {
    const limit = y + pagePx;
    const fit = cuts.filter((c) => c > y + pagePx * 0.3 && c <= limit);
    const end = limit >= totalPx ? totalPx : (fit.at(-1) ?? limit);
    slices.push([y, end]);
    y = end;
  }

  const page = document.createElement("canvas");
  const ctx = page.getContext("2d")!;
  const stamp = new Date().toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  slices.forEach(([from, to], i) => {
    if (i) pdf.addPage();
    const h = Math.round((to - from) * scale);
    page.width = canvas.width;
    page.height = h;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, page.width, page.height);
    ctx.drawImage(canvas, 0, Math.round(from * scale), canvas.width, h, 0, 0, canvas.width, h);
    pdf.addImage(page.toDataURL("image/jpeg", 0.92), "JPEG", margin, margin, contentW, (to - from) * mmPerPx, undefined, "FAST");
    pdf.setFontSize(8);
    pdf.setTextColor(120);
    // The built-in PDF fonts only cover Latin-1; other titles are left out of the footer.
    pdf.text(/^[\x20-\xff]*$/.test(title) ? `${title} · ${stamp}` : stamp, margin, pageH - margin + 2);
    pdf.text(`${i + 1} / ${slices.length}`, pageW - margin, pageH - margin + 2, { align: "right" });
  });
  pdf.save(pdfFileName(title));
}
