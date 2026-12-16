export {
  matchAndCite, normalizeText, formatCitation,
  whitespaceStrippedMatch, bookendMatch, resolveMatch,
  fuzzySubstringMatch, levenshtein, findAllOccurrences, pickBestByContext,
  normalizeOcr, buildConcat, stripGutterNumbers, gutterTolerantMatch,
  createSearchIndex, annotateClaimNumbers, getContextLines,
} from './shared/matching.js';
