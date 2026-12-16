/**
 * Reverse citation lookup: parse a human-written patent citation
 * ("5:12-14", "Col. 5, ll. 12–14", "3:60-4:5", "¶ [0045]", "para. 45")
 * and resolve it against a PositionMap to recover the exact patent text and
 * surrounding context lines.
 *
 * Pure module — no DOM, no browser APIs.
 */

/**
 * Parse a user-entered citation string into a structured locator.
 *
 * Supported forms:
 *   - Column/line short:      "5:12", "5:12-14", "5:12–14", "3:60-4:5"
 *   - Column/line long:       "Col. 5, l. 12", "col. 5, ll. 12-14",
 *                             "column 5, lines 12 to 14",
 *                             "Col. 3, l. 60 – Col. 4, l. 5"
 *   - Paragraph (apps):       "¶ [0045]", "[0045]", "[0045]-[0047]",
 *                             "para. 45", "paragraph 0045"
 *
 * Optional leading prefixes like "Smith, " or "'642 Pat., " or "U.S. Pat. No. 11,427,642, "
 * are automatically ignored.
 *
 * @param {string} input
 * @returns {{ type: 'col-line', startCol: number, startLine: number, endCol: number, endLine: number }
 *          | { type: 'paragraph', startPara: string, endPara: string }
 *          | null}
 */
export function parseCitationQuery(input) {
  if (!input || typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;

  // 1. Cross-column long form: "Col. 3, l. 60 – Col. 4, l. 5" / "col 3 line 60 to col 4 line 5"
  const crossLong = s.match(
    /\bcol(?:umn)?\.?\s*(\d{1,4})\s*,?\s*(?:ll?\.?|lines?)\s*(\d{1,3})\s*(?:[-–—]|to)\s*col(?:umn)?\.?\s*(\d{1,4})\s*,?\s*(?:ll?\.?|lines?)\s*(\d{1,3})\b/i
  );
  if (crossLong) {
    const startCol = parseInt(crossLong[1], 10);
    const startLine = parseInt(crossLong[2], 10);
    const endCol = parseInt(crossLong[3], 10);
    const endLine = parseInt(crossLong[4], 10);
    if (isValidColLine(startCol, startLine, endCol, endLine)) {
      return { type: 'col-line', startCol, startLine, endCol, endLine };
    }
  }

  // 2. Same-column long form: "Col. 5, ll. 12-14", "col. 5, l. 12", "column 5 lines 12 to 14"
  const sameLong = s.match(
    /\bcol(?:umn)?\.?\s*(\d{1,4})\s*,?\s*(?:ll?\.?|lines?)\s*(\d{1,3})(?:\s*(?:[-–—]|to)\s*(\d{1,3}))?\b/i
  );
  if (sameLong) {
    const col = parseInt(sameLong[1], 10);
    const startLine = parseInt(sameLong[2], 10);
    const endLine = sameLong[3] ? parseInt(sameLong[3], 10) : startLine;
    if (isValidColLine(col, startLine, col, endLine)) {
      return { type: 'col-line', startCol: col, startLine, endCol: col, endLine };
    }
  }

  // 3. Cross-column short form: "3:60-4:5" or "3:60–4:5"
  const crossShort = s.match(/\b(\d{1,4})\s*:\s*(\d{1,3})\s*[-–—]\s*(\d{1,4})\s*:\s*(\d{1,3})\b/);
  if (crossShort) {
    const startCol = parseInt(crossShort[1], 10);
    const startLine = parseInt(crossShort[2], 10);
    const endCol = parseInt(crossShort[3], 10);
    const endLine = parseInt(crossShort[4], 10);
    if (isValidColLine(startCol, startLine, endCol, endLine)) {
      return { type: 'col-line', startCol, startLine, endCol, endLine };
    }
  }

  // 4. Same-column short form: "5:12-14" or "5:12"
  const sameShort = s.match(/\b(\d{1,4})\s*:\s*(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?\b/);
  if (sameShort) {
    const col = parseInt(sameShort[1], 10);
    const startLine = parseInt(sameShort[2], 10);
    const endLine = sameShort[3] ? parseInt(sameShort[3], 10) : startLine;
    if (isValidColLine(col, startLine, col, endLine)) {
      return { type: 'col-line', startCol: col, startLine, endCol: col, endLine };
    }
  }

  // 5. Paragraph range or single: "¶ [0045]-[0047]", "[0045]", "para. 45-47", "¶ 45"
  const paraBracket = s.match(/\[(\d{1,5})\](?:\s*[-–—]\s*\[?(\d{1,5})\]?)?/);
  if (paraBracket) {
    const startPara = paraBracket[1].padStart(4, '0');
    const endPara = (paraBracket[2] || paraBracket[1]).padStart(4, '0');
    return { type: 'paragraph', startPara, endPara };
  }

  const paraWord = s.match(/(?:¶|para(?:graph)?\.?)\s*(\d{1,5})(?:\s*[-–—]\s*(\d{1,5}))?/i);
  if (paraWord) {
    const startPara = paraWord[1].padStart(4, '0');
    const endPara = (paraWord[2] || paraWord[1]).padStart(4, '0');
    return { type: 'paragraph', startPara, endPara };
  }

  return null;
}

function isValidColLine(startCol, startLine, endCol, endLine) {
  if (startCol < 1 || endCol < 1 || startLine < 1 || endLine < 1) return false;
  if (startCol > 2000 || endCol > 2000 || startLine > 200 || endLine > 200) return false;
  if (endCol < startCol) return false;
  if (endCol === startCol && endLine < startLine) return false;
  return true;
}

/**
 * Resolve a parsed column/line citation against a PositionMap.
 *
 * Returns all PositionMap entries within the requested range, plus surrounding
 * context lines (`radius` before/after) and the joined `targetText` suitable
 * for locating the passage in the Google Patents HTML DOM.
 *
 * @param {object} parsed - Output of parseCitationQuery (type === 'col-line').
 * @param {Array} positionMap
 * @param {number} [radius=2]
 * @returns {{
 *   found: boolean,
 *   matchedLines: Array,
 *   contextLines: Array<{ column: number, lineNumber: number, text: string, isMatch: boolean }>,
 *   targetText: string,
 *   startEntry: object|null,
 *   endEntry: object|null,
 * }}
 */
export function resolveReverseCitation(parsed, positionMap, radius = 2) {
  if (!parsed || parsed.type !== 'col-line' || !Array.isArray(positionMap) || positionMap.length === 0) {
    return { found: false, matchedLines: [], contextLines: [], targetText: '', startEntry: null, endEntry: null };
  }

  const { startCol, startLine, endCol, endLine } = parsed;

  const matchedIndices = [];
  for (let i = 0; i < positionMap.length; i++) {
    const e = positionMap[i];
    const afterStart = e.column > startCol || (e.column === startCol && e.lineNumber >= startLine);
    const beforeEnd = e.column < endCol || (e.column === endCol && e.lineNumber <= endLine);
    if (afterStart && beforeEnd) {
      matchedIndices.push(i);
    }
  }

  // Fallback: if the exact line number is a blank line (no text on that exact line),
  // snap to the nearest line in the target column within ±2 lines.
  if (matchedIndices.length === 0) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < positionMap.length; i++) {
      const e = positionMap[i];
      if (e.column === startCol) {
        const dist = Math.abs(e.lineNumber - startLine);
        if (dist <= 2 && dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
    }
    if (bestIdx !== -1) {
      matchedIndices.push(bestIdx);
    }
  }

  if (matchedIndices.length === 0) {
    return { found: false, matchedLines: [], contextLines: [], targetText: '', startEntry: null, endEntry: null };
  }

  const firstIdx = matchedIndices[0];
  const lastIdx = matchedIndices[matchedIndices.length - 1];
  const matchedLines = matchedIndices.map(i => positionMap[i]);

  // Reconstruct clean prose by joining wrap hyphens between consecutive matched lines
  let targetText = '';
  for (let k = 0; k < matchedLines.length; k++) {
    const entry = matchedLines[k];
    const prev = matchedLines[k - 1];
    const lineText = (entry.text || '').trim();
    const isWrap = prev && prev.column === entry.column &&
      (prev.hasWrapHyphen || /[-\u00AD\u2010\u2011]\s*$/.test(prev.text || '')) &&
      /^[a-z]/.test(lineText);

    if (isWrap) {
      targetText = targetText.replace(/[-\u00AD\u2010\u2011]\s*$/, '') + lineText;
    } else if (targetText.length > 0) {
      targetText += ' ' + lineText;
    } else {
      targetText = lineText;
    }
  }

  const from = Math.max(0, firstIdx - radius);
  const to = Math.min(positionMap.length - 1, lastIdx + radius);
  const contextLines = [];
  for (let i = from; i <= to; i++) {
    const e = positionMap[i];
    contextLines.push({
      column: e.column,
      lineNumber: e.lineNumber,
      text: e.text,
      isMatch: i >= firstIdx && i <= lastIdx,
    });
  }

  return {
    found: true,
    matchedLines,
    contextLines,
    targetText,
    startEntry: matchedLines[0],
    endEntry: matchedLines[matchedLines.length - 1],
  };
}
