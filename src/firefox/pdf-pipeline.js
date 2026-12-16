import { CACHE_VERSION, validateCachePayload } from '../shared/cache-schema.js';
/**
 * PDF pipeline adapter for the Firefox Patent Citation Tool extension.
 *
 * Thin wrapper delegating directly to src/shared/patent-pipeline.js so Firefox
 * and Chrome run one canonical implementation without offscreen message hops.
 */

import { configurePdfWorker, extractTextFromPdf } from '../shared/pdf-parser.js';
import { createPatentPipeline, DEFAULT_WORKER_URL } from '../shared/patent-pipeline.js';

configurePdfWorker(chrome.runtime.getURL('lib/pdf.worker.mjs'));

// Token injected at build time by esbuild define (SEC-02). Never a literal.
const PROXY_TOKEN = __PROXY_TOKEN__;

const pipeline = createPatentPipeline({
  proxyToken: PROXY_TOKEN,
  workerUrl: DEFAULT_WORKER_URL,
  logPrefix: '[Firefox]',
  extractText: extractTextFromPdf,
});

/**
 * Check Cloudflare KV cache for a pre-parsed position map.
 */
export async function checkServerCache(patentId, pdfUrl) {
  console.log(`[Firefox] Checking cache for ${patentId}`);
  const cached = await pipeline.checkServerCache(patentId);

  if (cached && validateCachePayload(cached, CACHE_VERSION) && cached.entries && cached.meta) {
    console.log(`[Firefox] Cache HIT for ${patentId} — ${cached.entries.length} entries`);
    await pipeline.storePositionMap(patentId, cached.entries, cached.meta);
    return {
      hit: true,
      lineCount: cached.meta.totalLines,
      columnCount: cached.meta.totalColumns,
    };
  }

  console.log(`[Firefox] Cache MISS for ${patentId}`);
  return { hit: false, pdfUrl };
}

/**
 * Fetch a patent PDF from Google Patents storage, parse it, and store the position map.
 */
export async function fetchAndParsePdf(patentId, pdfUrl) {
  return pipeline.fetchGoogleAndParse(patentId, pdfUrl);
}

/**
 * Fetch a patent PDF from the Cloudflare Worker proxy, parse it, and store the position map.
 */
export async function fetchUsptoAndParse(patentId) {
  return pipeline.fetchUsptoAndParse(patentId);
}

/**
 * Look up selected text in the stored PositionMap.
 */
export async function lookupPosition(selectedText, patentId, contextBefore = '', contextAfter = '') {
  try {
    const res = await pipeline.lookupPosition(selectedText, patentId, contextBefore, contextAfter);
    if (res.status !== 'ok') return null;
    return res;
  } catch (error) {
    console.error('[Firefox] Lookup error:', error);
    return null;
  }
}

/**
 * Resolve a reverse citation query ("5:12-14", "Col. 5, ll. 12-14") against the PositionMap.
 */
export async function reverseLookup(query, patentId) {
  try {
    return await pipeline.reverseLookup(query, patentId);
  } catch (error) {
    console.error('[Firefox] Reverse lookup error:', error);
    return { success: false, error: error.message };
  }
}
