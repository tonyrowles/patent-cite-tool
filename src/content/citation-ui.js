/**
 * Shadow DOM UI components for the Patent Citation Tool.
 *
 * ES module. Bundled by esbuild into an IIFE alongside content-script.js.
 *
 * Exports:
 *   showFloatingButton(rect, onClick)   - Small "Cite" button near selection
 *   showCitationPopup(citation, rect, confidence, displayMode, matchedText, reportOutcome) - Citation result
 *   showErrorPopup(errorMessage, rect, reportOutcome)  - Error message popup
 *   showLoadingIndicator(rect)          - Loading dots indicator
 *   showSuccessToast(citation, rect)    - Silent mode success pill (green, 2s auto-dismiss)
 *   showFailureToast(reason, rect)      - Silent mode failure pill (red, 4s auto-dismiss)
 *   dismissCitationUI()                 - Remove all citation UI
 *
 * All UI is injected via a single Shadow DOM host to prevent CSS conflicts
 * with Google Patents (which uses Polymer web components).
 */

import { showReportDialog } from './report-dialog.js';
import { formatQuoteWithCitation } from '../shared/citation-formatter.js';

let citationHost = null;
let citationShadow = null;

/** Module-level handle for the popup click-outside mousedown handler (CR-02). */
let _popupClickOutsideHandler = null;
/** Pending timer that registers _popupClickOutsideHandler after 100ms. */
let _popupClickOutsideTimer = null;
// Phase 5 bugfix: error popups and toasts auto-dismiss via a timer. Store the
// timer id so replacing UI or opening the Report dialog cancels any prior timer.
let _popupDismissTimer = null;

/**
 * Cancel the popup's click-outside mousedown handler (or its pending registration
 * timer) AND any pending auto-dismiss timer. Must be called before replacing UI,
 * dismissing UI, or opening the Report dialog so stale handlers/timers never
 * leak or tear down a newer UI.
 */
export function cancelPopupClickOutside() {
  if (_popupClickOutsideTimer !== null) {
    clearTimeout(_popupClickOutsideTimer);
    _popupClickOutsideTimer = null;
  }
  if (_popupClickOutsideHandler) {
    document.removeEventListener('mousedown', _popupClickOutsideHandler);
    _popupClickOutsideHandler = null;
  }
  if (_popupDismissTimer !== null) {
    clearTimeout(_popupDismissTimer);
    _popupDismissTimer = null;
  }
}

/**
 * Get or create the Shadow DOM host for citation UI.
 * Reuses a single host element to avoid accumulating DOM nodes.
 */
function getCitationHost() {
  // Always cancel prior auto-dismiss timers and click-outside handlers before
  // rendering new UI into the shared host.
  cancelPopupClickOutside();

  if (citationHost && document.body.contains(citationHost)) {
    // Clear existing content
    while (citationShadow.firstChild) {
      citationShadow.removeChild(citationShadow.firstChild);
    }
    return { host: citationHost, shadow: citationShadow };
  }

  citationHost = document.createElement('div');
  citationHost.id = 'patent-cite-host';
  citationHost.setAttribute('data-testid', 'pct-citation-host');
  citationHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; pointer-events: none;';
  citationShadow = citationHost.attachShadow({ mode: 'closed' });
  document.body.appendChild(citationHost);
  return { host: citationHost, shadow: citationShadow };
}

/**
 * Remove all citation UI from the page.
 */
export function dismissCitationUI() {
  cancelPopupClickOutside();
  if (citationHost && document.body.contains(citationHost)) {
    citationHost.remove();
    citationHost = null;
    citationShadow = null;
  }
}

/**
 * Show a small "Cite" button near the text selection.
 *
 * @param {DOMRect} rect - Bounding rect of the selection range.
 * @param {Function} onClick - Callback to generate the citation.
 */
export function showFloatingButton(rect, onClick) {
  const { host, shadow } = getCitationHost();

  const style = document.createElement('style');
  style.textContent = getFloatingButtonCSS();
  shadow.appendChild(style);

  const btn = document.createElement('button');
  btn.className = 'cite-float-btn';
  btn.textContent = 'Cite';
  btn.style.pointerEvents = 'auto';

  // Position: below and slightly right of selection end
  // Clamp to viewport bounds
  const btnWidth = 52;
  const btnHeight = 28;
  let top = rect.bottom + 6;
  let left = rect.right - btnWidth / 2;

  // Viewport clamping
  if (top + btnHeight > window.innerHeight) {
    top = rect.top - btnHeight - 6; // Show above if no room below
  }
  if (left + btnWidth > window.innerWidth) {
    left = window.innerWidth - btnWidth - 4;
  }
  if (left < 4) left = 4;

  host.style.top = `${top}px`;
  host.style.left = `${left}px`;
  host.style.width = `${btnWidth}px`;
  host.style.height = `${btnHeight}px`;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });

  shadow.appendChild(btn);
}

/**
 * Show the citation result popup near the selection.
 *
 * @param {string} citation - Formatted citation text.
 * @param {DOMRect} rect - Bounding rect of the selection range.
 * @param {number} confidence - Match confidence (0-1).
 * @param {string} displayMode - 'default' or 'advanced'.
 * @param {string} [matchedText] - Matched text for advanced display.
 * @param {{ category: string|null, confidenceTier: string }|null} [reportOutcome] - Report outcome for button injection; null = no button (CAP-03 / TRIG-04).
 */
export function showCitationPopup(citation, rect, confidence, displayMode, matchedText, reportOutcome = null, extras = null) {
  const { host, shadow } = getCitationHost();

  const style = document.createElement('style');
  style.textContent = getCitationPopupCSS();
  shadow.appendChild(style);

  const popup = document.createElement('div');
  popup.className = 'cite-popup';
  popup.setAttribute('data-testid', 'pct-citation-pill');
  popup.style.pointerEvents = 'auto';

  // Confidence indicator
  const confidenceClass = confidence >= 0.95 ? 'high' : confidence >= 0.80 ? 'medium' : 'low';
  const confidenceLabel = confidence >= 0.95 ? '' : confidence >= 0.80 ? 'Approximate match' : 'Low confidence';

  // Build popup content via DOM
  const row = document.createElement('div');
  row.className = 'cite-row';

  const citeText = document.createElement('span');
  citeText.className = 'cite-text';
  citeText.textContent = citation;
  row.appendChild(citeText);

  // Subtle Claim N badge when citing inside the claims section
  if (extras?.claimNumber) {
    const claimBadge = document.createElement('span');
    claimBadge.className = 'cite-claim-badge';
    claimBadge.textContent = `Claim ${extras.claimNumber}`;
    row.appendChild(claimBadge);
  }

  const copyBtn = document.createElement('button');
  copyBtn.className = 'cite-copy-btn';
  copyBtn.title = 'Copy citation';
  copyBtn.textContent = 'Copy';
  row.appendChild(copyBtn);

  // One-click "Copy Quote + Citation" button for pasting into briefs/claim charts
  if (extras?.quoteText) {
    const quoteBtn = document.createElement('button');
    quoteBtn.className = 'cite-copy-btn cite-quote-btn';
    quoteBtn.title = 'Copy cleaned quote with citation';
    quoteBtn.textContent = 'Quote';
    quoteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const formatted = formatQuoteWithCitation(extras.quoteText, citation);
      copyTextWithFallback(formatted, quoteBtn, 'Quote');
    });
    row.appendChild(quoteBtn);
  }

  // Inline line-numbered verification toggle when context lines are available
  const hasContextLines = Array.isArray(extras?.contextLines) && extras.contextLines.length > 0;
  let verifyPanel = null;
  if (hasContextLines) {
    const autoOpen = confidence < 0.95 || displayMode === 'advanced';
    const verifyBtn = document.createElement('button');
    verifyBtn.className = 'cite-copy-btn cite-verify-btn';
    verifyBtn.title = 'Verify column & line numbers in PDF context';
    verifyBtn.textContent = 'Verify';
    verifyBtn.setAttribute('aria-expanded', String(autoOpen));
    verifyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!verifyPanel) return;
      const nowOpen = verifyPanel.classList.toggle('open');
      verifyBtn.setAttribute('aria-expanded', String(nowOpen));
    });
    row.appendChild(verifyBtn);
  }

  // Save to Citation Basket button
  if (typeof extras?.onSaveBasket === 'function') {
    const saveBtn = document.createElement('button');
    saveBtn.className = 'cite-copy-btn cite-save-btn';
    saveBtn.title = 'Save to Citation Basket';
    saveBtn.textContent = extras.alreadySaved ? '✓ Saved' : '+ Save';
    if (extras.alreadySaved) saveBtn.style.color = '#059669';
    saveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      extras.onSaveBasket();
      saveBtn.textContent = '✓ Saved';
      saveBtn.style.color = '#059669';
    });
    row.appendChild(saveBtn);
  }

  // Confidence dot (always visible if not perfect)
  if (confidence < 0.95) {
    const dot = document.createElement('span');
    dot.className = `cite-confidence cite-conf-${confidenceClass}`;
    dot.title = confidenceLabel;
    row.appendChild(dot);
  }

  // Report button (CAP-03 / TRIG-04): injected only when outcome is non-green,
  // OR when debugMode is ON (DBG-02: relaxed guard).
  // D-05: button surfaces the affordance — dialog opens ONLY on click, never auto-opening.
  if (reportOutcome && (reportOutcome.confidenceTier !== 'green' || reportOutcome.debugMode)) {
    const reportBtn = document.createElement('button');
    reportBtn.className = 'cite-report-btn';
    reportBtn.title = 'Report a problem';
    reportBtn.setAttribute('aria-label', 'Report a problem with this citation');
    const isGreenDebug = reportOutcome.confidenceTier === 'green';
    // D-05: plain icon on green debug; nudge text + amber only on non-green outcomes
    reportBtn.textContent = isGreenDebug ? '⚑' : '⚑ Report a problem';
    if (isGreenDebug) {
      // WR-01: plain icon — reset to neutral styles so the base .cite-report-btn amber
      // CSS does not bleed through. Low visual weight: transparent bg, muted color.
      reportBtn.style.background = 'transparent';
      reportBtn.style.color = '#6b7280';
      reportBtn.style.fontWeight = '400';
      reportBtn.style.padding = '2px 4px';
    } else {
      reportBtn.style.background = 'rgba(245, 158, 11, 0.08)';
      reportBtn.style.color = '#92400e';
      reportBtn.style.fontSize = '13px';
      reportBtn.style.fontWeight = '500';
      reportBtn.style.padding = '2px 6px';
      reportBtn.style.borderRadius = '4px';
    }
    reportBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      showReportDialog({ mode: 'shadow', root: shadow }, reportOutcome, rect, reportBtn);
    });
    row.appendChild(reportBtn);
  }
  // TRIG-04: if confidenceTier === 'green' AND debugMode is false (or reportOutcome is null), button is not appended

  popup.appendChild(row);

  // Inline line-numbered PDF verification preview panel
  if (hasContextLines) {
    verifyPanel = buildVerifyPreviewElement(extras.contextLines, confidence < 0.95 || displayMode === 'advanced');
    popup.appendChild(verifyPanel);
  }

  // Advanced mode: show matched text and confidence detail
  if (displayMode === 'advanced') {
    if (matchedText) {
      const preview = matchedText.length > 80 ? matchedText.substring(0, 80) + '...' : matchedText;
      const previewEl = document.createElement('div');
      previewEl.className = 'cite-preview';
      previewEl.textContent = preview;
      popup.appendChild(previewEl);
    }
    if (confidence < 1.0) {
      const pct = Math.round(confidence * 100);
      const confDetail = document.createElement('div');
      confDetail.className = `cite-conf-detail cite-conf-${confidenceClass}`;
      confDetail.textContent = `Match confidence: ${pct}%`;
      popup.appendChild(confDetail);
    }
  }

  // Copy button handler
  copyBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    copyTextWithFallback(citation, copyBtn, 'Copy');
  });

  // Position popup
  const popupWidth = 340;
  let top = rect.bottom + 8;
  let left = rect.left;

  if (top + 60 > window.innerHeight) {
    top = rect.top - 60;
  }
  if (left + popupWidth > window.innerWidth) {
    left = window.innerWidth - popupWidth - 8;
  }
  if (left < 8) left = 8;

  host.style.top = `${top}px`;
  host.style.left = `${left}px`;
  host.style.width = 'auto';
  host.style.height = 'auto';

  shadow.appendChild(popup);

  // Auto-dismiss on click outside after a short delay (CR-02: store timer & handler
  // so cancelPopupClickOutside() can clean them up cleanly).
  _popupClickOutsideTimer = setTimeout(() => {
    _popupClickOutsideTimer = null;
    if (!citationHost) return;
    _popupClickOutsideHandler = function handler(e) {
      if (!citationHost || !citationHost.contains(e.target)) {
        dismissCitationUI();
      }
    };
    document.addEventListener('mousedown', _popupClickOutsideHandler);
  }, 100);
}

/**
 * Show an error message when citation fails.
 *
 * @param {string} errorMessage - Error text to display.
 * @param {DOMRect} rect - Bounding rect near which to show the error.
 * @param {{ category: string|null, confidenceTier: string }|null} [reportOutcome] - Report outcome for button injection; null = no button (CAP-03 / TRIG-04).
 */
export function showErrorPopup(errorMessage, rect, reportOutcome = null) {
  const { host, shadow } = getCitationHost();

  const style = document.createElement('style');
  style.textContent = getCitationPopupCSS();
  shadow.appendChild(style);

  const popup = document.createElement('div');
  popup.className = 'cite-popup cite-error';
  popup.style.pointerEvents = 'auto';
  const msg = document.createElement('div');
  msg.className = 'cite-error-msg';
  msg.textContent = errorMessage;
  popup.appendChild(msg);

  // Report button for error popups (CAP-03 / TRIG-01/03 / TRIG-04)
  // D-05: button surfaces affordance only — dialog opens on click.
  if (reportOutcome && reportOutcome.confidenceTier !== 'green') {
    const reportBtn = document.createElement('button');
    reportBtn.className = 'cite-report-btn';
    reportBtn.title = 'Report a problem';
    reportBtn.setAttribute('aria-label', 'Report a problem with this citation');
    // D-06: nudge label on failure/error outcomes
    reportBtn.textContent = '⚑ Report a problem';
    reportBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      showReportDialog({ mode: 'shadow', root: shadow }, reportOutcome, rect, reportBtn);
    });
    popup.appendChild(reportBtn);
  }

  let top = rect.bottom + 8;
  let left = rect.left;
  if (top + 40 > window.innerHeight) top = rect.top - 40;
  if (left + 220 > window.innerWidth) left = window.innerWidth - 228;
  if (left < 8) left = 8;

  host.style.top = `${top}px`;
  host.style.left = `${left}px`;
  host.style.width = 'auto';
  host.style.height = 'auto';

  shadow.appendChild(popup);

  // Auto-dismiss after 4 seconds. Store the id so opening the Report dialog from
  // this error popup can cancel it (otherwise it wipes the live dialog — Phase 5 bugfix).
  _popupDismissTimer = setTimeout(() => {
    dismissCitationUI();
    _popupDismissTimer = null;
  }, 4000);
}

/**
 * Show a small loading indicator while citation is being generated.
 *
 * @param {DOMRect} rect - Bounding rect near which to show the indicator.
 */
export function showLoadingIndicator(rect) {
  const { host, shadow } = getCitationHost();

  const style = document.createElement('style');
  style.textContent = getLoadingCSS();
  shadow.appendChild(style);

  const loader = document.createElement('div');
  loader.className = 'cite-loading';
  loader.style.pointerEvents = 'auto';
  loader.textContent = '...';

  let top = rect.bottom + 6;
  let left = rect.right - 20;
  if (top + 24 > window.innerHeight) top = rect.top - 30;

  host.style.top = `${top}px`;
  host.style.left = `${left}px`;
  host.style.width = 'auto';
  host.style.height = 'auto';

  shadow.appendChild(loader);
}

/**
 * Show a small success toast pill near the selection after silent mode citation.
 *
 * Displays the appended citation text (e.g., "4:12-15") in a green monospace
 * pill. Auto-dismisses after 2 seconds. No mousedown dismiss listener -- toasts
 * are auto-dismiss only to avoid premature dismissal from the copy event flow.
 *
 * @param {string} citation - The citation text that was appended.
 * @param {DOMRect} rect - Bounding rect of the selection for positioning.
 */
export function showSuccessToast(citation, rect) {
  const { host, shadow } = getCitationHost();

  const style = document.createElement('style');
  style.textContent = getSuccessToastCSS();
  shadow.appendChild(style);

  const pill = document.createElement('div');
  pill.className = 'cite-toast-success';
  pill.textContent = citation;

  // Position below selection, clamped to viewport
  let top = rect.bottom + 6;
  let left = rect.left;

  if (top + 32 > window.innerHeight) {
    top = rect.top - 32 - 6; // show above if no room below
  }
  if (left + 120 > window.innerWidth) {
    left = window.innerWidth - 120 - 4;
  }
  if (left < 4) left = 4;

  host.style.top = `${top}px`;
  host.style.left = `${left}px`;
  host.style.width = 'auto';
  host.style.height = 'auto';

  shadow.appendChild(pill);

  _popupDismissTimer = setTimeout(() => {
    _popupDismissTimer = null;
    dismissCitationUI();
  }, 2000);
}

/**
 * Show a failure toast pill near the selection when silent mode falls back.
 *
 * Displays the reason why plain text was copied (e.g., "No match -- plain
 * text copied") in a red pill. Auto-dismisses after 4 seconds. No mousedown
 * dismiss listener -- toasts are auto-dismiss only.
 *
 * @param {string} reason - The failure reason text.
 * @param {DOMRect} rect - Bounding rect of the selection for positioning.
 */
export function showFailureToast(reason, rect) {
  const { host, shadow } = getCitationHost();

  const style = document.createElement('style');
  style.textContent = getFailureToastCSS();
  shadow.appendChild(style);

  const pill = document.createElement('div');
  pill.className = 'cite-toast-failure';
  pill.textContent = reason;

  // Position below selection, clamped to viewport (account for ~220px width)
  let top = rect.bottom + 6;
  let left = rect.left;

  if (top + 36 > window.innerHeight) {
    top = rect.top - 36 - 6; // show above if no room below
  }
  if (left + 220 > window.innerWidth) {
    left = window.innerWidth - 220 - 4;
  }
  if (left < 4) left = 4;

  host.style.top = `${top}px`;
  host.style.left = `${left}px`;
  host.style.width = 'auto';
  host.style.height = 'auto';

  shadow.appendChild(pill);

  _popupDismissTimer = setTimeout(() => {
    _popupDismissTimer = null;
    dismissCitationUI();
  }, 4000);
}

// ---------------------------------------------------------------------------
// CSS functions
// ---------------------------------------------------------------------------

function getFloatingButtonCSS() {
  return `
    .cite-float-btn {
      display: block;
      width: 52px;
      height: 28px;
      border: none;
      border-radius: 6px;
      background: #3b82f6;
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      box-shadow: 0 1px 4px rgba(0,0,0,0.18);
      transition: background 0.15s;
    }
    .cite-float-btn:hover {
      background: #2563eb;
    }
    .cite-float-btn:active {
      background: #1d4ed8;
    }
  `;
}

function getCitationPopupCSS() {
  return `
    .cite-popup {
      background: #fff;
      border: 1px solid #e5e7eb;
      border-radius: 8px;
      box-shadow: 0 2px 8px rgba(0,0,0,0.14);
      padding: 8px 10px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      color: #1a1a1a;
      min-width: 120px;
      max-width: 440px;
    }
    .cite-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .cite-claim-badge {
      font-size: 10px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: #eff6ff;
      color: #1e40af;
      border: 1px solid #bfdbfe;
      white-space: nowrap;
    }
    .cite-verify-panel {
      display: none;
      margin-top: 8px;
      border-top: 1px solid #e5e7eb;
      padding-top: 6px;
      font-family: 'SF Mono', 'Consolas', 'Monaco', monospace;
      font-size: 11px;
      line-height: 1.45;
      max-height: 180px;
      overflow-y: auto;
    }
    .cite-verify-panel.open {
      display: block;
    }
    .cite-verify-col-header {
      font-size: 10px;
      font-weight: 600;
      color: #6b7280;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin: 4px 0 2px;
    }
    .cite-verify-line {
      display: flex;
      gap: 8px;
      padding: 1px 4px;
      border-radius: 3px;
      color: #4b5563;
    }
    .cite-verify-line.matched {
      background: #fef9c3;
      color: #111827;
      font-weight: 600;
    }
    .cite-verify-ln {
      width: 24px;
      text-align: right;
      color: #9ca3af;
      flex-shrink: 0;
      user-select: none;
    }
    .cite-verify-line.matched .cite-verify-ln {
      color: #b45309;
    }
    .cite-verify-text {
      flex: 1;
      word-break: break-word;
    }
    .cite-text {
      font-family: 'SF Mono', 'Consolas', 'Monaco', monospace;
      font-size: 13px;
      font-weight: 600;
      color: #111;
      flex: 1;
      word-break: break-word;
      user-select: none;
      -webkit-user-select: none;
      pointer-events: none;
    }
    .cite-copy-btn {
      border: 1px solid #d1d5db;
      border-radius: 4px;
      background: #f9fafb;
      color: #374151;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 11px;
      padding: 2px 8px;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.15s;
    }
    .cite-copy-btn:hover {
      background: #f3f4f6;
    }
    .cite-confidence {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .cite-conf-high { background: #10b981; }
    .cite-conf-medium { background: #f59e0b; }
    .cite-conf-low { background: #ef4444; }
    .cite-preview {
      margin-top: 6px;
      font-size: 11px;
      color: #6b7280;
      line-height: 1.4;
      border-top: 1px solid #f3f4f6;
      padding-top: 6px;
    }
    .cite-conf-detail {
      margin-top: 4px;
      font-size: 11px;
      font-weight: 500;
    }
    .cite-conf-detail.cite-conf-high { color: #059669; }
    .cite-conf-detail.cite-conf-medium { color: #d97706; }
    .cite-conf-detail.cite-conf-low { color: #dc2626; }
    .cite-error {
      background: #fef2f2;
      border-color: #fecaca;
    }
    .cite-error-msg {
      color: #991b1b;
      font-size: 12px;
    }
    .cite-report-btn {
      border: none;
      border-radius: 4px;
      background: rgba(245, 158, 11, 0.08);
      color: #92400e;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      font-weight: 500;
      padding: 2px 6px;
      cursor: pointer;
      white-space: nowrap;
      min-width: 24px;
      min-height: 24px;
      line-height: 1.4;
      transition: background 0.15s;
    }
    .cite-report-btn:hover {
      background: #f3f4f6;
      color: #1a1a1a;
    }
    .cite-report-btn:focus {
      outline: 2px solid #3b82f6;
      outline-offset: 2px;
    }
    .cite-report-btn:active {
      opacity: 0.8;
    }
  `;
}

function getLoadingCSS() {
  return `
    .cite-loading {
      background: #fff;
      border: 1px solid #e5e7eb;
      border-radius: 6px;
      box-shadow: 0 1px 4px rgba(0,0,0,0.12);
      padding: 4px 10px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 14px;
      color: #6b7280;
      letter-spacing: 2px;
    }
  `;
}

function getSuccessToastCSS() {
  return `
    .cite-toast-success {
      display: inline-block;
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      border-radius: 12px;
      padding: 4px 10px;
      font-family: 'SF Mono', 'Consolas', 'Monaco', monospace;
      font-size: 12px;
      font-weight: 600;
      color: #065f46;
      white-space: nowrap;
      box-shadow: 0 1px 4px rgba(0,0,0,0.10);
      pointer-events: none;
      opacity: 0;
      animation: cite-fade-in 0.15s ease forwards;
    }
    @keyframes cite-fade-in {
      to { opacity: 1; }
    }
  `;
}

function getFailureToastCSS() {
  return `
    .cite-toast-failure {
      display: inline-block;
      background: #fef2f2;
      border: 1px solid #fecaca;
      border-radius: 8px;
      padding: 6px 12px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 12px;
      font-weight: 500;
      color: #991b1b;
      white-space: nowrap;
      box-shadow: 0 1px 4px rgba(0,0,0,0.10);
      pointer-events: none;
      opacity: 0;
      animation: cite-fade-in 0.15s ease forwards;
    }
    @keyframes cite-fade-in {
      to { opacity: 1; }
    }
  `;
}

// ---------------------------------------------------------------------------
// Reverse-lookup quick-jump command bar (Ctrl+Shift+L) & shared UI helpers
// ---------------------------------------------------------------------------

function copyTextWithFallback(text, btn, defaultLabel) {
  const showDone = () => {
    btn.textContent = '✓ Copied!';
    btn.style.color = '#059669';
    setTimeout(() => {
      btn.textContent = defaultLabel;
      btn.style.color = '';
    }, 1500);
  };
  navigator.clipboard.writeText(text).then(showDone).catch(() => {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      showDone();
    } catch {
      btn.textContent = 'Failed';
      setTimeout(() => { btn.textContent = defaultLabel; }, 1500);
    }
  });
}

function buildVerifyPreviewElement(contextLines, isOpen) {
  const panel = document.createElement('div');
  panel.className = 'cite-verify-panel' + (isOpen ? ' open' : '');
  let lastCol = null;
  for (const line of contextLines) {
    if (line.column !== lastCol) {
      const colHeader = document.createElement('div');
      colHeader.className = 'cite-verify-col-header';
      colHeader.textContent = `Col. ${line.column}`;
      panel.appendChild(colHeader);
      lastCol = line.column;
    }
    const rowEl = document.createElement('div');
    rowEl.className = 'cite-verify-line' + (line.isMatch ? ' matched' : '');
    const ln = document.createElement('span');
    ln.className = 'cite-verify-ln';
    ln.textContent = String(line.lineNumber);
    const txt = document.createElement('span');
    txt.className = 'cite-verify-text';
    txt.textContent = line.text;
    rowEl.appendChild(ln);
    rowEl.appendChild(txt);
    panel.appendChild(rowEl);
  }
  return panel;
}

let _reverseBarStatusEl = null;
let _reverseBarPreviewEl = null;

/**
 * Show a sleek top-center quick-jump bar for Reverse Citation Lookup (Ctrl+Shift+L).
 *
 * @param {(query: string) => void} onSubmit
 * @param {string} [initialQuery='']
 */
export function showReverseLookupBar(onSubmit, initialQuery = '') {
  const { host, shadow } = getCitationHost();

  const style = document.createElement('style');
  style.textContent = `
    .rev-bar {
      background: #ffffff;
      border: 1px solid #d1d5db;
      border-radius: 10px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
      padding: 10px 12px;
      width: 360px;
      max-width: calc(100vw - 24px);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 13px;
      color: #111827;
      pointer-events: auto;
    }
    .rev-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 6px;
      font-size: 11px;
      font-weight: 600;
      color: #6b7280;
    }
    .rev-close {
      border: none;
      background: none;
      color: #9ca3af;
      font-size: 16px;
      cursor: pointer;
      padding: 0 4px;
      line-height: 1;
    }
    .rev-close:hover { color: #111827; }
    .rev-row {
      display: flex;
      gap: 6px;
    }
    .rev-input {
      flex: 1;
      border: 1px solid #d1d5db;
      border-radius: 6px;
      padding: 6px 8px;
      font-family: 'SF Mono', 'Consolas', 'Monaco', monospace;
      font-size: 13px;
      color: #111827;
      outline: none;
    }
    .rev-input:focus {
      border-color: #2563eb;
      box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.18);
    }
    .rev-go {
      border: none;
      border-radius: 6px;
      background: #2563eb;
      color: #ffffff;
      font-size: 12px;
      font-weight: 600;
      padding: 0 12px;
      cursor: pointer;
    }
    .rev-go:hover { background: #1d4ed8; }
    .rev-status {
      margin-top: 6px;
      font-size: 11px;
      color: #6b7280;
      min-height: 14px;
    }
    .rev-status.error { color: #b91c1c; }
    .rev-status.ok { color: #047857; }
    .cite-verify-panel { display: block; margin-top: 6px; border-top: 1px solid #e5e7eb; padding-top: 6px; font-family: 'SF Mono', Consolas, monospace; font-size: 11px; line-height: 1.45; max-height: 150px; overflow-y: auto; }
    .cite-verify-col-header { font-size: 10px; font-weight: 600; color: #6b7280; text-transform: uppercase; margin: 2px 0; }
    .cite-verify-line { display: flex; gap: 8px; padding: 1px 4px; border-radius: 3px; color: #4b5563; }
    .cite-verify-line.matched { background: #fef9c3; color: #111827; font-weight: 600; }
    .cite-verify-ln { width: 24px; text-align: right; color: #9ca3af; flex-shrink: 0; }
    .cite-verify-line.matched .cite-verify-ln { color: #b45309; }
    .cite-verify-text { flex: 1; word-break: break-word; }
  `;
  shadow.appendChild(style);

  const bar = document.createElement('div');
  bar.className = 'rev-bar';
  bar.setAttribute('role', 'dialog');
  bar.setAttribute('aria-label', 'Jump to patent citation');

  const header = document.createElement('div');
  header.className = 'rev-header';
  const title = document.createElement('span');
  title.textContent = 'Jump to citation (Esc to close)';
  const closeBtn = document.createElement('button');
  closeBtn.className = 'rev-close';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    dismissCitationUI();
  });
  header.appendChild(title);
  header.appendChild(closeBtn);

  const row = document.createElement('div');
  row.className = 'rev-row';
  const input = document.createElement('input');
  input.className = 'rev-input';
  input.type = 'text';
  input.value = initialQuery;
  input.placeholder = 'e.g. 5:12-14, col. 5 ll. 12-14, or [0045]';

  const goBtn = document.createElement('button');
  goBtn.className = 'rev-go';
  goBtn.type = 'button';
  goBtn.textContent = 'Go';

  const trigger = () => {
    const q = input.value.trim();
    if (!q) return;
    onSubmit(q);
  };
  goBtn.addEventListener('click', (e) => { e.stopPropagation(); trigger(); });

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      dismissCitationUI();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      trigger();
    }
  });

  row.appendChild(input);
  row.appendChild(goBtn);

  const statusEl = document.createElement('div');
  statusEl.className = 'rev-status';
  statusEl.textContent = 'Enter a column:line or paragraph citation.';
  _reverseBarStatusEl = statusEl;

  const previewHost = document.createElement('div');
  _reverseBarPreviewEl = previewHost;

  bar.appendChild(header);
  bar.appendChild(row);
  bar.appendChild(statusEl);
  bar.appendChild(previewHost);

  host.style.top = '16px';
  host.style.left = `${Math.max(12, Math.round((window.innerWidth - 360) / 2))}px`;
  host.style.width = 'auto';
  host.style.height = 'auto';

  shadow.appendChild(bar);
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

/**
 * Update the Reverse-Lookup Quick-Jump Bar status & optional context lines preview.
 */
export function updateReverseLookupBarStatus(message, kind = 'info', contextLines = null) {
  if (_reverseBarStatusEl) {
    _reverseBarStatusEl.className = `rev-status ${kind === 'error' ? 'error' : kind === 'ok' ? 'ok' : ''}`;
    _reverseBarStatusEl.textContent = message;
  }
  if (_reverseBarPreviewEl) {
    while (_reverseBarPreviewEl.firstChild) {
      _reverseBarPreviewEl.removeChild(_reverseBarPreviewEl.firstChild);
    }
    if (Array.isArray(contextLines) && contextLines.length > 0) {
      _reverseBarPreviewEl.appendChild(buildVerifyPreviewElement(contextLines, true));
    }
  }
}

