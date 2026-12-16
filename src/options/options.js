/**
 * Options page script for the Patent Citation Tool extension.
 *
 * Loads settings from chrome.storage.sync, auto-saves on change,
 * shows inline "Saved" feedback, toggles silent mode helper text,
 * and displays the extension version in the footer.
 */

import { showReportDialog } from '../content/report-dialog.js';
import { buildPrebuiltContext } from './prebuilt-context.js';
import { formatStyledCitation } from '../shared/citation-formatter.js';
import { PATENT_TYPE } from '../shared/constants.js';

document.addEventListener('DOMContentLoaded', () => {
  // --- Version display ---
  const versionEl = document.getElementById('version');
  if (versionEl) {
    versionEl.textContent = 'v' + chrome.runtime.getManifest().version;
  }

  // --- Control references ---
  const triggerSelect = document.getElementById('triggerMode');
  const displaySelect = document.getElementById('displayMode');
  const formatSelect = document.getElementById('citationFormat');
  const customTemplateInput = document.getElementById('customTemplate');
  const customTemplateGroup = document.getElementById('customTemplateGroup');
  const exhibitInput = document.getElementById('exhibitNumber');
  const exhibitGroup = document.getElementById('exhibitGroup');
  const citationPreview = document.getElementById('citationPreview');
  const patentNumCheckbox = document.getElementById('includePatentNumber');
  const claimNumCheckbox = document.getElementById('includeClaimNumber');
  const autoSaveBasketCheckbox = document.getElementById('autoSaveBasket');
  const debugModeCheckbox = document.getElementById('debugMode');

  const triggerSaved = document.getElementById('triggerSaved');
  const displaySaved = document.getElementById('displaySaved');
  const formatSaved = document.getElementById('formatSaved');
  const patentNumSaved = document.getElementById('patentNumSaved');
  const claimNumSaved = document.getElementById('claimNumSaved');
  const basketSaved = document.getElementById('basketSaved');
  const debugModeSaved = document.getElementById('debugModeSaved');

  const silentHelp = document.getElementById('silentHelp');

  // --- showSaved helper ---
  // Sets feedback element visible then fades it out after ~1500ms,
  // cancelling any previous fade timer on the same indicator.
  const savedTimers = new WeakMap();
  function showSaved(el) {
    if (!el) return;
    const prev = savedTimers.get(el);
    if (prev !== undefined) clearTimeout(prev);
    el.style.opacity = '1';
    const timer = setTimeout(() => {
      el.style.opacity = '0';
      savedTimers.delete(el);
    }, 1500);
    savedTimers.set(el, timer);
  }

  // --- Silent mode helper text visibility ---
  function updateSilentHelp(value) {
    if (silentHelp) {
      silentHelp.style.display = value === 'silent' ? 'block' : 'none';
    }
  }

  // --- Format UI visibility & live preview ---
  function updateFormatUI() {
    const fmt = formatSelect ? formatSelect.value : 'short';
    if (customTemplateGroup) {
      customTemplateGroup.style.display = fmt === 'custom' ? 'block' : 'none';
    }
    if (exhibitGroup) {
      exhibitGroup.style.display = (fmt === 'ptab' || fmt === 'custom') ? 'block' : 'none';
    }
    if (citationPreview) {
      citationPreview.textContent = formatStyledCitation({
        rawCitation: '4:15-22',
        startEntry: { column: 4, lineNumber: 15, section: 'claims' },
        endEntry: { column: 4, lineNumber: 22, section: 'claims' },
        patentId: 'US11427642B2',
        patentType: PATENT_TYPE.GRANT,
        inventor: 'Smith',
        claimNumber: 1,
        quote: 'a processor configured to execute instructions',
        options: {
          citationFormat: fmt,
          includePatentNumber: Boolean(patentNumCheckbox?.checked),
          customTemplate: customTemplateInput?.value || '',
          exhibitNumber: exhibitInput?.value || '',
          includeClaimNumber: Boolean(claimNumCheckbox?.checked),
        },
      });
    }
  }

  // --- Load settings (same defaults as content-script.js) ---
  chrome.storage.sync.get({
    triggerMode: 'floating-button',
    displayMode: 'default',
    includePatentNumber: false,
    citationFormat: 'short',
    customTemplate: '',
    exhibitNumber: '',
    includeClaimNumber: false,
    autoSaveBasket: false,
    debugMode: false,
  }, (settings) => {
    triggerSelect.value = settings.triggerMode;
    displaySelect.value = settings.displayMode;
    if (formatSelect) formatSelect.value = settings.citationFormat;
    if (customTemplateInput) customTemplateInput.value = settings.customTemplate;
    if (exhibitInput) exhibitInput.value = settings.exhibitNumber;
    if (patentNumCheckbox) {
      patentNumCheckbox.checked = settings.includePatentNumber;
    }
    if (claimNumCheckbox) {
      claimNumCheckbox.checked = settings.includeClaimNumber;
    }
    if (autoSaveBasketCheckbox) {
      autoSaveBasketCheckbox.checked = settings.autoSaveBasket;
    }
    if (debugModeCheckbox) {
      debugModeCheckbox.checked = settings.debugMode;
    }
    // Set silent help visibility and live format preview
    updateSilentHelp(settings.triggerMode);
    updateFormatUI();
  });

  // --- Auto-save listeners ---
  triggerSelect.addEventListener('change', () => {
    chrome.storage.sync.set({ triggerMode: triggerSelect.value }, () => {
      showSaved(triggerSaved);
    });
    updateSilentHelp(triggerSelect.value);
  });

  displaySelect.addEventListener('change', () => {
    chrome.storage.sync.set({ displayMode: displaySelect.value }, () => {
      showSaved(displaySaved);
    });
  });

  if (formatSelect) {
    formatSelect.addEventListener('change', () => {
      chrome.storage.sync.set({ citationFormat: formatSelect.value }, () => {
        showSaved(formatSaved);
      });
      updateFormatUI();
    });
  }

  if (customTemplateInput) {
    customTemplateInput.addEventListener('input', () => {
      chrome.storage.sync.set({ customTemplate: customTemplateInput.value }, () => {
        showSaved(formatSaved);
      });
      updateFormatUI();
    });
  }

  if (exhibitInput) {
    exhibitInput.addEventListener('input', () => {
      chrome.storage.sync.set({ exhibitNumber: exhibitInput.value }, () => {
        showSaved(formatSaved);
      });
      updateFormatUI();
    });
  }

  if (patentNumCheckbox) {
    patentNumCheckbox.addEventListener('change', () => {
      chrome.storage.sync.set({ includePatentNumber: patentNumCheckbox.checked }, () => {
        showSaved(patentNumSaved);
      });
      updateFormatUI();
    });
  }

  if (claimNumCheckbox) {
    claimNumCheckbox.addEventListener('change', () => {
      chrome.storage.sync.set({ includeClaimNumber: claimNumCheckbox.checked }, () => {
        showSaved(claimNumSaved);
      });
      updateFormatUI();
    });
  }

  if (autoSaveBasketCheckbox) {
    autoSaveBasketCheckbox.addEventListener('change', () => {
      chrome.storage.sync.set({ autoSaveBasket: autoSaveBasketCheckbox.checked }, () => {
        showSaved(basketSaved);
      });
    });
  }

  if (debugModeCheckbox) {
    debugModeCheckbox.addEventListener('change', () => {
      chrome.storage.sync.set({ debugMode: debugModeCheckbox.checked }, () => {
        showSaved(debugModeSaved);
      });
    });
  }

  // --- CAP-06 hash routing ---
  // Read-and-delete pendingOptionsHash written by popup.js (CAP-05).
  // chrome.runtime.openOptionsPage() accepts no hash fragment — pendingOptionsHash signals intent.
  chrome.storage.local.get('pendingOptionsHash', (data) => {
    if (data.pendingOptionsHash === '#report') {
      chrome.storage.local.remove('pendingOptionsHash', () => {
        // Fire-and-forget; ignore errors (stale flag is non-critical)
      });
      const reportSection = document.getElementById('report');
      if (reportSection) reportSection.scrollIntoView({ behavior: 'smooth' });
    }
  });
  // Also handle a direct URL hash (e.g. chrome.tabs.create({ url: ...+'#report' }))
  if (location.hash === '#report') {
    const reportSection = document.getElementById('report');
    if (reportSection) reportSection.scrollIntoView({ behavior: 'smooth' });
  }

  // --- CAP-06 page-mode dialog init ---
  // Build prebuiltContext from chrome.storage.local currentPatent (D-01 snapshot context).
  // Live-capture fields (xpathNode, scrollY, viewport) are null — no Google Patents DOM here.
  // D-02: no category pre-selected ({ category: null, confidenceTier: null }).
  const reportMount = document.getElementById('reportDialogMount');
  // CR-03: idempotency guard — track whether the dialog (or placeholder) has been mounted
  // so the DOMContentLoaded path and the onChanged path never double-mount it.
  let dialogMounted = false;

  function initPageModeDialog() {
    if (dialogMounted) return;
    if (!reportMount) return;
    chrome.storage.local.get(['currentPatent', 'lastCitationOutcome'], (data) => {
      if (dialogMounted) return; // re-check after async gap
      dialogMounted = true;
      const patent = data.currentPatent;
      // CR-02: guard against no prior citation — buildReportPayload requires patentNumber.
      if (!patent || !patent.patentId) {
        const placeholder = document.createElement('p');
        placeholder.style.cssText = 'font-size:13px; color:#6b7280; padding:8px 0;';
        placeholder.textContent =
          'Visit a US patent on Google Patents and run a citation first — then return here to report a problem.';
        reportMount.appendChild(placeholder);
        return;
      }
      // returnedCitation + confidenceTier come from the last citation the content-script
      // persisted (lastCitationOutcome), matched to this patent — see prebuilt-context.js.
      const prebuiltContext = buildPrebuiltContext(
        patent,
        data.lastCitationOutcome,
        chrome.runtime.getManifest().version
      );
      showReportDialog(
        { mode: 'page', container: reportMount },
        { category: null, confidenceTier: null },  // D-02: no category pre-selected
        null,                                       // no selectionRect — page mode, document flow
        null,                                       // no triggerEl
        prebuiltContext
      );
    });
  }

  // Run dialog init on fresh page load.
  initPageModeDialog();

  // CR-03: handle the already-open-tab case — DOMContentLoaded never re-fires when
  // chrome.runtime.openOptionsPage() focuses an existing tab.  A storage.onChanged
  // listener catches the pendingOptionsHash write from popup.js, consumes the flag,
  // scrolls to #report, and (idempotently) initialises the dialog if needed.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.pendingOptionsHash?.newValue === '#report') {
      chrome.storage.local.remove('pendingOptionsHash', () => {
        // Fire-and-forget; ignore errors (stale flag is non-critical)
      });
      const reportSection = document.getElementById('report');
      if (reportSection) reportSection.scrollIntoView({ behavior: 'smooth' });
      // Ensure the page-mode dialog is initialised (idempotent — no-op if already mounted).
      initPageModeDialog();
    }
  });
});
