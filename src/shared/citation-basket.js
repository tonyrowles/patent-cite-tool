/**
 * Citation Basket & Claim-Chart Export utilities.
 *
 * Pure module — no DOM, no storage APIs. Callers persist the returned array
 * in chrome.storage.local (extension) or localStorage (webapp).
 */

import { cleanQuoteText } from './citation-formatter.js';

export const BASKET_STORAGE_KEY = 'citationBasket';
export const BASKET_MAX_ITEMS = 100;

/**
 * Add an item to a basket array, deduplicating identical (patentId, citation, quote)
 * entries and capping at BASKET_MAX_ITEMS (newest first).
 *
 * @param {Array} basket - Existing basket array.
 * @param {object} item
 * @param {string} item.patentId
 * @param {string} [item.inventor]
 * @param {string} item.citation
 * @param {string} [item.quote]
 * @param {string} [item.url]
 * @param {number|null} [item.confidence]
 * @param {number|null} [item.claimNumber]
 * @returns {Array} New basket array (does not mutate input).
 */
export function addToBasket(basket, item) {
  const existing = Array.isArray(basket) ? basket : [];
  if (!item || !item.citation) return [...existing];

  const cleanedQuote = cleanQuoteText(item.quote || '');
  const normalized = {
    id: item.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    patentId: item.patentId || '',
    inventor: item.inventor || '',
    citation: item.citation,
    quote: cleanedQuote,
    url: item.url || (item.patentId ? `https://patents.google.com/patent/${item.patentId}` : ''),
    confidence: item.confidence ?? null,
    claimNumber: item.claimNumber ?? null,
    savedAt: item.savedAt || Date.now(),
  };

  // Deduplicate exact (patentId + citation + quote)
  const filtered = existing.filter(
    e => !(e.patentId === normalized.patentId && e.citation === normalized.citation && e.quote === normalized.quote)
  );

  return [normalized, ...filtered].slice(0, BASKET_MAX_ITEMS);
}

/**
 * Remove an item by id from a basket array.
 */
export function removeFromBasket(basket, id) {
  if (!Array.isArray(basket)) return [];
  return basket.filter(item => item.id !== id);
}

/**
 * Export basket as a Markdown claim-chart table.
 *
 * @param {Array} basket
 * @returns {string}
 */
export function exportBasketMarkdown(basket) {
  if (!Array.isArray(basket) || basket.length === 0) return '';
  const escMd = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const lines = [
    '| Reference | Citation | Excerpt |',
    '| --- | --- | --- |',
  ];
  for (const item of basket) {
    const refLabel = item.inventor
      ? `${item.inventor} (${item.patentId || 'Patent'})`
      : (item.patentId || 'Patent');
    const refCell = item.url ? `[${escMd(refLabel)}](${item.url})` : escMd(refLabel);
    const quoteCell = item.quote ? `"${escMd(item.quote)}"` : '';
    lines.push(`| ${refCell} | ${escMd(item.citation)} | ${quoteCell} |`);
  }
  return lines.join('\n');
}

/**
 * Export basket as TSV (directly pasteable into Excel, Google Sheets, and Word tables).
 *
 * @param {Array} basket
 * @returns {string}
 */
export function exportBasketTsv(basket) {
  if (!Array.isArray(basket) || basket.length === 0) return '';
  const clean = (s) => String(s || '').replace(/[\t\r\n]+/g, ' ').trim();
  const rows = [['Patent', 'Inventor', 'Citation', 'Claim', 'Excerpt', 'URL'].join('\t')];
  for (const item of basket) {
    rows.push([
      clean(item.patentId),
      clean(item.inventor),
      clean(item.citation),
      item.claimNumber ? `Claim ${item.claimNumber}` : '',
      clean(item.quote),
      clean(item.url),
    ].join('\t'));
  }
  return rows.join('\n');
}

/**
 * Export basket as RFC 4180 CSV.
 *
 * @param {Array} basket
 * @returns {string}
 */
export function exportBasketCsv(basket) {
  if (!Array.isArray(basket) || basket.length === 0) return '';
  const escCsv = (s) => {
    const str = String(s || '').replace(/\r?\n/g, ' ');
    return /[",]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const rows = ['Patent,Inventor,Citation,Claim,Excerpt,URL'];
  for (const item of basket) {
    rows.push([
      escCsv(item.patentId),
      escCsv(item.inventor),
      escCsv(item.citation),
      escCsv(item.claimNumber ? `Claim ${item.claimNumber}` : ''),
      escCsv(item.quote),
      escCsv(item.url),
    ].join(','));
  }
  return rows.join('\n');
}

/**
 * Export basket as a clean plain-text list grouped by patent.
 *
 * @param {Array} basket
 * @returns {string}
 */
export function exportBasketPlainText(basket) {
  if (!Array.isArray(basket) || basket.length === 0) return '';
  const groups = new Map();
  for (const item of basket) {
    const key = item.patentId || 'Other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const sections = [];
  for (const [patentId, items] of groups.entries()) {
    const header = items[0]?.inventor ? `${items[0].inventor} (${patentId})` : patentId;
    const body = items.map(it =>
      it.quote ? `  - ${it.citation}: "${it.quote}"` : `  - ${it.citation}`
    );
    sections.push(`${header}\n${body.join('\n')}`);
  }
  return sections.join('\n\n');
}
