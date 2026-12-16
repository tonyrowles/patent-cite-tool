/**
 * Non-destructive DOM locator and highlighter for Reverse Citation Lookup.
 *
 * Finds a target passage (from a PositionMap column/line lookup) or a `[XXXX]`
 * paragraph marker inside Google Patents' HTML DOM, scrolls it smoothly to the
 * center of the viewport, and renders a temporary animated highlight overlay
 * without mutating Google Patents' Polymer DOM nodes.
 */

import { normalizeText } from '../shared/matching.js';

let activeOverlay = null;
let overlayTimer = null;

/**
 * Remove any active reverse-lookup highlight overlay.
 */
export function clearHighlightOverlay() {
  if (overlayTimer !== null) {
    clearTimeout(overlayTimer);
    overlayTimer = null;
  }
  if (activeOverlay && activeOverlay.parentNode) {
    activeOverlay.remove();
  }
  activeOverlay = null;
}

/**
 * Render non-destructive highlight rectangles over a DOM Range (auto-fades after 4s).
 */
function highlightRange(range) {
  clearHighlightOverlay();
  const rects = Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1);
  if (rects.length === 0) return false;

  const container = document.createElement('div');
  container.id = 'patent-cite-reverse-highlight';
  container.style.cssText =
    'position:absolute;top:0;left:0;width:0;height:0;pointer-events:none;z-index:2147483645;';

  const scrollX = window.scrollX;
  const scrollY = window.scrollY;

  for (const r of rects) {
    const box = document.createElement('div');
    box.style.cssText =
      `position:absolute;` +
      `left:${r.left + scrollX - 2}px;` +
      `top:${r.top + scrollY - 2}px;` +
      `width:${r.width + 4}px;` +
      `height:${r.height + 4}px;` +
      `background:rgba(250, 204, 21, 0.42);` +
      `border-radius:3px;` +
      `outline:2px solid rgba(234, 179, 8, 0.75);` +
      `transition:opacity 0.6s ease;`;
    container.appendChild(box);
  }

  document.body.appendChild(container);
  activeOverlay = container;

  overlayTimer = setTimeout(() => {
    if (activeOverlay === container) {
      for (const child of container.children) {
        child.style.opacity = '0';
      }
      overlayTimer = setTimeout(() => {
        if (activeOverlay === container) clearHighlightOverlay();
      }, 650);
    }
  }, 3500);

  return true;
}

/**
 * Scroll a DOM Range smoothly into the center of the viewport, then highlight it.
 */
function scrollAndHighlightRange(range) {
  const rect = range.getBoundingClientRect();
  const targetTop = Math.max(0, window.scrollY + rect.top - window.innerHeight * 0.38);
  window.scrollTo({ top: targetTop, behavior: 'smooth' });
  // Draw highlight boxes using document-absolute coords so they align even while scrolling
  return highlightRange(range);
}

/**
 * Collect candidate specification/claims containers in document order.
 */
function getPatentTextContainers() {
  const candidates = [
    document.querySelector('.description.style-scope.patent-text'),
    document.querySelector('section[itemprop="description"]'),
    document.querySelector('.description'),
    document.querySelector('.claims.style-scope.patent-text'),
    document.querySelector('section[itemprop="claims"]'),
    document.querySelector('.claims'),
  ].filter(Boolean);

  const unique = [];
  const seen = new Set();
  for (const el of candidates) {
    if (!seen.has(el)) {
      seen.add(el);
      unique.push(el);
    }
  }
  return unique.length > 0 ? unique : [document.body];
}

/**
 * Locate and jump to a `[XXXX]` paragraph marker in the Google Patents DOM.
 *
 * @param {string} paraNum - Zero-padded 4-digit paragraph number (e.g. "0045")
 * @returns {boolean} true if found and scrolled
 */
export function jumpToParagraphInDom(paraNum) {
  const padded = String(paraNum).padStart(4, '0');
  const numEl = document.querySelector(`[num="${padded}"]`);
  if (numEl) {
    const range = document.createRange();
    range.selectNodeContents(numEl);
    return scrollAndHighlightRange(range);
  }

  const targetMarker = `[${padded}]`;
  for (const container of getPatentTextContainers()) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      const idx = node.textContent.indexOf(targetMarker);
      if (idx !== -1) {
        const range = document.createRange();
        const parent = node.parentElement;
        if (parent && parent.textContent.length < 4000) {
          range.selectNodeContents(parent);
        } else {
          range.setStart(node, idx);
          range.setEnd(node, Math.min(node.textContent.length, idx + targetMarker.length));
        }
        return scrollAndHighlightRange(range);
      }
    }
  }
  return false;
}

/**
 * Locate and jump to `targetText` (from a PositionMap reverse lookup) inside
 * Google Patents' HTML DOM using whitespace-stripped matching across text nodes.
 *
 * @param {string} targetText
 * @returns {boolean} true if found and highlighted
 */
export function jumpToTextInDom(targetText) {
  const normalized = normalizeText(targetText || '');
  if (normalized.length < 4) return false;

  // Build stripped representation of DOM text nodes with exact (node, offset) back-pointers
  const strippedChars = [];
  const charMeta = []; // { node, offset }

  for (const container of getPatentTextContainers()) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.textContent || '';
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (!/\s/.test(ch)) {
          strippedChars.push(ch.toLowerCase());
          charMeta.push({ node, offset: i });
        }
      }
    }
  }

  const domStripped = strippedChars.join('');
  const needleStripped = normalized.replace(/\s+/g, '').toLowerCase();

  // Try full target text first, then progressively shorter anchors (start/middle chunks)
  // in case PDF line text diverges slightly from HTML at boundaries.
  const probes = [needleStripped];
  if (needleStripped.length > 60) {
    probes.push(needleStripped.slice(0, 60));
    probes.push(needleStripped.slice(0, 36));
    probes.push(needleStripped.slice(-40));
  } else if (needleStripped.length > 24) {
    probes.push(needleStripped.slice(0, 24));
  }

  for (const probe of probes) {
    if (probe.length < 6) continue;
    const hitIdx = domStripped.indexOf(probe);
    if (hitIdx !== -1) {
      const startMeta = charMeta[hitIdx];
      const endMeta = charMeta[Math.min(charMeta.length - 1, hitIdx + probe.length - 1)];
      if (startMeta && endMeta) {
        const range = document.createRange();
        range.setStart(startMeta.node, startMeta.offset);
        range.setEnd(endMeta.node, Math.min(endMeta.node.textContent.length, endMeta.offset + 1));
        return scrollAndHighlightRange(range);
      }
    }
  }

  return false;
}
