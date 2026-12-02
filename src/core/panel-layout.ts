import type { OverlayHandle, OverlayOptions } from "@earendil-works/pi-tui";

// Use Pi's native centering, not absolute rows; it recomputes the anchor on resize.
export const panelOverlay = {
  overlay: true as const,
  overlayOptions: { anchor: "center", width: "84%", maxHeight: "80%", margin: 1 } satisfies OverlayOptions,
};

// A second centered frame should replace, not partially cover, the browser frame.
export function browserOverlay() {
  let browser: OverlayHandle | undefined;
  return {
    options: { ...panelOverlay, onHandle: (handle: OverlayHandle) => { browser = handle; } },
    cover: () => browser?.setHidden(true),
    restore: () => { browser?.setHidden(false); browser?.focus(); },
  };
}

// Reserve space for the title, footer and border strokes before rendering rows.
export const panelBodyRows = (terminalRows: number, extra = 0) => Math.max(1, Math.min(24, Math.floor(terminalRows * 0.8) - 4 - extra));
