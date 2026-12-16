import { CACHE_VERSION, validateCachePayload } from '../shared/cache-schema.js';
/**
 * Offscreen document adapter for the Chrome Patent Citation Tool extension.
 *
 * Thin message-passing wrapper around src/shared/patent-pipeline.js so Chrome
 * and Firefox execute identical cache, fetch, parse, forward-lookup, and
 * reverse-lookup logic.
 */

import { configurePdfWorker, extractTextFromPdf } from '../shared/pdf-parser.js';
import { createPatentPipeline, DEFAULT_WORKER_URL } from '../shared/patent-pipeline.js';
import { MSG, EXT_MSG } from '../shared/constants.js';

configurePdfWorker(chrome.runtime.getURL('lib/pdf.worker.mjs'));

// Token injected at build time by esbuild define (SEC-02). Never a literal.
const PROXY_TOKEN = __PROXY_TOKEN__;

/**
 * Read optional test-mode overrides from chrome.storage.local (Phase 30 E2E).
 */
async function readTestModeOverrides() {
  try {
    const result = await chrome.storage.local.get(['pct_test_cache_version', 'pct_test_mode']);
    return {
      cacheVersion: result.pct_test_cache_version || CACHE_VERSION,
      testMode: result.pct_test_mode === true,
    };
  } catch {
    return { cacheVersion: CACHE_VERSION, testMode: false };
  }
}

const pipeline = createPatentPipeline({
  proxyToken: PROXY_TOKEN,
  workerUrl: DEFAULT_WORKER_URL,
  logPrefix: '[Offscreen]',
  getOverrides: readTestModeOverrides,
  extractText: extractTextFromPdf,
});

// ---------------------------------------------------------------------------
// Message listener — top-level registration
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === MSG.FETCH_PDF) {
    handleFetchPdf(message.pdfUrl, message.patentId);
  } else if (message.type === MSG.PARSE_PDF) {
    handleParsePdf(message.patentId);
  } else if (message.type === MSG.LOOKUP_POSITION && message.tabId) {
    // Only process if tabId is present (forwarded by service worker).
    handleLookupPosition(
      message.selectedText,
      message.patentId,
      message.tabId,
      message.contextBefore || '',
      message.contextAfter || ''
    );
  } else if (message.type === EXT_MSG.REVERSE_LOOKUP && message.tabId) {
    handleReverseLookup(message.query, message.patentId, message.tabId);
  } else if (message.type === MSG.FETCH_USPTO_PDF) {
    handleFetchUspto(message.patentId);
  } else if (message.type === MSG.CHECK_CACHE) {
    handleCheckCache(message.patentId, message.pdfUrl);
  }
});

// ---------------------------------------------------------------------------
// Message handlers delegating to shared PatentPipeline
// ---------------------------------------------------------------------------

async function handleCheckCache(patentId, pdfUrl) {
  console.log(`[Offscreen] Checking cache for ${patentId}`);
  const cached = await pipeline.checkServerCache(patentId);

  if (cached && validateCachePayload(cached) && cached.entries && cached.meta) {
    console.log(`[Offscreen] Cache HIT for ${patentId} — ${cached.entries.length} entries`);
    try {
      await pipeline.storePositionMap(patentId, cached.entries, cached.meta, { throwOnError: true });
      chrome.runtime.sendMessage({
        type: MSG.CACHE_HIT_RESULT,
        patentId,
        lineCount: cached.meta.totalLines,
        columnCount: cached.meta.totalColumns,
      });
    } catch (err) {
      console.warn('[Offscreen] Cache hit IndexedDB write failed:', err.message);
      chrome.runtime.sendMessage({
        type: MSG.CACHE_MISS,
        patentId,
        pdfUrl,
      });
    }
  } else {
    console.log(`[Offscreen] Cache MISS for ${patentId}`);
    chrome.runtime.sendMessage({
      type: MSG.CACHE_MISS,
      patentId,
      pdfUrl,
    });
  }
}

async function handleFetchPdf(pdfUrl, patentId) {
  try {
    const blob = await pipeline.fetchBlobWithRetry(pdfUrl, {});
    await pipeline.storePdfBlob(patentId, blob);
    chrome.runtime.sendMessage({
      type: MSG.PDF_FETCH_RESULT,
      success: true,
      patentId,
    });
  } catch (error) {
    chrome.runtime.sendMessage({
      type: MSG.PDF_FETCH_RESULT,
      success: false,
      patentId,
      error: error.message,
    });
  }
}

async function handleFetchUspto(patentId) {
  try {
    const workerUrl = `${DEFAULT_WORKER_URL}?patent=${encodeURIComponent(patentId)}`;
    const blob = await pipeline.fetchBlobWithRetry(workerUrl, {
      headers: { 'Authorization': `Bearer ${PROXY_TOKEN}` },
    });
    await pipeline.storePdfBlob(patentId, blob);
    chrome.runtime.sendMessage({
      type: MSG.USPTO_FETCH_RESULT,
      success: true,
      patentId,
    });
  } catch (error) {
    chrome.runtime.sendMessage({
      type: MSG.USPTO_FETCH_RESULT,
      success: false,
      patentId,
      error: error.message,
    });
  }
}

async function handleParsePdf(patentId) {
  const record = await pipeline.readRecord(patentId);
  if (!record || !record.pdf) {
    chrome.runtime.sendMessage({
      type: MSG.PARSE_RESULT,
      success: false,
      patentId,
      error: `No PDF found in IndexedDB for ${patentId}`,
    });
    return;
  }

  const result = await pipeline.parseBlob(patentId, record.pdf);
  chrome.runtime.sendMessage({
    type: MSG.PARSE_RESULT,
    patentId,
    ...result,
  });
}

async function handleLookupPosition(selectedText, patentId, tabId, contextBefore, contextAfter) {
  try {
    const res = await pipeline.lookupPosition(selectedText, patentId, contextBefore, contextAfter);
    if (res.status === 'ok') {
      chrome.runtime.sendMessage({
        type: MSG.CITATION_RESULT,
        tabId,
        success: true,
        citation: res.citation,
        confidence: res.confidence,
        claimNumber: res.claimNumber,
        contextLines: res.contextLines,
        startEntry: res.startEntry,
        endEntry: res.endEntry,
      });
    } else {
      chrome.runtime.sendMessage({
        type: MSG.CITATION_RESULT,
        tabId,
        success: false,
        error: res.status,
      });
    }
  } catch (error) {
    console.error('[Offscreen] Lookup error:', error);
    chrome.runtime.sendMessage({
      type: MSG.CITATION_RESULT,
      tabId,
      success: false,
      error: error.message,
    });
  }
}

async function handleReverseLookup(query, patentId, tabId) {
  try {
    const res = await pipeline.reverseLookup(query, patentId);
    chrome.runtime.sendMessage({
      type: EXT_MSG.REVERSE_LOOKUP_RESULT,
      tabId,
      ...res,
    });
  } catch (error) {
    console.error('[Offscreen] Reverse lookup error:', error);
    chrome.runtime.sendMessage({
      type: EXT_MSG.REVERSE_LOOKUP_RESULT,
      tabId,
      success: false,
      error: error.message,
    });
  }
}
