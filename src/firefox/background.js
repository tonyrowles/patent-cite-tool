/**
 * Background script for the Firefox Patent Citation Tool extension.
 *
 * Thin orchestrator that mirrors Chrome's service-worker.js but replaces all
 * offscreen document message-passing with direct function calls to pdf-pipeline.js.
 *
 * Key Firefox differences from Chrome:
 * - No offscreen document API — pdf-pipeline.js functions are called directly
 * - Icon activation via tabs.onUpdated URL matching (FOX-03)
 * - All event listeners registered at top level (required for Firefox MV3 event pages)
 * - No MSG.PDF_FETCH_RESULT / PARSE_RESULT / USPTO_FETCH_RESULT / CACHE_HIT_RESULT /
 *   CACHE_MISS / UPLOAD_TO_CACHE handlers — these were internal Chrome message hops
 *
 * This file is an ES module (background.scripts with type: module in manifest).
 */

import { MSG, EXT_MSG, STATUS, PATENT_TYPE } from '../shared/constants.js';
import {
  checkServerCache,
  fetchAndParsePdf,
  fetchUsptoAndParse,
  lookupPosition,
  reverseLookup,
} from './pdf-pipeline.js';
import { submitReport, drainQueueOnce } from '../shared/report-transport.js';
import { installErrorBuffer } from '../content/report-dialog.js';

// Install extension-tagged error ring buffer (PAY-08 / D-08)
// Captures [BG]-prefixed console.error/warn from the Firefox background context.
installErrorBuffer();

// ---------------------------------------------------------------------------
// Icon state paths — same as Chrome's service-worker.js
// ---------------------------------------------------------------------------

const ICON_PATHS = {
  partial: {
    16: '/icons/icon-partial-16.png',
    32: '/icons/icon-partial-32.png',
    48: '/icons/icon-partial-48.png',
    128: '/icons/icon-partial-128.png',
  },
  active: {
    16: '/icons/icon-active-16.png',
    32: '/icons/icon-active-32.png',
    48: '/icons/icon-active-48.png',
    128: '/icons/icon-active-128.png',
  },
};

/**
 * Set the toolbar icon state for a specific tab.
 *
 * @param {number|undefined} tabId - The tab to update.
 * @param {'partial'|'active'} state - Icon state to set.
 */
function setTabIcon(tabId, state) {
  if (!tabId) return;
  chrome.action.setIcon({ path: ICON_PATHS[state], tabId });
}

/**
 * Set or clear the toolbar badge scoped to a specific tab when available.
 */
function setTabBadge(tabId, text, color = null) {
  const textDetails = tabId ? { text, tabId } : { text };
  chrome.action.setBadgeText(textDetails);
  if (color) {
    const colorDetails = tabId ? { color, tabId } : { color };
    chrome.action.setBadgeBackgroundColor(colorDetails);
  }
}

async function savePatentState(patent) {
  const data = await chrome.storage.local.get('patentsByTab');
  const byTab = (data.patentsByTab && typeof data.patentsByTab === 'object') ? { ...data.patentsByTab } : {};
  if (patent.tabId != null) {
    byTab[String(patent.tabId)] = patent;
  }
  await chrome.storage.local.set({ currentPatent: patent, patentsByTab: byTab });
}

async function findPatentForMessage(patentId, tabId) {
  const data = await chrome.storage.local.get(['currentPatent', 'patentsByTab']);
  const byTab = (data.patentsByTab && typeof data.patentsByTab === 'object') ? data.patentsByTab : {};
  if (tabId != null && byTab[String(tabId)] && byTab[String(tabId)].patentId === patentId) {
    return byTab[String(tabId)];
  }
  if (patentId) {
    for (const rec of Object.values(byTab)) {
      if (rec && rec.patentId === patentId) return rec;
    }
  }
  const current = data.currentPatent;
  if (!current) return null;
  if (patentId && current.patentId !== patentId) return null;
  return current;
}

chrome.tabs.onRemoved?.addListener(async (tabId) => {
  try {
    const data = await chrome.storage.local.get('patentsByTab');
    const byTab = data.patentsByTab;
    if (byTab && Object.prototype.hasOwnProperty.call(byTab, String(tabId))) {
      delete byTab[String(tabId)];
      await chrome.storage.local.set({ patentsByTab: byTab });
    }
  } catch {
    // Non-critical cleanup
  }
});

// ---------------------------------------------------------------------------
// onInstalled — disable action globally, create context menu (FOX-03)
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  // Disable icon by default on all pages
  chrome.action.disable();

  // Icon enabling is handled by tabs.onUpdated below

  // Context menu for citation — clear first to avoid duplicate-id errors on reload/update
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'get-patent-citation',
      title: 'Get Citation',
      contexts: ['selection'],
      documentUrlPatterns: [
        'https://patents.google.com/patent/US*',
        'https://patents.google.com/patent/EP*',
        'https://patents.google.com/patent/WO*',
      ],
    });
  });

  drainQueueOnce().catch(() => {}); // drain on install/update (D-02) — fire-and-forget
});

chrome.runtime.onStartup.addListener(() => {
  drainQueueOnce().catch(() => {}); // drain on browser restart (D-02/D-07) — fire-and-forget, silent
});

// ---------------------------------------------------------------------------
// tabs.onUpdated — icon activation via URL matching (FOX-03)
// ---------------------------------------------------------------------------

const SUPPORTED_PATENT_URL_RE = /^https:\/\/patents\.google\.com\/patent\/(?:US|EP|WO)/;

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;

  if (SUPPORTED_PATENT_URL_RE.test(changeInfo.url)) {
    chrome.action.enable(tabId);
  } else {
    chrome.action.disable(tabId);
  }
});

// ---------------------------------------------------------------------------
// Context menu click handler
// ---------------------------------------------------------------------------

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'get-patent-citation' && tab?.id) {
    chrome.tabs.sendMessage(tab.id, {
      type: MSG.GENERATE_CITATION,
      selectedText: info.selectionText,
    }).catch(err => console.warn('[BG] Context menu send failed:', err.message));
  }
});

// ---------------------------------------------------------------------------
// Message handling — top-level registration (required for Firefox MV3)
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  drainQueueOnce().catch(() => {}); // opportunistic drain on any SW wake (D-02) — fire-and-forget
  const tabId = sender.tab?.id;

  if (message.type === MSG.PDF_LINK_FOUND) {
    handlePdfLinkFound(message, tabId);
  } else if (message.type === MSG.PDF_LINK_NOT_FOUND) {
    handlePdfUnavailable(message, tabId);
  } else if (message.type === MSG.LOOKUP_POSITION) {
    handleLookupPosition(message, sender);
  } else if (message.type === EXT_MSG.REVERSE_LOOKUP) {
    handleReverseLookup(message, sender);
  } else if (message.type === EXT_MSG.GET_TAB_STATUS) {
    handleGetTabStatus(message.tabId, sendResponse);
    return true;
  } else if (message.type === MSG.GET_STATUS) {
    handleGetStatus(sendResponse);
    return true; // Keep channel open for async sendResponse
  } else if (message.type === MSG.SUBMIT_REPORT) {
    submitReport(message.payload).then(result => sendResponse(result)).catch(() => sendResponse({ ok: false, queued: false, fingerprint: null, rateLimited: false, dropped: true }));
    return true; // Keep channel open for async sendResponse
  }
  // Note: No handlers for PDF_FETCH_RESULT, PARSE_RESULT, USPTO_FETCH_RESULT,
  // CACHE_HIT_RESULT, CACHE_MISS, UPLOAD_TO_CACHE — these were Chrome's internal
  // offscreen<->service-worker message hops. Firefox calls functions directly.
});

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------

/**
 * Handle PDF link found from content script.
 *
 * Full async pipeline in one function (no message round-trips):
 *   1. Store FETCHING state + set partial icon
 *   2. Check server cache
 *      - HIT: store PARSED + set active icon
 *      - MISS with pdfUrl: fetch + parse Google PDF
 *      - MISS without pdfUrl: fetch + parse USPTO PDF
 *   3. On success: store PARSED + set active icon + upload cache (fire-and-forget)
 *   4. On failure: try USPTO fallback (grants only, first attempt), else set ERROR
 *
 * @param {object} message - PDF_LINK_FOUND message from content script.
 * @param {number|undefined} tabId - Tab that sent the message.
 */
async function handlePdfLinkFound(message, tabId) {
  const { patentId, patentType, kindCode, pdfUrl } = message;

  if (patentType === PATENT_TYPE.APPLICATION) {
    await savePatentState({
      patentId,
      patentType,
      kindCode,
      pdfUrl: pdfUrl || null,
      tabId,
      status: STATUS.READY,
      source: 'dom',
      error: null,
    });
    setTabBadge(tabId, '');
    setTabIcon(tabId, 'active');
    return;
  }

  await savePatentState({
    patentId,
    patentType,
    kindCode,
    pdfUrl,
    tabId,
    status: STATUS.FETCHING,
    source: 'google',
    error: null,
  });

  setTabIcon(tabId, 'partial');

  // Check server cache first
  const cacheResult = await checkServerCache(patentId, pdfUrl);

  if (cacheResult.hit) {
    console.log(`[BG] Cache HIT for ${patentId} — skipping PDF fetch/parse`);
    const patent = await findPatentForMessage(patentId, tabId);
    if (!patent) return;

    patent.status = STATUS.PARSED;
    patent.source = null; // WR-01: clear source so getPdfParseStatus returns 'cache-hit'
    patent.lineCount = cacheResult.lineCount;
    patent.columnCount = cacheResult.columnCount;
    patent.error = null;
    setTabBadge(patent.tabId, '');
    setTabIcon(patent.tabId, 'active');
    await savePatentState(patent);
    return;
  }

  // Cache miss — fetch and parse
  await fetchAndProcessPdf(patentId, patentType, pdfUrl, tabId, false);
}

async function handlePdfUnavailable(message, tabId) {
  const { patentId, patentType, kindCode } = message;

  if (patentType === PATENT_TYPE.GRANT) {
    console.log(`[BG] No Google PDF for ${patentId}, checking cache before USPTO fallback`);
    await savePatentState({
      patentId,
      patentType,
      kindCode,
      pdfUrl: null,
      tabId,
      status: STATUS.FETCHING,
      source: null,
      error: null,
    });
    setTabIcon(tabId, 'partial');

    // Check server cache first
    const cacheResult = await checkServerCache(patentId, null);

    if (cacheResult.hit) {
      console.log(`[BG] Cache HIT for ${patentId} — skipping USPTO fetch`);
      const patent = await findPatentForMessage(patentId, tabId);
      if (!patent) return;

      patent.status = STATUS.PARSED;
      patent.source = null;
      patent.lineCount = cacheResult.lineCount;
      patent.columnCount = cacheResult.columnCount;
      patent.error = null;
      setTabBadge(patent.tabId, '');
      setTabIcon(patent.tabId, 'active');
      await savePatentState(patent);
      return;
    }

    // Cache miss — try USPTO fallback
    await fetchAndProcessPdf(patentId, patentType, null, tabId, false);
  } else {
    // Published applications (US A1/A2/A9, EP, WO) use DOM paragraph markers — no PDF needed
    await savePatentState({
      patentId,
      patentType,
      kindCode,
      pdfUrl: null,
      tabId,
      status: STATUS.READY,
      source: 'dom',
      error: null,
    });
    setTabBadge(tabId, '');
    setTabIcon(tabId, 'active');
  }
}

/**
 * Handle citation lookup request from content script.
 *
 * Calls lookupPosition() directly (no offscreen forwarding) and sends
 * CITATION_RESULT back to the content tab.
 *
 * @param {object} message - LOOKUP_POSITION message.
 * @param {object} sender - Message sender with tab info.
 */
async function handleLookupPosition(message, sender) {
  const tabId = sender.tab?.id;
  if (!tabId) return;

  try {
    const result = await lookupPosition(
      message.selectedText,
      message.patentId,
      message.contextBefore || '',
      message.contextAfter || '',
    );

    if (result) {
      chrome.tabs.sendMessage(tabId, {
        type: MSG.CITATION_RESULT,
        success: true,
        citation: result.citation,
        confidence: result.confidence,
        claimNumber: result.claimNumber ?? null,
        contextLines: result.contextLines ?? [],
        startEntry: result.startEntry,
        endEntry: result.endEntry,
      }).catch(() => { /* tab may be gone */ });
    } else {
      chrome.tabs.sendMessage(tabId, {
        type: MSG.CITATION_RESULT,
        success: false,
        error: 'no-match',
      }).catch(() => { /* tab may be gone */ });
    }
  } catch (error) {
    console.warn('[BG] Lookup failed:', error.message);
    chrome.tabs.sendMessage(tabId, {
      type: MSG.CITATION_RESULT,
      success: false,
      error: 'lookup-failed',
    }).catch(() => { /* tab may be gone */ });
  }
}

async function handleReverseLookup(message, sender) {
  const tabId = message.tabId || sender.tab?.id;
  if (!tabId) return;

  try {
    const res = await reverseLookup(message.query, message.patentId);
    chrome.tabs.sendMessage(tabId, {
      type: EXT_MSG.REVERSE_LOOKUP_RESULT,
      ...res,
    }).catch(() => {});
  } catch (error) {
    console.warn('[BG] Reverse lookup failed:', error.message);
    chrome.tabs.sendMessage(tabId, {
      type: EXT_MSG.REVERSE_LOOKUP_RESULT,
      success: false,
      error: 'lookup-failed',
    }).catch(() => {});
  }
}

async function handleGetTabStatus(tabId, sendResponse) {
  const data = await chrome.storage.local.get(['patentsByTab', 'currentPatent']);
  const byTab = data.patentsByTab || {};
  const patent = (tabId != null && byTab[String(tabId)]) ? byTab[String(tabId)] : (data.currentPatent || null);
  sendResponse(patent);
}

/**
 * Handle status request (from popup or other contexts).
 *
 * @param {function} sendResponse - Chrome sendResponse callback.
 */
async function handleGetStatus(sendResponse) {
  const data = await chrome.storage.local.get('currentPatent');
  sendResponse(data.currentPatent || null);
}

// ---------------------------------------------------------------------------
// Internal fetch-and-process pipeline
// ---------------------------------------------------------------------------

/**
 * Fetch and parse a PDF from the appropriate source, update storage/icon,
 * and upload to cache on success.
 *
 * Handles fallback logic:
 * - If pdfUrl provided: try Google first. On failure, try USPTO (grants only).
 * - If pdfUrl is null: try USPTO directly (no-text-layer or unavailable on failure).
 *
 * @param {string} patentId
 * @param {string} patentType - PATENT_TYPE.GRANT or PATENT_TYPE.APPLICATION
 * @param {string|null} pdfUrl - Google Patents PDF URL, or null to skip Google fetch.
 * @param {number|undefined} tabId
 * @param {boolean} usptoAttempted - Whether USPTO has already been tried (prevents double fallback).
 */
async function fetchAndProcessPdf(patentId, patentType, pdfUrl, tabId, usptoAttempted) {
  let result;
  let source;

  if (pdfUrl) {
    // Try Google PDF first
    console.log(`[BG] Fetching Google PDF for ${patentId}`);
    result = await fetchAndParsePdf(patentId, pdfUrl);
    source = 'google';
  } else {
    // No Google URL — go straight to USPTO
    console.log(`[BG] No Google PDF, trying USPTO for ${patentId}`);
    result = await fetchUsptoAndParse(patentId);
    source = 'uspto';
    usptoAttempted = true;
  }

  if (result.success) {
    await handleParseSuccess(patentId, result.lineCount, result.columnCount, tabId, source);
    return;
  }

  // Parse/fetch failed
  if (result.error === 'no-text-layer') {
    if (patentType === PATENT_TYPE.GRANT && !usptoAttempted) {
      // Grant with no text layer from Google — try USPTO fallback
      console.log(`[BG] Google PDF has no text layer, trying USPTO for ${patentId}`);
      await updateStorage(patentId, { status: STATUS.FETCHING, source: null, error: null });
      const usptoResult = await fetchUsptoAndParse(patentId);
      if (usptoResult.success) {
        await handleParseSuccess(patentId, usptoResult.lineCount, usptoResult.columnCount, tabId, 'uspto');
      } else {
        await handleParseFailure(patentId, patentType, usptoResult.error, tabId, true);
      }
    } else {
      // Application or already tried USPTO — terminal no-text-layer
      const data = await chrome.storage.local.get('currentPatent');
      const patent = data.currentPatent;
      if (!patent || patent.patentId !== patentId) return;
      patent.status = STATUS.NO_TEXT_LAYER;
      patent.error = null;
      setTabBadge(patent.tabId, '!', '#F59E0B');
      await chrome.storage.local.set({ currentPatent: patent });
    }
    return;
  }

  // Fetch error (non text-layer)
  if (patentType === PATENT_TYPE.GRANT && source === 'google' && !usptoAttempted) {
    // Google fetch failed — try USPTO fallback for grants
    console.log(`[BG] Google PDF fetch failed, trying USPTO for ${patentId}`);
    await updateStorage(patentId, { status: STATUS.FETCHING, source: null, error: null });
    const usptoResult = await fetchUsptoAndParse(patentId);
    if (usptoResult.success) {
      await handleParseSuccess(patentId, usptoResult.lineCount, usptoResult.columnCount, tabId, 'uspto');
    } else {
      await handleParseFailure(patentId, patentType, usptoResult.error, tabId, true);
    }
  } else {
    // Application or USPTO already tried — terminal error
    await handleParseFailure(patentId, patentType, result.error, tabId, usptoAttempted);
  }
}

/**
 * Update storage fields for the current patent (partial update).
 * Guards against stale updates if the user navigated to a different patent.
 *
 * @param {string} patentId - Patent ID this update belongs to.
 * @param {object} updates - Fields to merge into currentPatent.
 */
async function updateStorage(patentId, updates, tabId) {
  const patent = await findPatentForMessage(patentId, tabId);
  if (!patent) return;
  Object.assign(patent, updates);
  await savePatentState(patent);
}

async function handleParseSuccess(patentId, lineCount, columnCount, tabId, source) {
  const patent = await findPatentForMessage(patentId, tabId);
  if (!patent) return;

  patent.status = STATUS.PARSED;
  if (source) patent.source = source;
  patent.lineCount = lineCount;
  patent.columnCount = columnCount;
  patent.error = null;
  setTabBadge(patent.tabId, '');
  setTabIcon(patent.tabId, 'active');
  await savePatentState(patent);
}

async function handleParseFailure(patentId, patentType, error, tabId, usptoAttempted) {
  const patent = await findPatentForMessage(patentId, tabId);
  if (!patent) return;

  if (error === 'no-text-layer' && usptoAttempted) {
    // Both sources tried — no text layer in either
    patent.status = STATUS.NO_TEXT_LAYER;
    patent.error = null;
    setTabBadge(patent.tabId, '!', '#F59E0B');
  } else if (usptoAttempted) {
    // Both sources exhausted — UNAVAILABLE
    patent.status = STATUS.UNAVAILABLE;
    patent.error = null;
    setTabBadge(patent.tabId, '!', '#F59E0B');
  } else {
    // Terminal error
    patent.status = STATUS.ERROR;
    patent.error = error;
    setTabBadge(patent.tabId, '!', '#EF4444');
  }

  await savePatentState(patent);
}
