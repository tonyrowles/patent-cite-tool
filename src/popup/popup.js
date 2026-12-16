/**
 * Popup script for the Patent Citation Tool extension.
 *
 * Displays active-tab patent status (per-tab with currentPatent fallback),
 * live-updates on storage changes, provides a Reverse Lookup quick-jump bar,
 * and renders the Citation Basket with Markdown/TSV claim-chart exports.
 */

import { EXT_MSG } from '../shared/constants.js';
import {
  BASKET_STORAGE_KEY,
  removeFromBasket,
  exportBasketMarkdown,
  exportBasketTsv,
} from '../shared/citation-basket.js';

document.addEventListener('DOMContentLoaded', async () => {
  const content = document.getElementById('content');

  // Wire navigation links BEFORE rendering status so they always work even on
  // fresh install / idle state when no patent is loaded yet.
  const settingsLink = document.getElementById('settingsLink');
  if (settingsLink) {
    settingsLink.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.runtime.openOptionsPage();
    });
  }

  // Open options page at the #report section when "Report a problem" is clicked.
  // chrome.runtime.openOptionsPage() accepts no hash/fragment parameter.
  // Signal the options page via chrome.storage.local (pendingOptionsHash pattern — Pitfall 5).
  const reportLink = document.getElementById('reportLink');
  if (reportLink) {
    reportLink.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.storage.local.set({ pendingOptionsHash: '#report' }, () => {
        chrome.runtime.openOptionsPage();
      });
    });
  }

  // Resolve active tab ID for per-tab status lookup and reverse jump
  let activeTabId = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tabs?.[0]?.id ?? null;
  } catch {
    activeTabId = null;
  }

  const data = await chrome.storage.local.get(['patentsByTab', 'currentPatent', BASKET_STORAGE_KEY]);
  const resolveTabPatent = (storeData) => {
    const byTab = storeData.patentsByTab || {};
    if (activeTabId != null && byTab[String(activeTabId)]) {
      return byTab[String(activeTabId)];
    }
    return storeData.currentPatent || null;
  };

  renderPatentStatus(content, resolveTabPatent(data));
  renderBasket(data[BASKET_STORAGE_KEY] || []);

  // Wire Reverse-Lookup quick jump from popup -> active tab
  const jumpInput = document.getElementById('jumpInput');
  const jumpBtn = document.getElementById('jumpBtn');
  const jumpError = document.getElementById('jumpError');

  const triggerJump = async () => {
    const query = (jumpInput?.value || '').trim();
    if (!query) return;
    if (activeTabId == null) {
      showJumpErr('No active Google Patents tab.');
      return;
    }
    try {
      await chrome.tabs.sendMessage(activeTabId, {
        type: EXT_MSG.OPEN_REVERSE_LOOKUP,
        query,
      });
      window.close();
    } catch {
      showJumpErr('Open a US/EP/WO patent on Google Patents first.');
    }
  };

  function showJumpErr(msg) {
    if (!jumpError) return;
    jumpError.textContent = msg;
    jumpError.style.display = 'block';
  }

  if (jumpBtn) jumpBtn.addEventListener('click', triggerJump);
  if (jumpInput) {
    jumpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        triggerJump();
      }
    });
  }

  // Wire Basket export/clear buttons
  const exportMdBtn = document.getElementById('exportMdBtn');
  const exportTsvBtn = document.getElementById('exportTsvBtn');
  const clearBasketBtn = document.getElementById('clearBasketBtn');

  if (exportMdBtn) {
    exportMdBtn.addEventListener('click', async () => {
      const stored = await chrome.storage.local.get(BASKET_STORAGE_KEY);
      const md = exportBasketMarkdown(stored[BASKET_STORAGE_KEY] || []);
      if (md) await copyAndFlash(md, exportMdBtn, 'Copy Markdown');
    });
  }
  if (exportTsvBtn) {
    exportTsvBtn.addEventListener('click', async () => {
      const stored = await chrome.storage.local.get(BASKET_STORAGE_KEY);
      const tsv = exportBasketTsv(stored[BASKET_STORAGE_KEY] || []);
      if (tsv) await copyAndFlash(tsv, exportTsvBtn, 'Copy TSV');
    });
  }
  if (clearBasketBtn) {
    clearBasketBtn.addEventListener('click', async () => {
      await chrome.storage.local.set({ [BASKET_STORAGE_KEY]: [] });
      renderBasket([]);
    });
  }

  // Live-update popup if status or basket changes while open
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.patentsByTab || changes.currentPatent) {
      chrome.storage.local.get(['patentsByTab', 'currentPatent']).then((fresh) => {
        renderPatentStatus(content, resolveTabPatent(fresh));
      });
    }
    if (changes[BASKET_STORAGE_KEY]) {
      renderBasket(changes[BASKET_STORAGE_KEY].newValue || []);
    }
  });
});

async function copyAndFlash(text, btn, defaultLabel) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = '✓ Copied!';
    setTimeout(() => { btn.textContent = defaultLabel; }, 1500);
  } catch {
    btn.textContent = 'Failed';
    setTimeout(() => { btn.textContent = defaultLabel; }, 1500);
  }
}

function renderBasket(items) {
  const titleEl = document.getElementById('basketTitle');
  const actionsEl = document.getElementById('basketActions');
  const listEl = document.getElementById('basketList');
  if (!titleEl || !actionsEl || !listEl) return;

  const basket = Array.isArray(items) ? items : [];
  titleEl.textContent = `Citation Basket (${basket.length})`;
  actionsEl.style.display = basket.length > 0 ? 'flex' : 'none';

  while (listEl.firstChild) listEl.removeChild(listEl.firstChild);

  if (basket.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'basket-empty';
    empty.textContent = 'Click "+ Save" on any citation popup to collect claim-chart excerpts.';
    listEl.appendChild(empty);
    return;
  }

  for (const item of basket.slice(0, 25)) {
    const row = document.createElement('div');
    row.className = 'basket-item';

    const head = document.createElement('div');
    head.className = 'basket-item-head';

    const cite = document.createElement('span');
    cite.className = 'basket-cite';
    cite.textContent = item.patentId ? `${item.patentId} · ${item.citation}` : item.citation;

    const del = document.createElement('button');
    del.className = 'basket-del';
    del.type = 'button';
    del.title = 'Remove';
    del.textContent = '×';
    del.addEventListener('click', async () => {
      const stored = await chrome.storage.local.get(BASKET_STORAGE_KEY);
      const next = removeFromBasket(stored[BASKET_STORAGE_KEY] || [], item.id);
      await chrome.storage.local.set({ [BASKET_STORAGE_KEY]: next });
      renderBasket(next);
    });

    head.appendChild(cite);
    head.appendChild(del);
    row.appendChild(head);

    if (item.quote) {
      const q = document.createElement('div');
      q.className = 'basket-quote';
      q.textContent = `"${item.quote}"`;
      row.appendChild(q);
    }

    listEl.appendChild(row);
  }
}

function renderPatentStatus(content, patent) {
  if (!content) return;
  while (content.firstChild) {
    content.removeChild(content.firstChild);
  }

  if (!patent) {
    appendStatus(content, 'status-idle', 'Navigate to a US, EP, or WO patent on Google Patents to begin.');
    return;
  }

  const { patentId, status, error } = patent;

  switch (status) {
    case 'parsed': {
      const div = createStatusDiv('status-ready');
      div.append('PDF analyzed for ');
      div.appendChild(createPatentIdSpan(patentId));
      if (patent.columnCount) {
        const stats = document.createElement('div');
        stats.className = 'parse-stats';
        stats.textContent = `${patent.columnCount} columns, ${patent.lineCount} lines mapped`;
        div.appendChild(stats);
      }
      div.append(' Ready for citation.');
      content.appendChild(div);
      break;
    }

    case 'ready': {
      const div = createStatusDiv('status-ready');
      div.append('Paragraph citations ready for ');
      div.appendChild(createPatentIdSpan(patentId));
      content.appendChild(div);
      break;
    }

    case 'parsing': {
      const div = createStatusDiv('status-fetching');
      div.append('Analyzing PDF for ');
      div.appendChild(createPatentIdSpan(patentId));
      div.append('...');
      content.appendChild(div);
      break;
    }

    case 'fetching': {
      const div = createStatusDiv('status-fetching');
      div.append('Fetching PDF for ');
      div.appendChild(createPatentIdSpan(patentId));
      div.append('...');
      content.appendChild(div);
      break;
    }

    case 'no-text-layer':
      appendStatus(content, 'status-unavailable', 'This patent PDF has no text layer. Citation not available.');
      break;

    case 'error': {
      const div = createStatusDiv('status-error');
      div.append('Error fetching PDF for ');
      div.appendChild(createPatentIdSpan(patentId));
      const detail = document.createElement('div');
      detail.className = 'error-detail';
      detail.textContent = error || 'Unknown error';
      div.appendChild(detail);
      content.appendChild(div);
      break;
    }

    case 'unavailable': {
      const div = createStatusDiv('status-unavailable');
      div.append('No PDF available for ');
      div.appendChild(createPatentIdSpan(patentId));
      const detail = document.createElement('div');
      detail.className = 'error-detail';
      detail.textContent = 'This patent does not have a downloadable PDF link.';
      div.appendChild(detail);
      content.appendChild(div);
      break;
    }

    default:
      appendStatus(content, 'status-idle', 'Navigate to a US, EP, or WO patent on Google Patents to begin.');
  }
}

function createStatusDiv(className) {
  const div = document.createElement('div');
  div.className = `status ${className}`;
  return div;
}

function createPatentIdSpan(patentId) {
  const span = document.createElement('span');
  span.className = 'patent-id';
  span.textContent = patentId;
  return span;
}

function appendStatus(parent, className, text) {
  const div = createStatusDiv(className);
  div.textContent = text;
  parent.appendChild(div);
}
