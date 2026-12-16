/**
 * Unified patent PDF fetch, cache, IndexedDB storage, parsing, forward lookup,
 * and reverse lookup pipeline.
 *
 * Shared by Chrome (src/offscreen/offscreen.js) and Firefox (src/firefox/pdf-pipeline.js)
 * so both browsers run one canonical implementation with zero logic drift.
 */

import { CACHE_VERSION, validateCachePayload } from './cache-schema.js';
import { buildPositionMap } from './position-map-builder.js';
import {
  matchAndCite,
  createSearchIndex,
  annotateClaimNumbers,
  getContextLines,
} from './matching.js';
import { parseCitationQuery, resolveReverseCitation } from './reverse-lookup.js';

export const DEFAULT_WORKER_URL = 'https://pct.tonyrowles.com';
const MAX_MEM_CACHE = 10;
const MAX_IDB_RECORDS = 50;

/**
 * Create a self-contained patent pipeline instance.
 *
 * @param {object} config
 * @param {string} config.proxyToken - Build-time injected bearer token.
 * @param {string} [config.workerUrl=DEFAULT_WORKER_URL]
 * @param {string} [config.logPrefix='[Pipeline]']
 * @param {() => Promise<{ cacheVersion: string, testMode: boolean }>} [config.getOverrides]
 */
export function createPatentPipeline({
  proxyToken,
  workerUrl = DEFAULT_WORKER_URL,
  logPrefix = '[Pipeline]',
  getOverrides = null,
  extractText = null,
}) {
  let idbAvailable = true;
  /** Bounded LRU cache: patentId -> { positionMap, positionMapMeta, claimByIdx } */
  const memCache = new Map();

  function setMemCache(patentId, positionMap, positionMapMeta) {
    if (memCache.has(patentId)) {
      memCache.delete(patentId);
    } else if (memCache.size >= MAX_MEM_CACHE) {
      const oldestKey = memCache.keys().next().value;
      memCache.delete(oldestKey);
    }
    // Pre-warm the SearchIndex and claim-number map once per loaded patent
    createSearchIndex(positionMap);
    const claimByIdx = annotateClaimNumbers(positionMap);
    memCache.set(patentId, { positionMap, positionMapMeta, claimByIdx });
  }

  function getMemCache(patentId) {
    if (!memCache.has(patentId)) return null;
    const entry = memCache.get(patentId);
    memCache.delete(patentId);
    memCache.set(patentId, entry);
    return entry;
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('patent-cite-tool', 2);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (event.oldVersion < 2 && db.objectStoreNames.contains('pdfs')) {
          db.deleteObjectStore('pdfs');
        }
        if (!db.objectStoreNames.contains('pdfs')) {
          db.createObjectStore('pdfs', { keyPath: 'patentId' });
        }
      };

      request.onsuccess = (event) => resolve(event.target.result);
      request.onerror = (event) => reject(new Error(`IndexedDB open failed: ${event.target.error}`));
    });
  }

  function degradeIdb(err) {
    idbAvailable = false;
    console.warn(`${logPrefix} IndexedDB unavailable, using in-memory cache:`, err?.message || err);
  }

  async function pruneIndexedDB() {
    if (!idbAvailable) return;
    try {
      const db = await openDb();
      await new Promise((resolve) => {
        const tx = db.transaction('pdfs', 'readwrite');
        const store = tx.objectStore('pdfs');
        const req = store.getAll();
        req.onsuccess = () => {
          const records = req.result || [];
          if (records.length > MAX_IDB_RECORDS) {
            records.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
            for (const rec of records.slice(0, records.length - MAX_IDB_RECORDS)) {
              store.delete(rec.patentId);
            }
          }
        };
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); resolve(); };
      });
    } catch {
      // Best-effort housekeeping
    }
  }

  async function storeRecord(record, { throwOnError = false } = {}) {
    if (!idbAvailable) {
      if (throwOnError) throw new Error('IndexedDB unavailable');
      return;
    }
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('pdfs', 'readwrite');
        const store = tx.objectStore('pdfs');
        store.put(record);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = (event) => {
          db.close();
          const err = event.target.error;
          if (!throwOnError && err && (err.name === 'InvalidStateError' || err.name === 'UnknownError')) {
            degradeIdb(err);
            resolve();
          } else {
            reject(new Error(`IndexedDB write failed: ${err}`));
          }
        };
        tx.onabort = () => {
          db.close();
          reject(new Error('IndexedDB write aborted'));
        };
      });
    } catch (err) {
      if (throwOnError) throw err;
      if (err?.name === 'InvalidStateError' || err?.name === 'UnknownError') {
        degradeIdb(err);
      } else {
        console.warn(`${logPrefix} IndexedDB store error:`, err?.message || err);
      }
    }
  }

  async function readRecord(patentId) {
    if (!idbAvailable) return null;
    try {
      const db = await openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('pdfs', 'readonly');
        const store = tx.objectStore('pdfs');
        const request = store.get(patentId);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = (event) => reject(new Error(`IndexedDB read: ${event.target.error}`));
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
        tx.onabort = () => db.close();
      });
    } catch (err) {
      console.warn(`${logPrefix} IndexedDB read error:`, err?.message || err);
      return null;
    }
  }

  async function storePositionMap(patentId, positionMap, positionMapMeta, { throwOnError = false } = {}) {
    setMemCache(patentId, positionMap, positionMapMeta);
    await storeRecord({
      patentId,
      pdf: null,
      timestamp: Date.now(),
      positionMap,
      positionMapMeta,
    }, { throwOnError });
    pruneIndexedDB().catch(() => {});
  }

  async function readPositionMapEntry(patentId) {
    const cached = getMemCache(patentId);
    if (cached) return cached;

    const record = await readRecord(patentId);
    if (!record || !record.positionMap || record.positionMap.length === 0) {
      return null;
    }
    setMemCache(patentId, record.positionMap, record.positionMapMeta);
    return getMemCache(patentId);
  }

  async function fetchBlobWithRetry(url, fetchOptions = {}, retries = 1) {
    try {
      const response = await fetch(url, fetchOptions);
      if (!response.ok) {
        const errorText = await response.text().catch(() => `HTTP ${response.status}`);
        const err = new Error(errorText || `HTTP ${response.status}: ${response.statusText}`);
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          err.noRetry = true;
        }
        throw err;
      }
      return await response.blob();
    } catch (err) {
      if (retries > 0 && !err.noRetry) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return fetchBlobWithRetry(url, fetchOptions, retries - 1);
      }
      throw err;
    }
  }

  async function checkServerCache(patentId) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);

    try {
      const overrides = getOverrides ? await getOverrides() : null;
      const cacheVersion = overrides?.cacheVersion || CACHE_VERSION;
      const url = `${workerUrl}/cache?patent=${encodeURIComponent(patentId)}&v=${cacheVersion}`;
      const response = await fetch(url, {
        headers: { 'Authorization': `Bearer ${proxyToken}` },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (!response.ok) return null;
      const cached = await response.json();
      return validateCachePayload(cached) ? cached : null;
    } catch (err) {
      clearTimeout(timeoutId);
      console.warn(`${logPrefix} Cache check failed:`, err?.message || err);
      return null;
    }
  }

  async function parseBlob(patentId, blob) {
    try {
      if (typeof extractText !== 'function') {
        throw new Error('extractText parser function is required');
      }
      const arrayBuffer = await blob.arrayBuffer();
      const pageResults = await extractText(arrayBuffer);
      const positionMap = buildPositionMap(pageResults);

      if (positionMap.length === 0) {
        const totalItems = pageResults.reduce((sum, p) => sum + p.items.length, 0);
        if (totalItems > 0) {
          console.warn(`${logPrefix} Patent has ${totalItems} text items but no two-column pages detected`);
        }
      }

      const positionMapMeta = {
        totalLines: positionMap.length,
        totalColumns: positionMap.length > 0 ? positionMap[positionMap.length - 1].column : 0,
        hasClaimsSection: positionMap.some(e => e.section === 'claims'),
        builtAt: Date.now(),
      };

      await storePositionMap(patentId, positionMap, positionMapMeta);

      return {
        success: true,
        pageCount: pageResults.length,
        lineCount: positionMap.length,
        columnCount: positionMapMeta.totalColumns,
      };
    } catch (error) {
      if (error.message === 'NO_TEXT_LAYER') {
        return { success: false, error: 'no-text-layer' };
      }
      console.error(`${logPrefix} PDF parse error for ${patentId}:`, error);
      return { success: false, error: error.message };
    }
  }

  async function lookupPosition(selectedText, patentId, contextBefore = '', contextAfter = '') {
    const entry = await readPositionMapEntry(patentId);
    if (!entry || !entry.positionMap || entry.positionMap.length === 0) {
      return { status: 'no-position-map' };
    }

    const pm = entry.positionMap;
    const result = matchAndCite(selectedText, pm, contextBefore, contextAfter);
    if (!result) {
      return { status: 'no-match' };
    }

    const startIdx = pm.indexOf(result.startEntry);
    const claimNumber = startIdx >= 0 ? (entry.claimByIdx.get(startIdx) ?? null) : null;
    const contextLines = getContextLines(pm, result.startEntry, result.endEntry, 2);

    return {
      status: 'ok',
      citation: result.citation,
      confidence: result.confidence,
      claimNumber,
      contextLines,
      startEntry: {
        column: result.startEntry.column,
        lineNumber: result.startEntry.lineNumber,
        page: result.startEntry.page,
        section: result.startEntry.section,
      },
      endEntry: {
        column: result.endEntry.column,
        lineNumber: result.endEntry.lineNumber,
        page: result.endEntry.page,
        section: result.endEntry.section,
      },
    };
  }

  async function reverseLookup(query, patentId) {
    const parsed = parseCitationQuery(query);
    if (!parsed) {
      return { success: false, error: 'invalid-citation-query' };
    }
    if (parsed.type === 'paragraph') {
      return { success: true, parsed };
    }

    const entry = await readPositionMapEntry(patentId);
    if (!entry || !entry.positionMap || entry.positionMap.length === 0) {
      return { success: false, error: 'no-position-map' };
    }

    const resolved = resolveReverseCitation(parsed, entry.positionMap, 2);
    if (!resolved.found) {
      return { success: false, error: 'citation-out-of-range' };
    }

    return {
      success: true,
      parsed,
      targetText: resolved.targetText,
      contextLines: resolved.contextLines,
      startEntry: {
        column: resolved.startEntry.column,
        lineNumber: resolved.startEntry.lineNumber,
        page: resolved.startEntry.page,
        section: resolved.startEntry.section,
      },
      endEntry: {
        column: resolved.endEntry.column,
        lineNumber: resolved.endEntry.lineNumber,
        page: resolved.endEntry.page,
        section: resolved.endEntry.section,
      },
    };
  }

  return {
    checkServerCache,
    fetchBlobWithRetry,
    storePdfBlob: (patentId, blob) =>
      storeRecord({ patentId, pdf: blob, timestamp: Date.now() }, { throwOnError: true }),
    readRecord,
    storePositionMap,
    readPositionMapEntry,
    parseBlob,
    lookupPosition,
    reverseLookup,
    fetchGoogleAndParse: async (patentId, pdfUrl) => {
      let blob;
      try {
        blob = await fetchBlobWithRetry(pdfUrl, {});
      } catch (err) {
        return { success: false, error: err.message };
      }
      return parseBlob(patentId, blob);
    },
    fetchUsptoAndParse: async (patentId) => {
      const url = `${workerUrl}?patent=${encodeURIComponent(patentId)}`;
      let blob;
      try {
        blob = await fetchBlobWithRetry(url, {
          headers: { 'Authorization': `Bearer ${proxyToken}` },
        });
      } catch (err) {
        return { success: false, error: err.message };
      }
      return parseBlob(patentId, blob);
    },
  };
}
