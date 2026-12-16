/**
 * Pure paragraph text matcher for published patent applications (US A1/A2/A9, EP, WO).
 *
 * Used by the standalone webapp (backed by Worker GET /webapp/paragraphs) and
 * reusable anywhere structured `[{ paraNum, text }]` paragraph arrays exist.
 */

import { normalizeText } from './matching.js';

/**
 * Format a paragraph citation string: "¶ [0045]" or "¶ [0045]-[0047]".
 *
 * @param {string} startPara - 4-digit zero-padded paragraph number (e.g. "0045")
 * @param {string} endPara
 * @returns {string}
 */
export function formatParagraphCitation(startPara, endPara) {
  if (startPara === endPara) {
    return `\u00B6 [${startPara}]`;
  }
  return `\u00B6 [${startPara}]-[${endPara}]`;
}

/**
 * Extract structured `[{ paraNum, text }]` entries from Google Patents HTML.
 * Pure string parser (no DOM required) so it runs identically in Cloudflare
 * Workers and Node/Vitest.
 *
 * Google Patents renders numbered paragraphs in elements with `num="0045"` or
 * inline `[0045]` markers inside `<section itemprop="description">`.
 *
 * @param {string} html
 * @returns {Array<{ paraNum: string, text: string }>}
 */
export function extractParagraphsFromHtml(html) {
  if (!html || typeof html !== 'string') return [];

  const paragraphs = [];
  const seen = new Set();

  // Pattern 1: Google Patents structured elements: <div|p|dd ... num="0045" ...>...</div|p|dd>
  const attrRe = /<(?:div|p|dd)\b[^>]*\bnum=["'](\d{4})["'][^>]*>([\s\S]*?)<\/(?:div|p|dd)>/gi;
  let m;
  while ((m = attrRe.exec(html)) !== null) {
    const paraNum = m[1];
    const text = stripHtmlTags(m[2]);
    if (text.length > 0 && !seen.has(paraNum)) {
      seen.add(paraNum);
      paragraphs.push({ paraNum, text });
    }
  }

  if (paragraphs.length > 0) {
    return paragraphs;
  }

  // Pattern 2: Fallback — inline [0045] paragraph markers in body text
  const plain = stripHtmlTags(html);
  const markerRe = /\[(\d{4})\]\s*([\s\S]*?)(?=\[\d{4}\]|$)/g;
  while ((m = markerRe.exec(plain)) !== null) {
    const paraNum = m[1];
    const text = m[2].trim();
    if (text.length > 0 && !seen.has(paraNum)) {
      seen.add(paraNum);
      paragraphs.push({ paraNum, text });
    }
  }

  return paragraphs;
}

function stripHtmlTags(fragment) {
  return fragment
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Match a passage against an ordered array of `{ paraNum, text }` paragraphs.
 * Supports single-paragraph and multi-paragraph passages, exact and
 * whitespace/case-insensitive fallback matching.
 *
 * @param {string} passage
 * @param {Array<{ paraNum: string, text: string }>} paragraphs
 * @returns {{
 *   citation: string,
 *   startPara: string,
 *   endPara: string,
 *   confidence: number,
 *   contextParagraphs: Array<{ paraNum: string, text: string, isMatch: boolean }>,
 * } | null}
 */
export function matchParagraphText(passage, paragraphs) {
  const normalized = normalizeText(passage || '').replace(/- ([a-z])/g, '$1');
  if (normalized.length < 2 || !Array.isArray(paragraphs) || paragraphs.length === 0) {
    return null;
  }

  // Build concatenated text + paragraph boundaries
  let concat = '';
  const boundaries = [];
  for (let i = 0; i < paragraphs.length; i++) {
    const pText = normalizeText(paragraphs[i].text || '');
    if (concat.length > 0) concat += ' ';
    const start = concat.length;
    concat += pText;
    boundaries.push({ start, end: concat.length, idx: i, paraNum: paragraphs[i].paraNum });
  }

  // Tier 1: Exact match
  let idx = concat.indexOf(normalized);
  let matchLen = normalized.length;
  let confidence = 1.0;

  // Tier 2: Case-insensitive
  if (idx === -1) {
    idx = concat.toLowerCase().indexOf(normalized.toLowerCase());
    confidence = 0.98;
  }

  // Tier 3: Whitespace-stripped match
  if (idx === -1) {
    const selStripped = normalized.replace(/\s/g, '').toLowerCase();
    const chars = [];
    const mapToOrig = [];
    for (let i = 0; i < concat.length; i++) {
      if (!/\s/.test(concat[i])) {
        chars.push(concat[i].toLowerCase());
        mapToOrig.push(i);
      }
    }
    const strippedConcat = chars.join('');
    const sIdx = strippedConcat.indexOf(selStripped);
    if (sIdx !== -1) {
      idx = mapToOrig[sIdx];
      const endOrig = mapToOrig[sIdx + selStripped.length - 1] + 1;
      matchLen = endOrig - idx;
      confidence = 0.96;
    }
  }

  if (idx === -1) return null;

  const matchEnd = idx + matchLen;
  const startB = boundaries.find(b => b.start <= idx && b.end > idx);
  const endB = boundaries.find(b => b.start < matchEnd && b.end >= matchEnd);
  if (!startB || !endB) return null;

  const from = Math.max(0, startB.idx - 1);
  const to = Math.min(paragraphs.length - 1, endB.idx + 1);
  const contextParagraphs = [];
  for (let i = from; i <= to; i++) {
    contextParagraphs.push({
      paraNum: paragraphs[i].paraNum,
      text: paragraphs[i].text,
      isMatch: i >= startB.idx && i <= endB.idx,
    });
  }

  return {
    citation: formatParagraphCitation(startB.paraNum, endB.paraNum),
    startPara: startB.paraNum,
    endPara: endB.paraNum,
    confidence,
    contextParagraphs,
  };
}
