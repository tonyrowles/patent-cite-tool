/**
 * Unified citation formatting engine shared by Chrome extension, Firefox extension,
 * and standalone webapp.
 *
 * Pure module — no DOM, no chrome.*, no storage APIs.
 *
 * Supported presets:
 *   - 'short':    "4:15-22" (or "¶ [0045]" for applications) — default
 *   - 'long':     "Col. 4, ll. 15-22" / "Col. 4, l. 15" / "Col. 4, l. 60 – Col. 5, l. 3"
 *   - 'bluebook': "U.S. Pat. No. 11,427,642, col. 4, ll. 15–22"
 *   - 'inventor': "Smith, col. 4, ll. 15–22" (falls back to "'642 Pat., col. 4, ll. 15–22")
 *   - 'ptab':     "'642 patent, 4:15–22" (or "Ex. 1001, 4:15–22" when exhibitNumber is set)
 *   - 'custom':   User-defined template with tokens:
 *                 {inventor}, {shortPat}, {fullPat}, {formattedPat}, {exhibit},
 *                 {col}, {lines}, {colLine}, {longColLine}, {para}, {claim}, {citation}, {quote}
 */

import { PATENT_TYPE } from './constants.js';
import { formatCitation } from './matching.js';

export const CITATION_PRESETS = Object.freeze([
  'short',
  'long',
  'bluebook',
  'inventor',
  'ptab',
  'custom',
]);

export const DEFAULT_CUSTOM_TEMPLATE = '{inventor}, {longColLine}';

/**
 * Clean HTML-copied patent passage text for quoting in briefs/claim charts.
 * Strips soft-hyphen wrap artifacts ("trans- actions" -> "transactions"),
 * invisible Unicode characters, and normalizes whitespace.
 *
 * @param {string} text
 * @returns {string}
 */
export function cleanQuoteText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .normalize('NFC')
    .replace(/[\u200B\u200C\u200D\uFEFF\u00AD\u200E\u200F\u2060-\u2064]/g, '')
    .replace(/-\s*\r?\n\s*([a-z])/g, '$1')
    .replace(/- ([a-z])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Format a patent number with commas for Bluebook style (e.g., "US11427642B2" -> "11,427,642").
 * Non-US or application numbers are formatted appropriately.
 *
 * @param {string} patentId
 * @returns {string}
 */
export function formatPatentNumberWithCommas(patentId) {
  if (!patentId) return '';
  const usGrant = patentId.match(/^US(\d{6,8})(?:[A-Z]\d?)?$/i);
  if (usGrant) {
    return usGrant[1].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  const usApp = patentId.match(/^US(\d{4})(\d{7})(?:[A-Z]\d?)?$/i);
  if (usApp) {
    return `${usApp[1]}/${usApp[2]}`;
  }
  return patentId;
}

/**
 * Extract the last 3 digits of a patent ID (e.g., "US11427642B2" -> "642").
 *
 * @param {string} patentId
 * @returns {string | null}
 */
export function getShortPatentNumber(patentId) {
  if (!patentId) return null;
  const numericMatch = patentId.match(/(?:US|EP|WO)(\d+)/i) || patentId.match(/^(\d+)/);
  if (!numericMatch) return null;
  return numericMatch[1].slice(-3);
}

/**
 * Format long-form column/line citation ("Col. 4, ll. 15-22").
 * Uses the exact locked contract shared with webapp/js/normalizer.js.
 *
 * @param {{ column: number, lineNumber: number }} startEntry
 * @param {{ column: number, lineNumber: number }} endEntry
 * @param {{ lowercase?: boolean, enDash?: boolean }} [opts]
 * @returns {string}
 */
export function formatLongColLine(startEntry, endEntry, { lowercase = false, enDash = false } = {}) {
  const colWord = lowercase ? 'col.' : 'Col.';
  const dash = enDash ? '\u2013' : '-';
  const sc = startEntry.column;
  const sl = startEntry.lineNumber;
  const ec = endEntry.column;
  const el = endEntry.lineNumber;

  if (sc === ec && sl === el) {
    return `${colWord} ${sc}, l. ${sl}`;
  }
  if (sc === ec) {
    return `${colWord} ${sc}, ll. ${sl}${dash}${el}`;
  }
  return `${colWord} ${sc}, l. ${sl} \u2013 ${colWord} ${ec}, l. ${el}`;
}

/**
 * Format short-form column/line citation ("4:15-22" or "4:15–22").
 */
export function formatShortColLine(startEntry, endEntry, { enDash = false } = {}) {
  const base = formatCitation(startEntry, endEntry);
  return enDash ? base.replace(/-/g, '\u2013') : base;
}

/**
 * Build the Bluebook authority prefix for a patent or published application.
 */
function buildBluebookPrefix(patentId, patentType) {
  if (!patentId) return '';
  if (/^US/i.test(patentId)) {
    const formatted = formatPatentNumberWithCommas(patentId);
    if (patentType === PATENT_TYPE.APPLICATION) {
      return `U.S. Patent App. Pub. No. ${formatted}`;
    }
    return `U.S. Pat. No. ${formatted}`;
  }
  if (/^EP/i.test(patentId)) {
    return `Eur. Patent App. No. ${patentId}`;
  }
  if (/^WO/i.test(patentId)) {
    return `Int'l Pub. No. ${patentId}`;
  }
  return patentId;
}

/**
 * Build the short prefix ("'642 Pat." / "'642 App.").
 */
function buildShortPrefix(patentId, patentType) {
  const short = getShortPatentNumber(patentId);
  if (!short) return patentId || '';
  const suffix = patentType === PATENT_TYPE.APPLICATION ? 'App.' : 'Pat.';
  return `'${short} ${suffix}`;
}

/**
 * Format a citation according to user preset/template and metadata.
 *
 * @param {object} params
 * @param {string} [params.rawCitation] - Base citation (e.g. "4:15-22" or "¶ [0045]").
 * @param {{ column: number, lineNumber: number, section?: string }|null} [params.startEntry]
 * @param {{ column: number, lineNumber: number, section?: string }|null} [params.endEntry]
 * @param {string|null} [params.patentId]
 * @param {string} [params.patentType] - PATENT_TYPE.GRANT or PATENT_TYPE.APPLICATION
 * @param {string|null} [params.inventor] - First-named inventor surname (e.g. "Smith")
 * @param {number|null} [params.claimNumber] - Enclosing claim number if inside claims
 * @param {string} [params.quote] - Selected passage text
 * @param {object} [params.options]
 * @param {string} [params.options.citationFormat='short']
 * @param {boolean} [params.options.includePatentNumber=false]
 * @param {string} [params.options.customTemplate='']
 * @param {string} [params.options.exhibitNumber='']
 * @param {boolean} [params.options.includeClaimNumber=false]
 * @returns {string}
 */
export function formatStyledCitation({
  rawCitation = '',
  startEntry = null,
  endEntry = null,
  patentId = null,
  patentType = PATENT_TYPE.GRANT,
  inventor = null,
  claimNumber = null,
  quote = '',
  options = {},
}) {
  const {
    citationFormat = 'short',
    includePatentNumber = false,
    customTemplate = '',
    exhibitNumber = '',
    includeClaimNumber = false,
  } = options;

  const isGrantWithEntries = Boolean(startEntry && endEntry && patentType !== PATENT_TYPE.APPLICATION);
  const shortLoc = isGrantWithEntries ? formatShortColLine(startEntry, endEntry) : rawCitation;
  const shortLocEnDash = isGrantWithEntries ? formatShortColLine(startEntry, endEntry, { enDash: true }) : rawCitation;
  const longLoc = isGrantWithEntries ? formatLongColLine(startEntry, endEntry) : rawCitation;
  const lowerLongLoc = isGrantWithEntries
    ? formatLongColLine(startEntry, endEntry, { lowercase: true, enDash: true })
    : rawCitation;

  const claimPrefix = includeClaimNumber && claimNumber ? `Claim ${claimNumber}, ` : '';
  const shortPat = buildShortPrefix(patentId, patentType);
  const cleanInventor = inventor ? inventor.trim() : '';

  let result;
  switch (citationFormat) {
    case 'long': {
      const core = `${claimPrefix}${longLoc}`;
      result = includePatentNumber && patentId ? `${shortPat}, ${core}` : core;
      break;
    }

    case 'bluebook': {
      const auth = buildBluebookPrefix(patentId, patentType);
      const core = `${claimPrefix}${lowerLongLoc}`;
      result = auth ? `${auth}, ${core}` : core;
      break;
    }

    case 'inventor': {
      const ref = cleanInventor || shortPat || patentId || '';
      const core = `${claimPrefix}${lowerLongLoc}`;
      result = ref ? `${ref}, ${core}` : core;
      break;
    }

    case 'ptab': {
      const ex = (exhibitNumber || '').trim();
      const shortDigits = getShortPatentNumber(patentId);
      const ref = ex
        ? `Ex. ${ex.replace(/^Ex\.?\s*/i, '')}`
        : shortDigits
          ? `'${shortDigits} ${patentType === PATENT_TYPE.APPLICATION ? 'pub.' : 'patent'}`
          : (patentId || '');
      const core = `${claimPrefix}${shortLocEnDash}`;
      result = ref ? `${ref}, ${core}` : core;
      break;
    }

    case 'custom': {
      const tpl = (customTemplate || '').trim() || DEFAULT_CUSTOM_TEMPLATE;
      const linesVal = isGrantWithEntries
        ? (startEntry.column === endEntry.column
            ? (startEntry.lineNumber === endEntry.lineNumber
                ? String(startEntry.lineNumber)
                : `${startEntry.lineNumber}-${endEntry.lineNumber}`)
            : `${startEntry.lineNumber}-${endEntry.column}:${endEntry.lineNumber}`)
        : '';
      const tokens = {
        inventor: cleanInventor || shortPat || patentId || '',
        shortPat: shortPat,
        fullPat: patentId || '',
        formattedPat: formatPatentNumberWithCommas(patentId || ''),
        exhibit: (exhibitNumber || '').trim() ? `Ex. ${exhibitNumber.trim().replace(/^Ex\.?\s*/i, '')}` : '',
        col: isGrantWithEntries ? String(startEntry.column) : '',
        lines: linesVal,
        colLine: shortLoc,
        longColLine: lowerLongLoc,
        para: patentType === PATENT_TYPE.APPLICATION ? rawCitation : '',
        claim: claimNumber ? `Claim ${claimNumber}` : '',
        citation: shortLoc,
        quote: cleanQuoteText(quote),
      };
      result = tpl
        .replace(/\{(\w+)\}/g, (_, key) => (key in tokens ? tokens[key] : `{${key}}`))
        .replace(/\s{2,}/g, ' ')
        .replace(/,\s*,/g, ',')
        .replace(/^,\s*|\s*,\s*$/g, '')
        .trim();
      break;
    }

    case 'short':
    default: {
      const core = `${claimPrefix}${shortLoc}`;
      result = includePatentNumber && patentId ? `${shortPat}, ${core}` : core;
      break;
    }
  }

  return result;
}

/**
 * Format a cleaned quote paired with its styled citation for pasting into briefs
 * or claim charts: `"cleaned quote" (Smith, col. 4, ll. 15–22)`.
 *
 * @param {string} quote
 * @param {string} citation
 * @returns {string}
 */
export function formatQuoteWithCitation(quote, citation) {
  const cleaned = cleanQuoteText(quote);
  if (!cleaned) return citation;
  if (!citation) return `"${cleaned}"`;
  return `"${cleaned}" (${citation})`;
}
