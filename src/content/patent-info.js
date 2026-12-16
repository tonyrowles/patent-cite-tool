/**
 * Shared patent-info & metadata extraction for the content-script and report dialog.
 *
 * Supports:
 *   - US granted patents (e.g. US11427642B2, US5850559A) -> PATENT_TYPE.GRANT
 *   - US published applications (e.g. US20230123456A1)   -> PATENT_TYPE.APPLICATION
 *   - EP / WO (PCT) publications (e.g. EP3123456A1, WO2022123456A1) -> PATENT_TYPE.APPLICATION
 *     (paragraph-numbered on Google Patents)
 */

import { PATENT_TYPE } from '../shared/constants.js';

/**
 * Parse a Google Patents pathname into patent identity.
 * Exported as pure helper `parsePatentPathname` for unit testing without DOM.
 *
 * @param {string} pathname
 * @returns {{ patentId: string, authority: 'US'|'EP'|'WO', patentType: string, kindCode: string|null } | null}
 */
export function parsePatentPathname(pathname) {
  if (!pathname || typeof pathname !== 'string') return null;
  const match = pathname.match(/\/patent\/((US|EP|WO)[\dA-Z]+)/i);
  if (!match) return null;

  const patentId = match[1].toUpperCase();
  const authority = match[2].toUpperCase();

  // Extract kind code suffix (e.g., B2, A1, B1)
  const kindMatch = patentId.match(/([A-Z]\d?)$/);
  const kindCode = kindMatch ? kindMatch[1] : null;

  let patentType;
  if (authority !== 'US') {
    // EP and WO documents use numbered [XXXX] paragraphs on Google Patents
    patentType = PATENT_TYPE.APPLICATION;
  } else {
    const bareDigits = patentId.replace(/^US/, '').replace(/[A-Z]\d?$/, '');
    const is11DigitPubApp = /^20\d{9}$/.test(bareDigits);
    patentType =
      (kindCode && ['A1', 'A2', 'A9'].includes(kindCode)) || is11DigitPubApp
        ? PATENT_TYPE.APPLICATION
        : PATENT_TYPE.GRANT;
  }

  return { patentId, authority, patentType, kindCode };
}

/**
 * Parse the current Google Patents URL into patent identity.
 */
export function extractPatentInfo() {
  if (typeof window === 'undefined' || !window.location) return null;
  return parsePatentPathname(window.location.pathname);
}

/**
 * Extract surname from an inventor full-name string.
 * Handles both "John A. Smith" and "Smith, John A." as well as suffixes like "Jr." / "III".
 *
 * @param {string} fullName
 * @returns {string | null}
 */
export function extractInventorSurname(fullName) {
  if (!fullName || typeof fullName !== 'string') return null;
  const cleaned = fullName.trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;

  if (cleaned.includes(',')) {
    const surname = cleaned.split(',')[0].trim();
    return surname || null;
  }

  const parts = cleaned.split(' ').filter(Boolean);
  // Strip common generational suffixes from the end
  const suffixes = new Set(['jr', 'jr.', 'sr', 'sr.', 'ii', 'iii', 'iv', 'v', 'phd', 'ph.d.', 'md', 'm.d.']);
  while (parts.length > 1 && suffixes.has(parts[parts.length - 1].toLowerCase())) {
    parts.pop();
  }
  return parts[parts.length - 1] || null;
}

/**
 * Extract patent metadata (first-named inventor surname & title) from the
 * Google Patents page DOM. Safe to call anywhere — returns nulls if absent.
 *
 * @returns {{ inventor: string|null, firstInventorFull: string|null, title: string|null }}
 */
export function extractPatentMetadata() {
  if (typeof document === 'undefined') {
    return { inventor: null, firstInventorFull: null, title: null };
  }

  // Google Patents exposes <meta name="DC.contributor" scheme="inventor" content="...">
  // as well as <dd itemprop="inventor"> in the bibliographic panel.
  let firstInventorFull = null;
  const metaInv = document.querySelector('meta[name="DC.contributor"][scheme="inventor"]');
  if (metaInv?.content?.trim()) {
    firstInventorFull = metaInv.content.trim();
  } else {
    const ddInv = document.querySelector('dd[itemprop="inventor"]');
    if (ddInv?.textContent?.trim()) {
      firstInventorFull = ddInv.textContent.trim();
    }
  }

  let title = null;
  const metaTitle = document.querySelector('meta[name="DC.title"]');
  if (metaTitle?.content?.trim()) {
    title = metaTitle.content.trim();
  } else {
    const h1 = document.querySelector('span[itemprop="title"], h1');
    if (h1?.textContent?.trim()) {
      title = h1.textContent.trim();
    }
  }

  return {
    inventor: extractInventorSurname(firstInventorFull),
    firstInventorFull,
    title,
  };
}
