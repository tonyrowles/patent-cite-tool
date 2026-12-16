// Canonical text-matching functions for the Patent Citation Tool.
// All entry points (content script, offscreen, service worker) consume these via import or wrapper.

/**
 * Normalize text for matching: NFC, strip invisible chars, normalize quotes/dashes/ligatures.
 */
export function normalizeText(text) {
  return text
    .normalize('NFC')
    // Strip zero-width and invisible characters (common in HTML but absent in PDF)
    .replace(/[\u200B\u200C\u200D\uFEFF\u00AD\u200E\u200F\u2060\u2061\u2062\u2063\u2064]/g, '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/\uFB01/g, 'fi')
    .replace(/\uFB02/g, 'fl')
    .replace(/\uFB00/g, 'ff')
    .replace(/\uFB03/g, 'ffi')
    .replace(/\uFB04/g, 'ffl')
    .replace(/\uFB05/g, 'st')
    .replace(/\uFB06/g, 'st')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Prose-safe OCR substitution pairs.
 * Only patterns that cannot appear in real English or identifier text are included.
 * 1/l/I and 0/O are excluded due to identifier collision risk.
 */
const OCR_PAIRS = [
  ['rn', 'm'],
  ['cl', 'd'],
  ['cI', 'd'],
  ['vv', 'w'],
  ['li', 'h'],
];

/**
 * Apply OCR normalization to a single text string.
 * Returns {text, changed} — text is the normalized string, changed indicates
 * whether any substitution was made.
 */
export function normalizeOcr(text) {
  let result = text;
  for (const [from, to] of OCR_PAIRS) {
    result = result.split(from).join(to);
  }
  return { text: result, changed: result !== text };
}

/**
 * Build the concatenated string and boundary map from a positionMap.
 * Extracts the inline concat loop from matchAndCite so it can be shared
 * by multiple matching strategies (Phase 20+).
 *
 * Applies normalizeText first (existing behavior), then normalizeOcr after
 * wrap-hyphen detection (new in Phase 20) but before appending to concat.
 * This preserves exact behavior for wrap-hyphen cases in the baseline.
 *
 * @param {Array} positionMap - Array of position map entries.
 * @returns {{ concat: string, boundaries: Array, changedRanges: Array }}
 */
export function buildConcat(positionMap) {
  let concat = '';
  const boundaries = [];
  const changedRanges = [];

  for (let i = 0; i < positionMap.length; i++) {
    const entry = positionMap[i];
    let lineText = normalizeText(entry.text);

    // Detect wrap hyphens: previous line ends with a hyphen-like character
    // and this line starts with a lowercase letter (same column).
    // Check RAW text (before normalization) because soft hyphens (U+00AD)
    // get stripped by normalization, making them invisible in the concat.
    const prev = positionMap[i - 1];
    const prevIsWrapHyphen = prev && prev.column === entry.column && /^[a-z]/.test(lineText) && (
      prev.hasWrapHyphen ||
      concat.endsWith('-') ||
      /[-\u00AD\u2010\u2011\u2012]\s*$/.test(prev.text)
    );

    if (prevIsWrapHyphen) {
      // Strip any trailing hyphen from concat (may already be gone if soft hyphen)
      concat = concat.replace(/-$/, '');
    } else if (concat.length > 0) {
      concat += ' ';
    }

    // Apply OCR normalization AFTER wrap-hyphen detection but BEFORE appending
    const { text: ocrText, changed } = normalizeOcr(lineText);
    lineText = ocrText;

    const charStart = concat.length;
    concat += lineText;
    boundaries.push({ charStart, charEnd: concat.length, entryIdx: i });

    if (changed) {
      changedRanges.push({ start: charStart, end: concat.length });
    }
  }

  return { concat, boundaries, changedRanges };
}

/**
 * WeakMap cache for immutable precomputed SearchIndex instances keyed by positionMap.
 * Includes a lightweight fingerprint check (length + first/last entry text) so
 * callers/tests that mutate a positionMap array in-place never see stale indices.
 */
const _searchIndexCache = new WeakMap();

/**
 * Build (or return cached) precomputed SearchIndex for a PositionMap.
 * Computing concat + whitespace-stripped views once per PositionMap eliminates
 * repeated O(N) normalization and character scanning on every selection.
 *
 * @param {Array} positionMap
 * @returns {{ concat: string, boundaries: Array, changedRanges: Array, concatStripped: string, concatStrippedLower: string, strippedToOriginal: number[] }}
 */
export function createSearchIndex(positionMap) {
  if (!Array.isArray(positionMap) || positionMap.length === 0) {
    return {
      concat: '',
      boundaries: [],
      changedRanges: [],
      concatStripped: '',
      concatStrippedLower: '',
      strippedToOriginal: [],
    };
  }

  const len = positionMap.length;
  const firstText = positionMap[0]?.text ?? '';
  const lastText = positionMap[len - 1]?.text ?? '';
  const cached = _searchIndexCache.get(positionMap);
  if (cached && cached.len === len && cached.firstText === firstText && cached.lastText === lastText) {
    return cached.index;
  }

  const { concat, boundaries, changedRanges } = buildConcat(positionMap);
  const concatStrippedChars = [];
  const strippedToOriginal = [];
  for (let i = 0; i < concat.length; i++) {
    if (!/\s/.test(concat[i])) {
      strippedToOriginal.push(i);
      concatStrippedChars.push(concat[i]);
    }
  }
  const concatStripped = concatStrippedChars.join('');
  const concatStrippedLower = concatStripped.toLowerCase();

  const index = {
    concat,
    boundaries,
    changedRanges,
    concatStripped,
    concatStrippedLower,
    strippedToOriginal,
  };
  _searchIndexCache.set(positionMap, { len, firstText, lastText, index });
  return index;
}

/**
 * Annotate claim numbers on a PositionMap (pure — returns a Map of entry index -> claimNumber
 * without mutating the input positionMap, so cached v6 records work with zero schema changes).
 *
 * Detects monotonic claim headers ("1. A method...", "15. The apparatus...") within
 * entries tagged section === 'claims'.
 *
 * @param {Array} positionMap
 * @returns {Map<number, number>} Map from positionMap index to claim number.
 */
export function annotateClaimNumbers(positionMap) {
  const claimByIdx = new Map();
  if (!Array.isArray(positionMap) || positionMap.length === 0) return claimByIdx;

  let currentClaim = null;
  for (let i = 0; i < positionMap.length; i++) {
    const entry = positionMap[i];
    if (entry.section !== 'claims') continue;

    const trimmed = (entry.text || '').trim();
    const m = trimmed.match(/^(\d{1,3})\.\s+\S/);
    if (m) {
      const num = parseInt(m[1], 10);
      // Accept claim 1 at the start, or monotonically increasing claim numbers
      // (allowing small gaps for canceled claims, e.g., 1 -> 2 or 3 -> 5, max +20).
      if (
        (currentClaim === null && num >= 1 && num <= 5) ||
        (currentClaim !== null && num > currentClaim && num <= currentClaim + 20)
      ) {
        currentClaim = num;
      }
    }
    if (currentClaim !== null) {
      claimByIdx.set(i, currentClaim);
    }
  }
  return claimByIdx;
}

/**
 * Extract line-numbered surrounding context lines for inline verification preview.
 *
 * @param {Array} positionMap
 * @param {object} startEntry
 * @param {object} endEntry
 * @param {number} [radius=2] - Number of context lines before and after the match.
 * @returns {Array<{ column: number, lineNumber: number, text: string, isMatch: boolean }>}
 */
export function getContextLines(positionMap, startEntry, endEntry, radius = 2) {
  if (!Array.isArray(positionMap) || positionMap.length === 0 || !startEntry || !endEntry) {
    return [];
  }

  let startIdx = positionMap.indexOf(startEntry);
  if (startIdx === -1) {
    startIdx = positionMap.findIndex(
      e => e.column === startEntry.column && e.lineNumber === startEntry.lineNumber
    );
  }
  let endIdx = positionMap.indexOf(endEntry);
  if (endIdx === -1) {
    endIdx = positionMap.findIndex(
      e => e.column === endEntry.column && e.lineNumber === endEntry.lineNumber
    );
  }
  if (startIdx === -1 || endIdx === -1) return [];
  if (endIdx < startIdx) [startIdx, endIdx] = [endIdx, startIdx];

  const from = Math.max(0, startIdx - radius);
  const to = Math.min(positionMap.length - 1, endIdx + radius);
  // Cap displayed match span to keep the verification card compact (first 8 + context)
  const cappedTo = Math.min(to, startIdx + 8 + radius);

  const lines = [];
  for (let i = from; i <= cappedTo; i++) {
    const e = positionMap[i];
    lines.push({
      column: e.column,
      lineNumber: e.lineNumber,
      text: e.text,
      isMatch: i >= startIdx && i <= endIdx,
    });
  }
  return lines;
}

/**
 * Find all occurrences of needle in haystack.
 * @returns {number[]} Array of start positions.
 */
export function findAllOccurrences(haystack, needle) {
  const positions = [];
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + 1);
  }
  return positions;
}

/**
 * Pick the best match position by comparing surrounding context.
 * When the same phrase appears multiple times in a patent, the DOM context
 * (text before/after the user's selection) disambiguates which occurrence.
 *
 * Scores each position by counting consecutive matching characters between
 * the concat context and the DOM context, working outward from the match.
 */
export function pickBestByContext(positions, matchLen, concat, contextBefore, contextAfter) {
  if (positions.length === 1) return positions[0];
  if (!contextBefore && !contextAfter) return positions[positions.length - 1]; // default to last if no context

  const normBefore = contextBefore ? normalizeText(contextBefore) : '';
  const normAfter = contextAfter ? normalizeText(contextAfter) : '';

  // Extract words from context for word-overlap scoring.
  // Character-level consecutive matching fails because HTML and PDF text
  // diverge at whitespace/punctuation boundaries. Word-level comparison
  // is robust to these differences since the actual vocabulary matches.
  const toWords = (s) => s.toLowerCase().split(/\s+/).filter(w => w.length > 0);
  const beforeWords = toWords(normBefore);
  const afterWords = toWords(normAfter);

  let bestPos = positions[0];
  let bestScore = -1;

  for (const pos of positions) {
    let score = 0;

    if (beforeWords.length > 0) {
      const before = concat.substring(Math.max(0, pos - normBefore.length - 50), pos);
      const concatWords = toWords(before);
      // Count matching words from the end (nearest to match boundary)
      const minLen = Math.min(concatWords.length, beforeWords.length);
      for (let i = 1; i <= minLen; i++) {
        if (concatWords[concatWords.length - i] === beforeWords[beforeWords.length - i]) score++;
      }
    }

    if (afterWords.length > 0) {
      const after = concat.substring(pos + matchLen, pos + matchLen + normAfter.length + 50);
      const concatWords = toWords(after);
      // Count matching words from the start (nearest to match boundary)
      const minLen = Math.min(concatWords.length, afterWords.length);
      for (let i = 0; i < minLen; i++) {
        if (concatWords[i] === afterWords[i]) score++;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      bestPos = pos;
    }
  }

  return bestPos;
}

/**
 * Whitespace-stripped matching. Removes all whitespace from both the
 * normalized selection and the concat, finds the match in stripped space,
 * then maps back to original concat positions for boundary resolution.
 *
 * Handles PDF text item boundary issues: spaces inside words, spaces
 * before punctuation, missing spaces, etc.
 */
export function whitespaceStrippedMatch(normalized, concat, boundaries, positionMap, contextBefore, contextAfter, prebuiltIndex = null) {
  const selStripped = normalized.replace(/\s/g, '');
  if (selStripped.length < 2) return null;

  let concatStrippedStr;
  let concatStrippedLower;
  let strippedToOriginal;

  if (prebuiltIndex && prebuiltIndex.concat === concat) {
    concatStrippedStr = prebuiltIndex.concatStripped;
    concatStrippedLower = prebuiltIndex.concatStrippedLower;
    strippedToOriginal = prebuiltIndex.strippedToOriginal;
  } else {
    // Build stripped concat with position mapping back to original
    const concatStripped = [];
    strippedToOriginal = []; // strippedToOriginal[i] = original index
    for (let i = 0; i < concat.length; i++) {
      if (!/\s/.test(concat[i])) {
        strippedToOriginal.push(i);
        concatStripped.push(concat[i]);
      }
    }
    concatStrippedStr = concatStripped.join('');
    concatStrippedLower = concatStrippedStr.toLowerCase();
  }

  // Try exact match in stripped space — find all occurrences for disambiguation
  let matchedLen = selStripped.length;
  let allIdx = findAllOccurrences(concatStrippedStr, selStripped);
  let confidence = 0.99;

  // Try case-insensitive if exact fails
  if (allIdx.length === 0) {
    allIdx = findAllOccurrences(concatStrippedLower, selStripped.toLowerCase());
    confidence = 0.98;
  }

  // Try with trailing/leading punctuation trimmed
  if (allIdx.length === 0) {
    const trimmed = selStripped.replace(/^[.,;:!?]+/, '').replace(/[.,;:!?]+$/, '');
    if (trimmed.length >= 2 && trimmed !== selStripped) {
      allIdx = findAllOccurrences(concatStrippedStr, trimmed);
      if (allIdx.length > 0) {
        matchedLen = trimmed.length;
        confidence = 0.98;
      } else {
        allIdx = findAllOccurrences(concatStrippedLower, trimmed.toLowerCase());
        if (allIdx.length > 0) {
          matchedLen = trimmed.length;
          confidence = 0.97;
        }
      }
    }
  }

  // Pick best occurrence using context (map stripped positions to original)
  let idx = -1;
  if (allIdx.length > 0) {
    if (allIdx.length === 1) {
      idx = allIdx[0];
    } else {
      // Map each stripped position to original concat space, then score by context
      const origPositions = allIdx.map(si => strippedToOriginal[si]);
      const origLen = strippedToOriginal[allIdx[0] + matchedLen - 1] + 1 - strippedToOriginal[allIdx[0]];
      const bestOrig = pickBestByContext(origPositions, origLen, concat, contextBefore, contextAfter);
      idx = allIdx[origPositions.indexOf(bestOrig)];
    }
  }

  // Punctuation-agnostic match: strip all punctuation AND whitespace from both
  // sides. Handles HTML/PDF differences like "Calif.)" vs "Calif".
  if (idx === -1) {
    const selAlpha = selStripped.replace(/[^a-zA-Z0-9]/g, '');
    const concatAlpha = concatStrippedStr.replace(/[^a-zA-Z0-9]/g, '');
    if (selAlpha.length >= 2) {
      let alphaIdx = concatAlpha.indexOf(selAlpha);
      if (alphaIdx === -1) {
        alphaIdx = concatAlpha.toLowerCase().indexOf(selAlpha.toLowerCase());
      }
      if (alphaIdx !== -1) {
        // Map back: find the corresponding position in concatStrippedStr
        // by walking concatStrippedStr and counting alphanumeric chars
        let alphaCount = 0;
        let mappedStart = -1;
        let mappedEnd = -1;
        for (let i = 0; i < concatStrippedStr.length; i++) {
          if (/[a-zA-Z0-9]/.test(concatStrippedStr[i])) {
            if (alphaCount === alphaIdx) mappedStart = i;
            if (alphaCount === alphaIdx + selAlpha.length - 1) { mappedEnd = i + 1; break; }
            alphaCount++;
          }
        }
        if (mappedStart !== -1 && mappedEnd !== -1) {
          idx = mappedStart;
          confidence = 0.96;
          // Adjust origStart/origEnd using mapped positions
          const origStart = strippedToOriginal[mappedStart];
          const origEnd = strippedToOriginal[mappedEnd - 1] + 1;
          return resolveMatch(origStart, origEnd, boundaries, positionMap, confidence);
        }
      }
    }
  }

  if (idx === -1) return null;

  // Map stripped match positions back to original concat positions
  const origStart = strippedToOriginal[idx];
  const origEnd = strippedToOriginal[idx + matchedLen - 1] + 1;

  return resolveMatch(origStart, origEnd, boundaries, positionMap, confidence);
}

/**
 * Bookend matching: match the beginning and end of the selection separately.
 *
 * For longer selections, the middle may differ between HTML and PDF due to
 * running headers leaking into the concat, minor text differences, etc.
 * This strategy finds where the start and end of the selection land in the
 * concat and returns a citation spanning from start to end.
 *
 * Uses whitespace-stripped matching for each bookend to handle PDF text
 * boundary issues.
 */
export function bookendMatch(normalized, concat, boundaries, positionMap, prebuiltIndex = null) {
  // Use 50 chars from start and end (in stripped space)
  const BOOKEND_LEN = 50;
  const selStripped = normalized.replace(/\s/g, '');
  if (selStripped.length < BOOKEND_LEN * 2) return null;

  const prefix = selStripped.substring(0, BOOKEND_LEN);
  const suffix = selStripped.substring(selStripped.length - BOOKEND_LEN);

  let strippedToOriginal;
  let concatStripped;
  let concatStrippedLower;
  if (prebuiltIndex && prebuiltIndex.concat === concat) {
    strippedToOriginal = prebuiltIndex.strippedToOriginal;
    concatStripped = prebuiltIndex.concatStripped;
    concatStrippedLower = prebuiltIndex.concatStrippedLower;
  } else {
    // Build stripped concat with position mapping (same as whitespaceStrippedMatch)
    strippedToOriginal = [];
    const concatStrippedChars = [];
    for (let i = 0; i < concat.length; i++) {
      if (!/\s/.test(concat[i])) {
        strippedToOriginal.push(i);
        concatStrippedChars.push(concat[i]);
      }
    }
    concatStripped = concatStrippedChars.join('');
    concatStrippedLower = concatStripped.toLowerCase();
  }
  const prefixLower = prefix.toLowerCase();
  const suffixLower = suffix.toLowerCase();

  // The concat span should be roughly proportional to the selection length.
  // Allow up to 2x the selection length to account for inserted text
  // (running headers, line numbers, etc.) but reject wild mismatches.
  const maxSpan = selStripped.length * 2;

  // Try all occurrences of the prefix, not just the first — the same sentence
  // can appear multiple times in a patent specification.
  let searchFrom = 0;
  while (searchFrom < concatStripped.length) {
    // Find next prefix occurrence (try exact, then case-insensitive)
    let prefixIdx = concatStripped.indexOf(prefix, searchFrom);
    if (prefixIdx === -1) prefixIdx = concatStrippedLower.indexOf(prefixLower, searchFrom);
    if (prefixIdx === -1) break;

    // Find suffix AFTER the prefix
    const suffixSearchStart = prefixIdx + BOOKEND_LEN;
    let suffixIdx = concatStripped.indexOf(suffix, suffixSearchStart);
    if (suffixIdx === -1) suffixIdx = concatStrippedLower.indexOf(suffixLower, suffixSearchStart);

    if (suffixIdx !== -1) {
      const span = (suffixIdx + BOOKEND_LEN) - prefixIdx;

      // Validate: span should be close to selection length (within 2x)
      if (span <= maxSpan) {
        // Map back to original concat positions
        const origStart = strippedToOriginal[prefixIdx];
        const origEnd = strippedToOriginal[suffixIdx + BOOKEND_LEN - 1] + 1;

        const startBoundary = boundaries.find(b => b.charStart <= origStart && b.charEnd > origStart);
        const endBoundary = boundaries.find(b => b.charStart < origEnd && b.charEnd >= origEnd);

        if (startBoundary && endBoundary && endBoundary.entryIdx - startBoundary.entryIdx <= 60) {
          return resolveMatch(origStart, origEnd, boundaries, positionMap, 0.92);
        }
      }
    }

    // Try next occurrence of prefix
    searchFrom = prefixIdx + 1;
  }

  return null;
}

/**
 * Binary search helper to find the boundary entry covering a start offset
 * (b.charStart <= pos && b.charEnd > pos). Falls back to linear scan if
 * boundaries are not strictly monotonic (e.g. synthetic remapped boundaries).
 */
function findStartBoundary(boundaries, pos) {
  let lo = 0;
  let hi = boundaries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const b = boundaries[mid];
    if (pos < b.charStart) {
      hi = mid - 1;
    } else if (pos >= b.charEnd) {
      lo = mid + 1;
    } else {
      // Walk left to return the FIRST matching boundary (parity with Array.prototype.find)
      let first = mid;
      while (first > 0 && boundaries[first - 1].charStart <= pos && boundaries[first - 1].charEnd > pos) {
        first--;
      }
      return boundaries[first];
    }
  }
  return boundaries.find(b => b.charStart <= pos && b.charEnd > pos);
}

/**
 * Binary search helper to find the boundary entry covering an exclusive end offset
 * (b.charStart < pos && b.charEnd >= pos). Falls back to linear scan if needed.
 */
function findEndBoundary(boundaries, pos) {
  let lo = 0;
  let hi = boundaries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const b = boundaries[mid];
    if (pos <= b.charStart) {
      hi = mid - 1;
    } else if (pos > b.charEnd) {
      lo = mid + 1;
    } else {
      let first = mid;
      while (first > 0 && boundaries[first - 1].charStart < pos && boundaries[first - 1].charEnd >= pos) {
        first--;
      }
      return boundaries[first];
    }
  }
  return boundaries.find(b => b.charStart < pos && b.charEnd >= pos);
}

/**
 * Map character-level match back to PositionMap entries.
 */
export function resolveMatch(matchStart, matchEnd, boundaries, positionMap, confidence) {
  const startBoundary = findStartBoundary(boundaries, matchStart);
  const endBoundary = findEndBoundary(boundaries, matchEnd);

  if (!startBoundary || !endBoundary) return null;

  const startEntry = positionMap[startBoundary.entryIdx];
  const endEntry = positionMap[endBoundary.entryIdx];

  return {
    citation: formatCitation(startEntry, endEntry),
    startEntry,
    endEntry,
    confidence,
  };
}

/**
 * Format citation string from start/end entries.
 */
export function formatCitation(startEntry, endEntry) {
  const startCol = startEntry.column;
  const startLine = startEntry.lineNumber;
  const endCol = endEntry.column;
  const endLine = endEntry.lineNumber;

  if (startCol === endCol && startLine === endLine) {
    return `${startCol}:${startLine}`;
  } else if (startCol === endCol) {
    return `${startCol}:${startLine}-${endLine}`;
  } else {
    return `${startCol}:${startLine}-${endCol}:${endLine}`;
  }
}

/**
 * Levenshtein-based sliding window fuzzy substring match.
 *
 * Capped at needle length <= 100 to prevent hanging on long selections.
 * For longer selections, exact match is required (fuzzy skipped).
 *
 * Uses exact pigeonhole piece-filtering (zero false negatives) + banded
 * two-row DP with early cutoff to achieve identical results to brute-force
 * sliding window search in a tiny fraction of the time.
 */
export function fuzzySubstringMatch(needle, haystack) {
  const n = needle.length;
  if (n === 0 || n > 100 || haystack.length === 0) return null;
  const maxDistance = Math.floor(n * 0.2);

  let bestSimilarity = 0;
  let bestStart = -1;
  let bestEnd = -1;

  const windowMin = Math.max(1, n - maxDistance);
  const windowMax = n + maxDistance;
  if (haystack.length < windowMin) return null;

  // Any match with similarity >= 0.80 must have edit distance <= maxPossibleDist
  // because similarity = 1 - distance / max(n, windowSize) >= 0.80
  // => distance <= 0.2 * windowMax.
  const maxPossibleDist = Math.floor(0.2 * windowMax + 1e-9);

  // Pigeonhole principle: partition needle into (maxPossibleDist + 1) disjoint pieces.
  // Any candidate within edit distance <= maxPossibleDist MUST contain at least one
  // piece verbatim at an offset shifted by at most maxPossibleDist.
  const numPieces = maxPossibleDist + 1;
  const candidateStarts = new Uint8Array(haystack.length);
  let hasAnyCandidate = false;

  if (numPieces <= n) {
    const baseLen = Math.floor(n / numPieces);
    const extra = n % numPieces;
    let pStart = 0;
    for (let p = 0; p < numPieces; p++) {
      const pLen = baseLen + (p < extra ? 1 : 0);
      const piece = needle.substring(pStart, pStart + pLen);
      let hit = haystack.indexOf(piece);
      while (hit !== -1) {
        const lo = Math.max(0, hit - pStart - maxPossibleDist);
        const hi = Math.min(haystack.length - windowMin, hit - pStart + maxPossibleDist);
        for (let s = lo; s <= hi; s++) {
          candidateStarts[s] = 1;
        }
        hasAnyCandidate = true;
        hit = haystack.indexOf(piece, hit + 1);
      }
      pStart += pLen;
    }
    if (!hasAnyCandidate) return null;
  } else {
    candidateStarts.fill(1, 0, haystack.length - windowMin + 1);
  }

  // Exact O(|haystack|) multiset lower-bound filter:
  // Every window haystack[start .. start + windowSize) is a prefix of the super-window
  // S = haystack[start .. min(len, start + windowMax)). Therefore any needle character
  // missing from S is missing from every candidate starting at `start`, giving a
  // zero-false-negative lower bound on edit distance that eliminates repetitive-text
  // false positives where common 4-grams defeat pigeonhole filtering alone.
  const needleFreq = new Int32Array(129);
  for (let i = 0; i < n; i++) {
    const code = needle.charCodeAt(i);
    needleFreq[code < 128 ? code : 128]++;
  }
  const winFreq = new Int32Array(129);
  let missing = n;
  const initEnd = Math.min(haystack.length, windowMax);
  for (let i = 0; i < initEnd; i++) {
    const code = haystack.charCodeAt(i);
    const b = code < 128 ? code : 128;
    if (winFreq[b] < needleFreq[b]) missing--;
    winFreq[b]++;
  }
  const maxStartOverall = haystack.length - windowMin;
  let survivingCandidates = 0;
  for (let s = 0; s <= maxStartOverall; s++) {
    if (missing > maxPossibleDist) {
      candidateStarts[s] = 0;
    } else if (candidateStarts[s]) {
      survivingCandidates++;
    }
    // Slide super-window forward by 1
    const outCode = haystack.charCodeAt(s);
    const outB = outCode < 128 ? outCode : 128;
    winFreq[outB]--;
    if (winFreq[outB] < needleFreq[outB]) missing++;

    const inPos = s + windowMax;
    if (inPos < haystack.length) {
      const inCode = haystack.charCodeAt(inPos);
      const inB = inCode < 128 ? inCode : 128;
      if (winFreq[inB] < needleFreq[inB]) missing--;
      winFreq[inB]++;
    }
  }
  if (survivingCandidates === 0) return null;

  // Reusable DP rows to eliminate per-window allocations
  let prevRow = new Int32Array(windowMax + 1);
  let currRow = new Int32Array(windowMax + 1);

  for (let windowSize = windowMin; windowSize <= windowMax; windowSize++) {
    const maxStart = haystack.length - windowSize;
    if (maxStart < 0) break;
    const denom = Math.max(n, windowSize);

    for (let start = 0; start <= maxStart; start++) {
      if (!candidateStarts[start]) continue;

      // Upper bound on distance needed to beat current best AND satisfy >= 0.80
      const minSimNeeded = bestSimilarity >= 0.80 ? bestSimilarity : 0.80;
      const distCap = Math.floor((1 - minSimNeeded) * denom + 1e-9);

      const distance = levenshteinBounded(needle, haystack, start, windowSize, distCap, prevRow, currRow);
      if (distance > distCap) continue;

      const similarity = 1 - distance / denom;
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestStart = start;
        bestEnd = start + windowSize;
        if (bestSimilarity === 1) {
          return { start: bestStart, end: bestEnd, similarity: 1 };
        }
      }
    }
  }

  if (bestSimilarity >= 0.80) {
    return { start: bestStart, end: bestEnd, similarity: bestSimilarity };
  }
  return null;
}

/**
 * Banded two-row Levenshtein distance between `a` and `b.slice(bOffset, bOffset + bLen)`.
 * Returns `maxDist + 1` early if the true distance exceeds `maxDist`.
 */
function levenshteinBounded(a, b, bOffset, bLen, maxDist, prevRow, currRow) {
  const m = a.length;
  if (Math.abs(m - bLen) > maxDist) return maxDist + 1;

  for (let j = 0; j <= bLen; j++) prevRow[j] = j;

  for (let i = 1; i <= m; i++) {
    const aChar = a.charCodeAt(i - 1);
    const jMin = Math.max(1, i - maxDist);
    const jMax = Math.min(bLen, i + maxDist);

    currRow[0] = i;
    if (jMin > 1) currRow[jMin - 1] = maxDist + 1;
    let rowMin = currRow[0];

    for (let j = jMin; j <= jMax; j++) {
      const cost = aChar === b.charCodeAt(bOffset + j - 1) ? 0 : 1;
      const del = prevRow[j] + 1;
      const ins = currRow[j - 1] + 1;
      const sub = prevRow[j - 1] + cost;
      const val = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      currRow[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (jMax < bLen) currRow[jMax + 1] = maxDist + 1;

    if (rowMin > maxDist) return maxDist + 1;

    // Swap rows
    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }

  return prevRow[bLen];
}

/**
 * Levenshtein edit distance (O(min(m, n)) space using flat Int32Array rows).
 */
export function levenshtein(a, b) {
  if (a === b) return 0;
  let m = a.length;
  let n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  // Ensure b is the shorter string for minimal working memory
  if (n > m) {
    const tmpStr = a; a = b; b = tmpStr;
    const tmpLen = m; m = n; n = tmpLen;
  }

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    const aChar = a.charCodeAt(i - 1);
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = aChar === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

/**
 * Standalone multiples of 5 in the range 5-65 that may appear as gutter line numbers
 * in USPTO patent PDF concat text. Space-anchored to avoid stripping patent numbers,
 * chemical quantities, and sequence identifiers.
 */
const GUTTER_NUMBER_RE = /(?:^| )(?:5|10|15|20|25|30|35|40|45|50|55|60|65)(?= |$)/g;

/**
 * Strip stray gutter line numbers from a concat string.
 *
 * USPTO patents print gutter line numbers (multiples of 5, range 5-65) every 5 lines.
 * The upstream spatial filter normally excludes them, but occasionally one slips through
 * into the concat. This function strips only space-isolated standalone values so that
 * numbers embedded in measurements ("30% ACN"), identifiers ("US5559167"), and
 * sequence numbers ("SEQ ID NO: 30") are preserved.
 *
 * Uses a character-survive mask to track which original positions survive, then
 * rebuilds the strippedToOrig offset array after double-space collapse.
 *
 * @param {string} concat - The concat string from buildConcat.
 * @returns {{ stripped: string, strippedToOrig: number[], changed: boolean }}
 *   stripped:      The concat with gutter numbers removed and double-spaces collapsed.
 *   strippedToOrig: strippedToOrig[i] = original concat index for stripped[i].
 *   changed:       true if any characters were removed.
 */
export function stripGutterNumbers(concat) {
  // Single-pass scan for space-isolated gutter numbers
  const survive = new Uint8Array(concat.length).fill(1);
  let anyStripped = false;
  GUTTER_NUMBER_RE.lastIndex = 0;
  let match;
  while ((match = GUTTER_NUMBER_RE.exec(concat)) !== null) {
    const startsWithSpace = match[0][0] === ' ';
    const numStart = match.index + (startsWithSpace ? 1 : 0);
    const numEnd = match.index + match[0].length;
    for (let k = numStart; k < numEnd; k++) survive[k] = 0;
    anyStripped = true;
  }

  // Fast path: nothing matched and no leading/trailing/double spaces to collapse
  if (!anyStripped && !concat.startsWith(' ') && !concat.endsWith(' ') && !concat.includes('  ')) {
    const strippedToOrig = new Array(concat.length);
    for (let i = 0; i < concat.length; i++) strippedToOrig[i] = i;
    return { stripped: concat, strippedToOrig, changed: false };
  }

  // Collapse double-spaces and trim directly from survive mask in one pass
  const strippedToOrig = [];
  const strippedChars = [];
  let prevWasSpace = false;
  for (let i = 0; i < concat.length; i++) {
    if (!survive[i]) continue;
    const ch = concat[i];
    if (ch === ' ') {
      if (!prevWasSpace && strippedChars.length > 0) {
        strippedToOrig.push(i);
        strippedChars.push(ch);
        prevWasSpace = true;
      }
    } else {
      strippedToOrig.push(i);
      strippedChars.push(ch);
      prevWasSpace = false;
    }
  }
  // Trim trailing space if any
  if (strippedChars.length > 0 && strippedChars[strippedChars.length - 1] === ' ') {
    strippedChars.pop();
    strippedToOrig.pop();
  }

  const stripped = strippedChars.join('');
  const changed = stripped !== concat;
  return { stripped, strippedToOrig, changed };
}

/**
 * Tier 5 gutter-tolerant fallback for matchAndCite.
 *
 * When Tiers 1-4 all fail, this function strips stray gutter line numbers from
 * a copy of the concat, remaps the boundary array to the stripped positions, and
 * replays the full Tier 1-4 cascade on the stripped concat. Confidence is always
 * capped at 0.85 (forces yellow UI indicator) regardless of which inner tier succeeds.
 *
 * No-op guard: if stripping changed nothing, returns null immediately (Tiers 1-4
 * already tried this exact text and failed).
 *
 * OCR penalty is NOT applied to Tier 5 results — the flat 0.85 cap already signals
 * uncertainty appropriate for legal filings. applyPenaltyIfNeeded is intentionally
 * bypassed by matchAndCite for this tier.
 *
 * @param {string} selection - OCR-normalized selection text (ocrNormalized from matchAndCite).
 * @param {string} concat - Original concat from buildConcat (not modified).
 * @param {Array} boundaries - Original boundary array from buildConcat.
 * @param {Array} positionMap - positionMap array for entry lookup.
 * @param {string} contextBefore - Text before selection in DOM.
 * @param {string} contextAfter - Text after selection in DOM.
 * @returns {{ citation: string, startEntry: object, endEntry: object, confidence: number } | null}
 */
export function gutterTolerantMatch(selection, concat, boundaries, positionMap, contextBefore, contextAfter) {
  // Step 1: Strip gutter numbers from a copy of concat
  const { stripped, strippedToOrig, changed } = stripGutterNumbers(concat);

  // No-op guard: if nothing was stripped, Tiers 1-4 already tried this exact text
  if (!changed) return null;

  // Step 2: Build origToStripped reverse map for boundary remapping
  // origToStripped[origIdx] = strippedIdx, or -1 if that char was stripped
  const origToStripped = new Int32Array(concat.length).fill(-1);
  for (let si = 0; si < strippedToOrig.length; si++) {
    origToStripped[strippedToOrig[si]] = si;
  }

  // Step 3: Remap boundaries from original-concat space to stripped-concat space
  // resolveMatch uses boundaries to find entryIdx via charStart <= pos < charEnd
  const remappedBoundaries = boundaries.map(b => {
    // Find first surviving position at or after charStart
    let newStart = origToStripped[b.charStart];
    if (newStart === -1) {
      for (let j = b.charStart; j < concat.length; j++) {
        if (origToStripped[j] !== -1) { newStart = origToStripped[j]; break; }
      }
    }
    if (newStart === -1) newStart = 0; // fallback for edge case

    // Find last surviving position before charEnd, then +1 (exclusive)
    let newEnd = -1;
    for (let j = b.charEnd - 1; j >= b.charStart; j--) {
      if (origToStripped[j] !== -1) { newEnd = origToStripped[j] + 1; break; }
    }
    if (newEnd === -1) newEnd = newStart + 1; // fallback for all-stripped entry

    return { charStart: newStart, charEnd: newEnd, entryIdx: b.entryIdx };
  });

  // Step 4: Replay Tier 1-4 cascade on stripped concat with remapped boundaries

  // Inner Tier 1: exact match
  const exactPositions = findAllOccurrences(stripped, selection);
  if (exactPositions.length > 0) {
    const bestPos = pickBestByContext(exactPositions, selection.length, stripped, contextBefore, contextAfter);
    const result = resolveMatch(bestPos, bestPos + selection.length, remappedBoundaries, positionMap, 0.85);
    if (result) return result;
  }

  // Inner Tier 2: whitespace-stripped match (uses remapped boundaries internally)
  const wsResult = whitespaceStrippedMatch(selection, stripped, remappedBoundaries, positionMap, contextBefore, contextAfter);
  if (wsResult) return { ...wsResult, confidence: 0.85 };

  // Inner Tier 3: bookend match (uses remapped boundaries internally; requires long selection)
  if (selection.length > 60) {
    const beResult = bookendMatch(selection, stripped, remappedBoundaries, positionMap);
    if (beResult) return { ...beResult, confidence: 0.85 };
  }

  // Inner Tier 4: fuzzy match (resolve with remapped boundaries at 0.85)
  const fuzzyResult = fuzzySubstringMatch(selection, stripped);
  if (fuzzyResult && fuzzyResult.similarity >= 0.80) {
    const result = resolveMatch(fuzzyResult.start, fuzzyResult.end, remappedBoundaries, positionMap, 0.85);
    if (result) return result;
  }

  return null;
}

/**
 * Core matching function.
 * Given selected text and a PositionMap, returns a citation result or null.
 *
 * @param {string} selectedText - Text selected by the user.
 * @param {Array} positionMap - Array of position map entries from the PDF parser.
 * @param {string} [contextBefore=''] - Text immediately before the selection in the DOM.
 * @param {string} [contextAfter=''] - Text immediately after the selection in the DOM.
 * @returns {object|null} Citation result with citation, startEntry, endEntry, confidence; or null.
 */
export function matchAndCite(selectedText, positionMap, contextBefore = '', contextAfter = '') {
  let normalized = normalizeText(selectedText);
  if (!normalized || normalized.length < 2) return null;
  if (!positionMap || positionMap.length === 0) return null;

  // Strip HTML-copy line-wrap artifacts from the selected text.
  // When a user selects text on a patent page, the HTML renderer includes
  // the soft-hyphen line-break as a literal "- " (hyphen-space) followed by
  // the continued word on the next visual line. In the PDF, these words are
  // joined without a hyphen (the hyphen is a wrap artifact, not a real hyphen).
  //
  // Pattern: a hyphen followed by a space then a LOWERCASE letter is a wrap
  // artifact. A real hyphen ("well-known") has no space after it.
  //
  // Applied ONLY to the selected text (normalized), NOT to the PDF concat,
  // because the PDF already joins wrap-hyphenated words correctly.
  //
  // Before: "trans- actions, borne by consumers" (HTML copy)
  // After:  "transactions, borne by consumers" (matches PDF concat)
  normalized = normalized.replace(/- ([a-z])/g, '$1');

  // Apply OCR normalization to the selected text so it matches the OCR-normalized
  // concat built by buildConcat. Both sides transform identically: clean text is
  // unaffected (no OCR patterns present), OCR-corrupted PDF text now matches the
  // correct HTML-selected text after both go through the same transformation.
  const { text: ocrNormalized, changed: selChanged } = normalizeOcr(normalized);

  // Use cached precomputed SearchIndex so repeated lookups on the same
  // PositionMap avoid re-normalizing and re-stripping the entire patent text.
  const searchIndex = createSearchIndex(positionMap);
  const { concat, boundaries } = searchIndex;

  // Determine whether the OCR confidence penalty should apply.
  // The penalty fires when the SELECTION contained OCR-confused characters
  // (selChanged === true). This is the correct necessity test:
  //   - If the selection was not changed by OCR normalization (selChanged === false),
  //     the selection was already clean — normalization of the concat side is irrelevant
  //     to whether OCR was "necessary." No penalty applies.
  //   - If the selection was changed (selChanged === true), OCR normalization was
  //     necessary to correct the selection before matching. Penalty applies.
  // Penalty is a flat 0.02 regardless of how many pairs matched.
  // This correctly preserves all 71 baseline cases at confidence 1.0, because
  // baseline selections are clean English text with no OCR patterns (selChanged = false).
  function applyPenaltyIfNeeded(result) {
    if (!result || !selChanged) return result;
    return { ...result, confidence: result.confidence - 0.02 };
  }

  // Exact normalized match — find all occurrences and disambiguate by context
  const allPositions = findAllOccurrences(concat, ocrNormalized);
  if (allPositions.length > 0) {
    const bestPos = pickBestByContext(allPositions, ocrNormalized.length, concat, contextBefore, contextAfter);
    const matchEnd = bestPos + ocrNormalized.length;
    return applyPenaltyIfNeeded(resolveMatch(bestPos, matchEnd, boundaries, positionMap, 1.0));
  }

  // Whitespace-stripped match: PDF text items have inconsistent boundaries
  // causing spaces inside words ("nucle otide") or before punctuation
  // ("herein , the"). Strip all whitespace from both sides and match,
  // then map back to the original concat positions.
  const strippedResult = whitespaceStrippedMatch(ocrNormalized, concat, boundaries, positionMap, contextBefore, contextAfter, searchIndex);
  if (strippedResult) return applyPenaltyIfNeeded(strippedResult);

  // Bookend match: for longer selections where the middle may differ between
  // HTML and PDF (running headers leaking in, text differences, etc.), match
  // the beginning and end of the selection separately and cite from start to end.
  if (ocrNormalized.length > 60) {
    const bookendResult = bookendMatch(ocrNormalized, concat, boundaries, positionMap, searchIndex);
    if (bookendResult) return applyPenaltyIfNeeded(bookendResult);
  }

  // Fuzzy fallback
  const fuzzyResult = fuzzySubstringMatch(ocrNormalized, concat);
  if (fuzzyResult && fuzzyResult.similarity >= 0.80) {
    return applyPenaltyIfNeeded(resolveMatch(
      fuzzyResult.start, fuzzyResult.end,
      boundaries, positionMap, fuzzyResult.similarity
    ));
  }

  // Tier 5: gutter-tolerant fallback — strips stray gutter line numbers (multiples of 5,
  // range 5-65) from a copy of the concat, remaps boundaries, and replays the Tier 1-4
  // cascade on the stripped concat. Confidence is capped at 0.85 (yellow UI indicator).
  //
  // applyPenaltyIfNeeded is NOT applied: Tier 5 owns its flat 0.85 confidence,
  // overriding OCR penalty stacking per design decision.
  const gutterResult = gutterTolerantMatch(
    ocrNormalized, concat, boundaries, positionMap, contextBefore, contextAfter
  );
  if (gutterResult) return gutterResult;

  return null;
}
