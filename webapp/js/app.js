import { CACHE_VERSION, validateCachePayload } from '../../src/shared/cache-schema.js';
/**
 * app.js — Orchestration pipeline and UI state machine for the Patent Citation Webapp.
 *
 * Features:
 *   - Granted US patents (cache-first + Worker /webapp/pdf + client-side PDF.js)
 *   - Published applications & EP/WO publications (Worker /webapp/paragraphs + paragraph matcher)
 *   - 100% client-side local PDF drag-and-drop (zero network upload)
 *   - Bidirectional mode: Forward ("Passage → Citation") & Reverse ("Citation → Text")
 *   - Unified citation formats (short, long, bluebook, inventor, ptab, custom + Quote copy)
 *   - Inline line-numbered Verify preview + Claim N badges
 *   - Claim-chart export (Copy All, Markdown table, TSV)
 */

import {
  normalizePatentInput,
  isParagraphPublication,
  formatCitationLong,
  applyPrefix,
} from './normalizer.js';

import { configurePdfWorker, extractTextFromPdf } from '../../src/shared/pdf-parser.js';
import { buildPositionMap } from '../../src/shared/position-map-builder.js';
import {
  matchAndCite,
  formatCitation,
  annotateClaimNumbers,
  getContextLines,
} from '../../src/shared/matching.js';
import {
  formatStyledCitation,
  formatQuoteWithCitation,
} from '../../src/shared/citation-formatter.js';
import { parseCitationQuery, resolveReverseCitation } from '../../src/shared/reverse-lookup.js';
import { matchParagraphText, formatParagraphCitation } from '../../src/shared/paragraph-matcher.js';
import { exportBasketMarkdown, exportBasketTsv } from '../../src/shared/citation-basket.js';
import { extractInventorSurname } from '../../src/content/patent-info.js';
import { PATENT_TYPE } from '../../src/shared/constants.js';

configurePdfWorker('/lib/pdf.worker.mjs');

const WORKER_URL = 'https://pct.tonyrowles.com';
const MAX_MEM_CACHE = 5;

// ---------------------------------------------------------------------------
// Module-level state
// ---------------------------------------------------------------------------

/** Bounded LRU cache: patentId -> { type: 'grant', positionMap, claimByIdx } | { type: 'app', paragraphs, inventor } */
const docCache = new Map();

function getCachedDoc(id) {
  if (!docCache.has(id)) return null;
  const entry = docCache.get(id);
  docCache.delete(id);
  docCache.set(id, entry);
  return entry;
}

function setCachedDoc(id, entry) {
  if (docCache.has(id)) {
    docCache.delete(id);
  } else if (docCache.size >= MAX_MEM_CACHE) {
    docCache.delete(docCache.keys().next().value);
  }
  docCache.set(id, entry);
}

/** Local drag-and-drop PDF state (parsed entirely in-browser). */
let localPdfState = null; // { fileName, labelId, positionMap, claimByIdx } | null

/** Active mode: 'forward' | 'reverse' */
let activeMode = 'forward';

let runSequence = 0;
const copyResetTimers = new WeakMap();

let lastRun = { normalizedId: null, passages: [], reverseQuery: '' };
let lastResults = [];
let lastNormalizedId = '';
let lastInventor = null;
let lastPatentType = PATENT_TYPE.GRANT;

// ---------------------------------------------------------------------------
// DOM references
// ---------------------------------------------------------------------------

let modeForwardBtn;
let modeReverseBtn;
let patentInput;
let patentFieldError;
let pdfDropzone;
let pdfFileInput;
let pdfDropzoneActive;
let pdfFileLabel;
let pdfClearBtn;
let passagesSection;
let reverseSection;
let reverseQueryInput;
let passageRows;
let addPassageBtn;
let citeBtn;
let resultsArea;
let exportToolbar;
let copyAllBtn;
let copyAllAnnounce;
let exportMdBtn;
let exportTsvBtn;
let citationFormatSelect;
let customTemplateInput;
let exhibitNumberInput;
let includePrefixCheckbox;
let includeClaimCheckbox;

// ---------------------------------------------------------------------------
// Preferences (safe when localStorage is unavailable)
// ---------------------------------------------------------------------------

function loadPrefs() {
  try {
    return {
      format: localStorage.getItem('citation-format') || 'short',
      prefix: localStorage.getItem('include-patent-number') === 'true',
      customTemplate: localStorage.getItem('custom-template') || '',
      exhibitNumber: localStorage.getItem('exhibit-number') || '',
      includeClaim: localStorage.getItem('include-claim-number') === 'true',
    };
  } catch {
    return { format: 'short', prefix: false, customTemplate: '', exhibitNumber: '', includeClaim: false };
  }
}

function savePrefs(prefs) {
  try {
    localStorage.setItem('citation-format', prefs.format);
    localStorage.setItem('include-patent-number', String(prefs.prefix));
    localStorage.setItem('custom-template', prefs.customTemplate || '');
    localStorage.setItem('exhibit-number', prefs.exhibitNumber || '');
    localStorage.setItem('include-claim-number', String(Boolean(prefs.includeClaim)));
  } catch {
    // Private browsing or blocked storage
  }
}

function applyPrefsToControls(prefs) {
  if (citationFormatSelect) citationFormatSelect.value = prefs.format;
  if (includePrefixCheckbox) includePrefixCheckbox.checked = prefs.prefix;
  if (customTemplateInput) {
    customTemplateInput.value = prefs.customTemplate;
    customTemplateInput.style.display = prefs.format === 'custom' ? 'block' : 'none';
  }
  if (exhibitNumberInput) {
    exhibitNumberInput.value = prefs.exhibitNumber;
    exhibitNumberInput.style.display = (prefs.format === 'ptab' || prefs.format === 'custom') ? 'block' : 'none';
  }
  if (includeClaimCheckbox) includeClaimCheckbox.checked = prefs.includeClaim;
}

// ---------------------------------------------------------------------------
// Citation formatting
// ---------------------------------------------------------------------------

function formatCitationFor(result, normalizedId) {
  const prefs = loadPrefs();
  // Preserve exact legacy short/long webapp prefix convention ("US10123456B2 4:15-22")
  if (prefs.format === 'short' || prefs.format === 'long') {
    const claimPrefix = prefs.includeClaim && result.claimNumber ? `Claim ${result.claimNumber}, ` : '';
    const raw = result.kind === 'paragraph'
      ? result.citation
      : prefs.format === 'long'
        ? formatCitationLong(result.startEntry, result.endEntry)
        : formatCitation(result.startEntry, result.endEntry);
    return applyPrefix(`${claimPrefix}${raw}`, normalizedId, prefs.prefix && Boolean(normalizedId));
  }

  return formatStyledCitation({
    rawCitation: result.citation || '',
    startEntry: result.startEntry || null,
    endEntry: result.endEntry || null,
    patentId: normalizedId,
    patentType: result.kind === 'paragraph' ? PATENT_TYPE.APPLICATION : PATENT_TYPE.GRANT,
    inventor: lastInventor,
    claimNumber: result.claimNumber ?? null,
    quote: result.passage || '',
    options: {
      citationFormat: prefs.format,
      includePatentNumber: prefs.prefix,
      customTemplate: prefs.customTemplate,
      exhibitNumber: prefs.exhibitNumber,
      includeClaimNumber: prefs.includeClaim,
    },
  });
}

// ---------------------------------------------------------------------------
// Stage / loading state & HTML utils
// ---------------------------------------------------------------------------

function setStage(_stateId, text) {
  citeBtn.disabled = true;
  resultsArea.innerHTML = `<div role="status" aria-live="polite" class="status status-fetching">${escapeHtml(text)}</div>`;
}

function clearStage() {
  citeBtn.disabled = false;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const SVG_CLIPBOARD =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg">' +
  '<rect x="5" y="3" width="8" height="10" rx="1.5" stroke="currentColor" stroke-width="1.5"/>' +
  '<path d="M5 5H4a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  '</svg>';

async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(textarea);
  if (!ok) throw new Error('Clipboard copy failed');
}

function flashButton(btn, label, restoreHtml) {
  const prev = copyResetTimers.get(btn);
  if (prev !== undefined) clearTimeout(prev);
  btn.textContent = label;
  const timer = setTimeout(() => {
    btn.innerHTML = restoreHtml;
    copyResetTimers.delete(btn);
  }, 2000);
  copyResetTimers.set(btn, timer);
}

function chipClassFor(confidence) {
  if (confidence >= 0.95) return 'chip-green';
  if (confidence >= 0.80) return 'chip-yellow';
  return 'chip-red';
}

function chipLabelFor(confidence) {
  if (confidence >= 0.95) return 'High confidence';
  if (confidence >= 0.80) return 'Medium confidence';
  return 'Low confidence';
}

// ---------------------------------------------------------------------------
// Verify preview builder (shared by forward results and reverse lookup)
// ---------------------------------------------------------------------------

function buildVerifyHtml(contextLines, contextParagraphs, isOpen) {
  if (Array.isArray(contextLines) && contextLines.length > 0) {
    let lastCol = null;
    const parts = [];
    for (const line of contextLines) {
      if (line.column !== lastCol) {
        parts.push(`<div class="verify-col-header">Col. ${escapeHtml(line.column)}</div>`);
        lastCol = line.column;
      }
      parts.push(
        `<div class="verify-line${line.isMatch ? ' matched' : ''}">` +
        `<span class="verify-ln">${escapeHtml(line.lineNumber)}</span>` +
        `<span class="verify-text">${escapeHtml(line.text)}</span>` +
        `</div>`
      );
    }
    return `<div class="verify-panel${isOpen ? ' open' : ''}">${parts.join('')}</div>`;
  }
  if (Array.isArray(contextParagraphs) && contextParagraphs.length > 0) {
    const parts = contextParagraphs.map(p =>
      `<div class="verify-line${p.isMatch ? ' matched' : ''}">` +
      `<span class="verify-ln">[${escapeHtml(p.paraNum)}]</span>` +
      `<span class="verify-text">${escapeHtml(p.text.slice(0, 320))}${p.text.length > 320 ? '…' : ''}</span>` +
      `</div>`
    );
    return `<div class="verify-panel${isOpen ? ' open' : ''}">${parts.join('')}</div>`;
  }
  return '';
}

// ---------------------------------------------------------------------------
// Forward results rendering
// ---------------------------------------------------------------------------

function renderResults(results, normalizedId, inventor = null, patentType = PATENT_TYPE.GRANT) {
  clearStage();
  lastResults = results;
  lastNormalizedId = normalizedId;
  lastInventor = inventor;
  lastPatentType = patentType;
  _renderResultsFromStore();
}

function _renderResultsFromStore() {
  if (lastResults.length === 0) {
    resultsArea.innerHTML = '';
    if (exportToolbar) exportToolbar.style.display = 'none';
    copyAllBtn.style.display = 'none';
    return;
  }

  const isBatch = lastResults.length >= 2;
  const fragment = lastResults.map((r, i) =>
    r === null
      ? buildNoMatchRow(isBatch ? i + 1 : null)
      : buildResultRow(r, lastNormalizedId, isBatch ? i + 1 : null, i)
  );

  resultsArea.innerHTML = fragment.join('');

  lastResults.forEach((r, i) => {
    if (r === null) return;
    const copyBtn = resultsArea.querySelector(`[data-copy-index="${i}"]`);
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const citation = formatCitationFor(r, lastNormalizedId);
        try {
          await copyToClipboard(citation);
          const announce = copyBtn.parentElement.querySelector('.sr-only[aria-live]');
          if (announce) announce.textContent = 'Copied to clipboard';
          flashButton(copyBtn, 'Copied!', SVG_CLIPBOARD + ' Copy');
        } catch {
          // Ignore clipboard error
        }
      });
    }

    const quoteBtn = resultsArea.querySelector(`[data-quote-index="${i}"]`);
    if (quoteBtn) {
      quoteBtn.addEventListener('click', async () => {
        const citation = formatCitationFor(r, lastNormalizedId);
        const formatted = formatQuoteWithCitation(r.passage || '', citation);
        try {
          await copyToClipboard(formatted);
          flashButton(quoteBtn, 'Copied!', 'Copy w/ Quote');
        } catch {
          // Ignore clipboard error
        }
      });
    }

    const verifyBtn = resultsArea.querySelector(`[data-verify-index="${i}"]`);
    if (verifyBtn) {
      verifyBtn.addEventListener('click', () => {
        const rowEl = verifyBtn.closest('.result-row');
        const panel = rowEl?.querySelector('.verify-panel');
        if (!panel) return;
        const nowOpen = panel.classList.toggle('open');
        verifyBtn.setAttribute('aria-expanded', String(nowOpen));
      });
    }
  });

  const nonNullResults = lastResults.filter(r => r !== null);
  if (nonNullResults.length >= 1) {
    if (exportToolbar) exportToolbar.style.display = 'flex';
    copyAllBtn.style.display = isBatch ? 'inline-flex' : 'none';
  } else {
    if (exportToolbar) exportToolbar.style.display = 'none';
    copyAllBtn.style.display = 'none';
  }
}

function buildResultRow(r, normalizedId, passageIndex, idx) {
  const citation = formatCitationFor(r, normalizedId);
  const chipClass = chipClassFor(r.confidence);
  const chipLabel = chipLabelFor(r.confidence);

  const passageLabelHtml = passageIndex !== null
    ? `<span class="passage-label">Passage ${passageIndex}:</span>`
    : '';
  const claimHtml = r.claimNumber
    ? `<span class="claim-badge">Claim ${escapeHtml(r.claimNumber)}</span>`
    : '';
  const hasVerify = (r.contextLines?.length > 0) || (r.contextParagraphs?.length > 0);
  const autoOpen = r.confidence < 0.95;
  const verifyBtnHtml = hasVerify
    ? `<button type="button" class="copy-btn" data-verify-index="${idx}" aria-expanded="${autoOpen}">Verify lines</button>`
    : '';
  const verifyPanelHtml = hasVerify
    ? buildVerifyHtml(r.contextLines, r.contextParagraphs, autoOpen)
    : '';
  const ariaLabel = passageIndex !== null
    ? `Copy citation for passage ${passageIndex}`
    : 'Copy citation';

  return `
<div class="result-row">
  ${passageLabelHtml}
  <output class="citation-text">${escapeHtml(citation)}</output>
  <div class="result-row-footer">
    <span class="confidence-chip ${chipClass}">${escapeHtml(chipLabel)}</span>
    ${claimHtml}
    <button type="button" class="copy-btn" data-copy-index="${idx}" aria-label="${escapeHtml(ariaLabel)}">
      ${SVG_CLIPBOARD} Copy
    </button>
    <button type="button" class="copy-btn" data-quote-index="${idx}">Copy w/ Quote</button>
    ${verifyBtnHtml}
    <span class="sr-only" aria-live="polite"></span>
  </div>
  ${verifyPanelHtml}
</div>`.trim();
}

function buildNoMatchRow(passageIndex) {
  const passageLabelHtml = passageIndex !== null
    ? `<span class="passage-label">Passage ${passageIndex}:</span>`
    : '';
  return `
<div class="result-row">
  ${passageLabelHtml}
  <div role="alert" class="status status-unavailable">
    <div>Passage not found in this patent</div>
    <div class="error-detail">The passage text could not be matched to a specific column and line. Try a shorter or more distinctive excerpt.</div>
  </div>
</div>`.trim();
}

function renderReverseResult({ query, targetText, contextLines, contextParagraphs }) {
  clearStage();
  lastResults = [];
  if (exportToolbar) exportToolbar.style.display = 'none';
  copyAllBtn.style.display = 'none';

  const verifyHtml = buildVerifyHtml(contextLines, contextParagraphs, true);
  resultsArea.innerHTML = `
<div class="result-row">
  <span class="passage-label">Passage at ${escapeHtml(query)}:</span>
  <div style="font-size:13px;color:#0f172a;margin:4px 0 8px;line-height:1.5;">${escapeHtml(targetText)}</div>
  <div class="result-row-footer">
    <button type="button" class="copy-btn" id="rev-copy-text-btn">${SVG_CLIPBOARD} Copy passage</button>
    <button type="button" class="copy-btn" id="rev-copy-quote-btn">Copy w/ Citation</button>
  </div>
  ${verifyHtml}
</div>`.trim();

  const copyTextBtn = resultsArea.querySelector('#rev-copy-text-btn');
  if (copyTextBtn) {
    copyTextBtn.addEventListener('click', async () => {
      await copyToClipboard(targetText).catch(() => {});
      flashButton(copyTextBtn, 'Copied!', SVG_CLIPBOARD + ' Copy passage');
    });
  }
  const copyQuoteBtn = resultsArea.querySelector('#rev-copy-quote-btn');
  if (copyQuoteBtn) {
    copyQuoteBtn.addEventListener('click', async () => {
      await copyToClipboard(formatQuoteWithCitation(targetText, query)).catch(() => {});
      flashButton(copyQuoteBtn, 'Copied!', 'Copy w/ Citation');
    });
  }
}

function renderError(kind, customDetail = null) {
  clearStage();
  lastResults = [];

  const heading =
    kind === 'network' ? 'Could not retrieve patent'
      : kind === 'reverse-invalid' ? 'Unrecognized citation format'
      : kind === 'reverse-missing' ? 'Citation not found in document'
      : 'Could not parse patent PDF';
  const detail = customDetail || (
    kind === 'network'
      ? 'Check your connection and try again.'
      : kind === 'reverse-invalid'
        ? 'Try formats like "5:12-14", "Col. 5, ll. 12–14", "3:60-4:5", or "[0045]".'
        : kind === 'reverse-missing'
          ? 'That column/line or paragraph number does not appear in this patent.'
          : 'The PDF for this patent could not be read. Try again, or check that the patent number is correct.'
  );

  const retryHtml = (kind === 'network' || kind === 'parse')
    ? '<button type="button" class="retry-btn">Try again</button>'
    : '';

  resultsArea.innerHTML = `
<div role="alert" class="status status-error">
  <div>${escapeHtml(heading)}</div>
  <div class="error-detail">${escapeHtml(detail)}</div>
  ${retryHtml}
</div>`.trim();

  const retryBtn = resultsArea.querySelector('.retry-btn');
  if (retryBtn) {
    retryBtn.focus();
    retryBtn.addEventListener('click', () => handleSubmit());
  }

  if (exportToolbar) exportToolbar.style.display = 'none';
  copyAllBtn.style.display = 'none';
}

// ---------------------------------------------------------------------------
// Worker API helpers (no auth headers — Origin header only, SEC-03)
// ---------------------------------------------------------------------------

async function checkCache(patentId) {
  try {
    const res = await fetch(
      `${WORKER_URL}/cache?patent=${encodeURIComponent(patentId)}&v=${CACHE_VERSION}`,
      { signal: AbortSignal.timeout(3000) }
    );
    if (!res.ok) return null;
    const cached = await res.json();
    return validateCachePayload(cached) ? cached : null;
  } catch {
    return null;
  }
}

async function fetchPdf(patentId) {
  const res = await fetch(`${WORKER_URL}/webapp/pdf?patent=${encodeURIComponent(patentId)}`);
  if (!res.ok) throw new Error(`fetch-failed:${res.status}`);
  return await res.arrayBuffer();
}

async function fetchAppParagraphs(patentId) {
  const res = await fetch(`${WORKER_URL}/webapp/paragraphs?patent=${encodeURIComponent(patentId)}`);
  if (!res.ok) throw new Error(`paragraphs-failed:${res.status}`);
  return await res.json();
}

// ---------------------------------------------------------------------------
// Document loader (local PDF, published-app paragraphs, or grant PDF)
// ---------------------------------------------------------------------------

async function loadDocument(normalizedId, seq) {
  // 1. Local PDF (100% client-side)
  if (localPdfState) {
    return {
      type: 'grant',
      positionMap: localPdfState.positionMap,
      claimByIdx: localPdfState.claimByIdx,
      inventor: null,
    };
  }

  // 2. In-memory LRU cache
  const cachedDoc = getCachedDoc(normalizedId);
  if (cachedDoc) return cachedDoc;

  // 3. Published application / EP / WO -> paragraph map via Worker
  if (isParagraphPublication(normalizedId)) {
    setStage('loading-fetch', 'Loading publication paragraphs…');
    const data = await fetchAppParagraphs(normalizedId);
    if (seq !== runSequence) return null;
    const doc = {
      type: 'app',
      paragraphs: Array.isArray(data.paragraphs) ? data.paragraphs : [],
      inventor: extractInventorSurname(data.inventorFull || ''),
    };
    if (doc.paragraphs.length > 0) setCachedDoc(normalizedId, doc);
    return doc;
  }

  // 4. Granted US patent -> cache-first, then Worker /webapp/pdf + local PDF.js
  setStage('loading-cache', 'Loading from cache…');
  const cached = await checkCache(normalizedId);
  if (seq !== runSequence) return null;

  let positionMap;
  if (cached) {
    positionMap = cached.entries;
  } else {
    setStage('loading-fetch', 'Fetching patent PDF…');
    const pdfBytes = await fetchPdf(normalizedId);
    if (seq !== runSequence) return null;

    setStage('loading-parse', 'Parsing PDF…');
    let pageResults;
    try {
      pageResults = await extractTextFromPdf(pdfBytes);
    } catch (parseErr) {
      const err = new Error(parseErr.message);
      err.kind = 'parse';
      throw err;
    }
    if (seq !== runSequence) return null;
    positionMap = buildPositionMap(pageResults);
  }

  const doc = {
    type: 'grant',
    positionMap,
    claimByIdx: annotateClaimNumbers(positionMap),
    inventor: null,
  };
  if (positionMap.length > 0) setCachedDoc(normalizedId, doc);
  return doc;
}

// ---------------------------------------------------------------------------
// Forward & Reverse pipelines
// ---------------------------------------------------------------------------

async function runForwardCitation(normalizedId, passages) {
  const seq = ++runSequence;
  lastRun = { normalizedId, passages, reverseQuery: '' };

  let doc;
  try {
    doc = await loadDocument(normalizedId, seq);
  } catch (err) {
    if (seq === runSequence) renderError(err.kind === 'parse' ? 'parse' : 'network');
    return;
  }
  if (!doc || seq !== runSequence) return;

  setStage('loading-match', 'Matching passage…');

  if (doc.type === 'app') {
    const results = passages.map((p) => {
      const m = matchParagraphText(p, doc.paragraphs);
      if (!m) return null;
      return {
        kind: 'paragraph',
        citation: m.citation,
        confidence: m.confidence,
        passage: p,
        contextParagraphs: m.contextParagraphs,
        claimNumber: null,
      };
    });
    renderResults(results, normalizedId, doc.inventor, PATENT_TYPE.APPLICATION);
    return;
  }

  const results = passages.map((p) => {
    const m = matchAndCite(p, doc.positionMap, '', '');
    if (!m) return null;
    const startIdx = doc.positionMap.indexOf(m.startEntry);
    const claimNumber = startIdx >= 0 ? (doc.claimByIdx.get(startIdx) ?? null) : null;
    const contextLines = getContextLines(doc.positionMap, m.startEntry, m.endEntry, 2);
    return {
      kind: 'grant',
      citation: m.citation,
      startEntry: m.startEntry,
      endEntry: m.endEntry,
      confidence: m.confidence,
      passage: p,
      claimNumber,
      contextLines,
    };
  });
  renderResults(results, normalizedId, doc.inventor, PATENT_TYPE.GRANT);
}

async function runReverseLookup(normalizedId, query) {
  const parsed = parseCitationQuery(query);
  if (!parsed) {
    renderError('reverse-invalid');
    return;
  }

  const seq = ++runSequence;
  lastRun = { normalizedId, passages: [], reverseQuery: query };

  let doc;
  try {
    doc = await loadDocument(normalizedId, seq);
  } catch (err) {
    if (seq === runSequence) renderError(err.kind === 'parse' ? 'parse' : 'network');
    return;
  }
  if (!doc || seq !== runSequence) return;

  if (doc.type === 'app' || parsed.type === 'paragraph') {
    if (doc.type !== 'app' || parsed.type !== 'paragraph') {
      renderError('reverse-missing', 'Use [XXXX] for published applications and col:line for granted patents.');
      return;
    }
    const startIdx = doc.paragraphs.findIndex(p => p.paraNum === parsed.startPara);
    if (startIdx === -1) {
      renderError('reverse-missing');
      return;
    }
    let endIdx = doc.paragraphs.findIndex(p => p.paraNum === parsed.endPara);
    if (endIdx < startIdx) endIdx = startIdx;
    const targetText = doc.paragraphs.slice(startIdx, endIdx + 1).map(p => p.text).join(' ');
    const from = Math.max(0, startIdx - 1);
    const to = Math.min(doc.paragraphs.length - 1, endIdx + 1);
    const contextParagraphs = [];
    for (let i = from; i <= to; i++) {
      contextParagraphs.push({
        paraNum: doc.paragraphs[i].paraNum,
        text: doc.paragraphs[i].text,
        isMatch: i >= startIdx && i <= endIdx,
      });
    }
    renderReverseResult({
      query: formatParagraphCitation(parsed.startPara, parsed.endPara),
      targetText,
      contextParagraphs,
    });
    return;
  }

  const resolved = resolveReverseCitation(parsed, doc.positionMap, 2);
  if (!resolved.found) {
    renderError('reverse-missing');
    return;
  }

  renderReverseResult({
    query: formatCitation(resolved.startEntry, resolved.endEntry),
    targetText: resolved.targetText,
    contextLines: resolved.contextLines,
  });
}

// ---------------------------------------------------------------------------
// Local PDF drag-and-drop handler (100% client-side)
// ---------------------------------------------------------------------------

async function handleLocalPdfFile(file) {
  if (!file) return;
  patentFieldError.hidden = true;
  setStage('loading-parse', `Parsing local PDF (${file.name})…`);
  try {
    const bytes = await file.arrayBuffer();
    const pageResults = await extractTextFromPdf(bytes);
    const positionMap = buildPositionMap(pageResults);
    if (positionMap.length === 0) {
      localPdfState = null;
      renderError('parse', 'No two-column patent text layer detected in this PDF.');
      return;
    }
    const baseName = file.name.replace(/\.pdf$/i, '');
    const inferredId = /^(?:US|EP|WO)?\d{6,11}[A-Z]?\d?$/i.test(baseName.replace(/[\s,\-]/g, ''))
      ? normalizePatentInput(baseName)
      : baseName;

    localPdfState = {
      fileName: file.name,
      labelId: inferredId,
      positionMap,
      claimByIdx: annotateClaimNumbers(positionMap),
    };
    if (patentInput && !patentInput.value.trim()) {
      patentInput.value = inferredId;
    }
    if (pdfFileLabel) {
      pdfFileLabel.textContent = `Local PDF ready: ${file.name} (${positionMap.length} lines mapped — never uploaded)`;
    }
    if (pdfDropzoneActive) pdfDropzoneActive.style.display = 'flex';
    clearStage();
    resultsArea.innerHTML = '';
  } catch {
    localPdfState = null;
    renderError('parse', 'Could not read text layer from local PDF.');
  }
}

function clearLocalPdf() {
  localPdfState = null;
  if (pdfFileInput) pdfFileInput.value = '';
  if (pdfDropzoneActive) pdfDropzoneActive.style.display = 'none';
}

// ---------------------------------------------------------------------------
// Passage row management
// ---------------------------------------------------------------------------

function getPassageCount() {
  return passageRows.querySelectorAll('.passage-row').length;
}

function collectPassages() {
  return Array.from(passageRows.querySelectorAll('textarea')).map(ta => ta.value.trim());
}

function reindexPassageRows() {
  const rows = passageRows.querySelectorAll('.passage-row');
  rows.forEach((row, i) => {
    const n = i + 1;
    row.id = `passage-row-${n}`;
    const label = row.querySelector('label');
    const textarea = row.querySelector('textarea');
    const removeBtn = row.querySelector('.remove-passage-btn');

    if (label) {
      label.textContent = `Passage ${n}`;
      label.setAttribute('for', `passage-${n}`);
    }
    if (textarea) {
      textarea.id = `passage-${n}`;
      textarea.name = `passage-${n}`;
    }
    if (removeBtn) {
      removeBtn.setAttribute('aria-label', `Remove passage ${n}`);
    }
  });
}

function addPassageRow() {
  const count = getPassageCount() + 1;
  const row = document.createElement('div');
  row.className = 'passage-row';
  row.id = `passage-row-${count}`;

  const header = document.createElement('div');
  header.className = 'passage-row-header';

  const label = document.createElement('label');
  label.className = 'field-label';
  label.setAttribute('for', `passage-${count}`);
  label.textContent = `Passage ${count}`;

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className = 'remove-passage-btn';
  removeBtn.setAttribute('aria-label', `Remove passage ${count}`);
  removeBtn.textContent = '×';
  removeBtn.addEventListener('click', () => removePassageRow(row));

  header.appendChild(label);
  header.appendChild(removeBtn);

  const textarea = document.createElement('textarea');
  textarea.id = `passage-${count}`;
  textarea.name = `passage-${count}`;
  textarea.rows = 3;
  textarea.placeholder = 'Paste the patent text you want to cite…';

  row.appendChild(header);
  row.appendChild(textarea);
  passageRows.appendChild(row);

  textarea.focus();
}

function removePassageRow(row) {
  const rows = Array.from(passageRows.querySelectorAll('.passage-row'));
  const idx = rows.indexOf(row);

  row.remove();
  reindexPassageRows();

  const remaining = passageRows.querySelectorAll('.passage-row');
  if (remaining.length === 0) {
    addPassageBtn.focus();
  } else {
    const target = remaining[Math.max(0, idx - 1)];
    const ta = target?.querySelector('textarea');
    if (ta) ta.focus();
  }
}

// ---------------------------------------------------------------------------
// Submit & export handlers
// ---------------------------------------------------------------------------

async function handleSubmit() {
  if (citeBtn.disabled) return;
  patentFieldError.hidden = true;

  const rawInput = patentInput.value.trim();
  if (!rawInput && !localPdfState) {
    resultsArea.innerHTML =
      '<div role="alert" class="status status-unavailable">Enter a patent/publication number or drop a local PDF first.</div>';
    patentInput.focus();
    return;
  }

  const normalizedId = rawInput ? normalizePatentInput(rawInput) : localPdfState.labelId;
  if (rawInput) patentInput.value = normalizedId;

  if (activeMode === 'reverse') {
    const query = (reverseQueryInput?.value || '').trim();
    if (!query) {
      resultsArea.innerHTML =
        '<div role="alert" class="status status-unavailable">Enter a citation to look up (e.g. 5:12-14 or [0045]).</div>';
      reverseQueryInput?.focus();
      return;
    }
    await runReverseLookup(normalizedId, query);
    return;
  }

  const passages = collectPassages().filter(p => p.length > 0);
  if (passages.length === 0) {
    resultsArea.innerHTML =
      '<div role="alert" class="status status-unavailable">Paste at least one passage to cite.</div>';
    passageRows.querySelector('textarea')?.focus();
    return;
  }

  await runForwardCitation(normalizedId, passages);
}

function buildExportItems() {
  return lastResults
    .filter(r => r !== null)
    .map(r => ({
      patentId: lastNormalizedId,
      inventor: lastInventor || '',
      citation: formatCitationFor(r, lastNormalizedId),
      quote: r.passage || '',
      claimNumber: r.claimNumber ?? null,
      url: /^(?:US|EP|WO)/.test(lastNormalizedId)
        ? `https://patents.google.com/patent/${lastNormalizedId}`
        : '',
    }));
}

async function handleCopyAll() {
  const items = buildExportItems();
  const text = items.map(it => it.citation).join('\n');
  try {
    await copyToClipboard(text);
    if (copyAllAnnounce) {
      copyAllAnnounce.textContent = `All ${items.length} citations copied to clipboard`;
    }
    flashButton(copyAllBtn, 'All copied!', 'Copy all citations');
  } catch {
    // Ignore clipboard error
  }
}

function handlePrefsUpdate() {
  const prefs = {
    format: citationFormatSelect?.value || 'short',
    prefix: Boolean(includePrefixCheckbox?.checked),
    customTemplate: customTemplateInput?.value || '',
    exhibitNumber: exhibitNumberInput?.value || '',
    includeClaim: Boolean(includeClaimCheckbox?.checked),
  };
  savePrefs(prefs);
  applyPrefsToControls(prefs);
  _renderResultsFromStore();
}

function switchMode(mode) {
  activeMode = mode;
  const isForward = mode === 'forward';
  if (modeForwardBtn) {
    modeForwardBtn.classList.toggle('active', isForward);
    modeForwardBtn.setAttribute('aria-selected', String(isForward));
  }
  if (modeReverseBtn) {
    modeReverseBtn.classList.toggle('active', !isForward);
    modeReverseBtn.setAttribute('aria-selected', String(!isForward));
  }
  if (passagesSection) passagesSection.hidden = !isForward;
  if (reverseSection) reverseSection.hidden = isForward;
  if (citeBtn) citeBtn.textContent = isForward ? 'Get citation' : 'Look up passage';
  if (!isForward) reverseQueryInput?.focus();
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', () => {
  modeForwardBtn = document.getElementById('mode-forward-btn');
  modeReverseBtn = document.getElementById('mode-reverse-btn');
  patentInput = document.getElementById('patent-number');
  patentFieldError = document.getElementById('patent-field-error');
  pdfDropzone = document.getElementById('pdf-dropzone');
  pdfFileInput = document.getElementById('pdf-file-input');
  pdfDropzoneActive = document.getElementById('pdf-dropzone-active');
  pdfFileLabel = document.getElementById('pdf-file-label');
  pdfClearBtn = document.getElementById('pdf-clear-btn');
  passagesSection = document.getElementById('passages-section');
  reverseSection = document.getElementById('reverse-section');
  reverseQueryInput = document.getElementById('reverse-query');
  passageRows = document.getElementById('passage-rows');
  addPassageBtn = document.getElementById('add-passage-btn');
  citeBtn = document.getElementById('cite-btn');
  resultsArea = document.getElementById('results-area');
  exportToolbar = document.getElementById('export-toolbar');
  copyAllBtn = document.getElementById('copy-all-btn');
  copyAllAnnounce = document.getElementById('copy-all-announce');
  exportMdBtn = document.getElementById('export-md-btn');
  exportTsvBtn = document.getElementById('export-tsv-btn');
  citationFormatSelect = document.getElementById('citation-format');
  customTemplateInput = document.getElementById('custom-template');
  exhibitNumberInput = document.getElementById('exhibit-number');
  includePrefixCheckbox = document.getElementById('include-patent-number');
  includeClaimCheckbox = document.getElementById('include-claim-number');

  applyPrefsToControls(loadPrefs());
  if (patentInput) patentInput.focus();

  modeForwardBtn?.addEventListener('click', () => switchMode('forward'));
  modeReverseBtn?.addEventListener('click', () => switchMode('reverse'));

  // Local PDF drag-and-drop & file picker
  if (pdfDropzone && pdfFileInput) {
    pdfDropzone.addEventListener('click', () => pdfFileInput.click());
    pdfDropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        pdfFileInput.click();
      }
    });
    pdfDropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      pdfDropzone.classList.add('dragover');
    });
    pdfDropzone.addEventListener('dragleave', () => pdfDropzone.classList.remove('dragover'));
    pdfDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      pdfDropzone.classList.remove('dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) handleLocalPdfFile(file);
    });
    pdfFileInput.addEventListener('change', () => {
      const file = pdfFileInput.files?.[0];
      if (file) handleLocalPdfFile(file);
    });
  }
  pdfClearBtn?.addEventListener('click', clearLocalPdf);

  addPassageBtn?.addEventListener('click', addPassageRow);
  citeBtn?.addEventListener('click', handleSubmit);

  patentInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleSubmit(); }
  });
  reverseQueryInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); handleSubmit(); }
  });
  passageRows?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); handleSubmit(); }
  });

  citationFormatSelect?.addEventListener('change', handlePrefsUpdate);
  customTemplateInput?.addEventListener('input', handlePrefsUpdate);
  exhibitNumberInput?.addEventListener('input', handlePrefsUpdate);
  includePrefixCheckbox?.addEventListener('change', handlePrefsUpdate);
  includeClaimCheckbox?.addEventListener('change', handlePrefsUpdate);

  copyAllBtn?.addEventListener('click', handleCopyAll);
  exportMdBtn?.addEventListener('click', async () => {
    const md = exportBasketMarkdown(buildExportItems());
    if (md) {
      await copyToClipboard(md).catch(() => {});
      flashButton(exportMdBtn, 'Copied!', 'Copy Markdown chart');
    }
  });
  exportTsvBtn?.addEventListener('click', async () => {
    const tsv = exportBasketTsv(buildExportItems());
    if (tsv) {
      await copyToClipboard(tsv).catch(() => {});
      flashButton(exportTsvBtn, 'Copied!', 'Copy TSV');
    }
  });
});
