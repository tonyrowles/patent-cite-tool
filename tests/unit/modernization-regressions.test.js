import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  fuzzySubstringMatch,
  levenshtein,
  whitespaceStrippedMatch,
  stripGutterNumbers,
  buildConcat,
  resolveMatch,
} from '../../src/shared/matching.js';
import {
  submitReport,
  drainQueueOnce,
  _resetMutex,
} from '../../src/shared/report-transport.js';
import {
  installErrorBuffer,
  _resetBufferForTest,
} from '../../src/content/report-dialog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

// Reference brute-force fuzzySubstringMatch for exact equivalence checking
function referenceFuzzySubstringMatch(needle, haystack) {
  const n = needle.length;
  if (n === 0 || n > 100) return null;
  const maxDistance = Math.floor(n * 0.2);

  let bestSimilarity = 0;
  let bestStart = -1;
  let bestEnd = -1;

  const windowMin = Math.max(1, n - maxDistance);
  const windowMax = n + maxDistance;

  for (let windowSize = windowMin; windowSize <= windowMax; windowSize++) {
    for (let start = 0; start <= haystack.length - windowSize; start++) {
      const candidate = haystack.substring(start, start + windowSize);
      const distance = levenshtein(needle, candidate);
      const similarity = 1 - distance / Math.max(n, windowSize);

      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestStart = start;
        bestEnd = start + windowSize;
      }
    }
  }

  if (bestSimilarity >= 0.80) {
    return { start: bestStart, end: bestEnd, similarity: bestSimilarity };
  }
  return null;
}

describe('matching.js optimizations & bug fixes', () => {
  describe('whitespaceStrippedMatch trimmed-punctuation offset fix', () => {
    it('resolves a match at end of document when trailing punctuation is trimmed', () => {
      const positionMap = [
        { text: 'The apparatus comprises a sensor', column: 1, lineNumber: 10, page: 1, section: 'description', hasWrapHyphen: false },
        { text: 'coupled to a processor', column: 1, lineNumber: 11, page: 1, section: 'description', hasWrapHyphen: false },
      ];
      const { concat, boundaries } = buildConcat(positionMap);
      // Trailing period not present in PDF; previously overshot strippedToOriginal -> NaN -> null
      const result = whitespaceStrippedMatch('coupled to a processor.', concat, boundaries, positionMap);
      expect(result).not.toBeNull();
      expect(result.citation).toBe('1:11');
      expect(result.confidence).toBe(0.98);
    });

    it('does not overshoot into the following line when trailing punctuation is trimmed', () => {
      const positionMap = [
        { text: 'alpha beta gamma', column: 2, lineNumber: 5, page: 1, section: 'description', hasWrapHyphen: false },
        { text: 'delta epsilon zeta', column: 2, lineNumber: 6, page: 1, section: 'description', hasWrapHyphen: false },
      ];
      const { concat, boundaries } = buildConcat(positionMap);
      // Trailing "..." adds 3 punctuation chars; if matchedLen wasn't updated to trimmed.length,
      // origEnd would spill into line 6 ("del") and cite "2:5-6" instead of "2:5".
      const result = whitespaceStrippedMatch('alpha beta gamma...', concat, boundaries, positionMap);
      expect(result).not.toBeNull();
      expect(result.citation).toBe('2:5');
    });
  });

  describe('fuzzySubstringMatch exactness & performance', () => {
    const cases = [
      ['exact match', 'hello world', 'prefix hello world suffix'],
      ['single substitution', 'semiconductor', 'the semicondactor device works'],
      ['deletion in haystack', 'configured to execute', 'a processor configred to execute code'],
      ['insertion in haystack', 'patent specification', 'this is a pattent specificcation text'],
      ['at very start', 'comprising a housing', 'comprisng a housing and a lid'],
      ['at very end', 'terminal clause here', 'some preamble text terminal clauze here'],
      ['below threshold returns null', 'completely different', 'the quick brown fox jumps over'],
      ['short needle', 'abcd', 'xx abcd yy'],
      ['short needle 1 edit', 'abcde', 'xx abxde yy'],
      ['longer needle with multiple edits', 'a method for transmitting encrypted data packets', 'we disclose a methd for transmiting encryped data packts over a network'],
    ];

    for (const [label, needle, haystack] of cases) {
      it(`matches reference brute-force output: ${label}`, () => {
        const actual = fuzzySubstringMatch(needle, haystack);
        const expected = referenceFuzzySubstringMatch(needle, haystack);
        expect(actual).toEqual(expected);
      });
    }

    it('handles unmatched 80-char selection against 100KB haystack in < 50ms', () => {
      const haystack = 'The system comprises a processor coupled to memory storing instructions. '.repeat(1500);
      const needle = 'Unrelated pharmaceutical compound comprising benzimidazole derivatives here.';
      const t0 = performance.now();
      const res = fuzzySubstringMatch(needle, haystack);
      const elapsed = performance.now() - t0;
      expect(res).toBeNull();
      expect(elapsed).toBeLessThan(50);
    });
  });

  describe('stripGutterNumbers single-pass equivalence', () => {
    it('strips space-isolated multiples of 5 (5..65) and preserves accurate strippedToOrig map', () => {
      const input = '5 alpha 10 beta 30% gamma US5559167 delta 65';
      const { stripped, strippedToOrig, changed } = stripGutterNumbers(input);
      expect(changed).toBe(true);
      expect(stripped).toBe('alpha beta 30% gamma US5559167 delta');
      expect(strippedToOrig.length).toBe(stripped.length);
      for (let i = 0; i < stripped.length; i++) {
        expect(input[strippedToOrig[i]]).toBe(stripped[i]);
      }
    });

    it('returns changed=false and identity map when no gutter numbers exist', () => {
      const input = 'plain patent text with 30% concentration and 70 units';
      const { stripped, strippedToOrig, changed } = stripGutterNumbers(input);
      expect(changed).toBe(false);
      expect(stripped).toBe(input);
      expect(strippedToOrig.length).toBe(input.length);
      expect(strippedToOrig[0]).toBe(0);
      expect(strippedToOrig[input.length - 1]).toBe(input.length - 1);
    });
  });

  describe('resolveMatch binary search', () => {
    it('maps start and end offsets across multi-entry position maps', () => {
      const positionMap = Array.from({ length: 100 }, (_, i) => ({
        text: `Line number ${i + 1} content`,
        column: Math.floor(i / 50) + 1,
        lineNumber: (i % 50) + 1,
        page: 1,
        section: 'description',
        hasWrapHyphen: false,
      }));
      const { concat, boundaries } = buildConcat(positionMap);
      const needle = 'Line number 50 content Line number 51 content';
      const start = concat.indexOf(needle);
      const res = resolveMatch(start, start + needle.length, boundaries, positionMap, 1.0);
      expect(res).not.toBeNull();
      expect(res.citation).toBe('1:50-2:1');
    });
  });
});

describe('report-transport.js identity & concurrency fixes', () => {
  let store;

  function buildChromeMock(backing) {
    return {
      storage: {
        local: {
          get: vi.fn(async (keys) => {
            if (typeof keys === 'string') return { [keys]: backing[keys] };
            if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, backing[k]]));
            return Object.assign({}, backing);
          }),
          set: vi.fn(async (obj) => {
            Object.assign(backing, obj);
          }),
        },
      },
    };
  }

  const PAYLOAD_A = { category: 'no_match', patentNumber: '11111111', extensionVersion: '5.0.1' };
  const PAYLOAD_B = { category: 'no_match', patentNumber: '22222222', extensionVersion: '5.0.1' };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    store = {};
    vi.stubGlobal('chrome', buildChromeMock(store));
    vi.stubGlobal('fetch', vi.fn());
    _resetMutex();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    _resetMutex();
  });

  it('two reports submitted in the same millisecond do not collide on removal', async () => {
    // First report fails (500 -> stays queued); second succeeds (201 -> removed) at identical Date.now()
    fetch
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ fingerprint: 'fp-b' }) });

    const rA = await submitReport(PAYLOAD_A);
    const rB = await submitReport(PAYLOAD_B);

    expect(rA.queued).toBe(true);
    expect(rB.ok).toBe(true);
    // PAYLOAD_A MUST still be in the queue despite identical enqueuedAt timestamp!
    expect(store.bugReportQueue).toHaveLength(1);
    expect(store.bugReportQueue[0].payload.patentNumber).toBe('11111111');
  });

  it('concurrent drainQueueOnce does not double-POST an entry currently in flight from submitReport', async () => {
    let resolveFetch;
    let markFetchStarted;
    const fetchStarted = new Promise((resolve) => { markFetchStarted = resolve; });

    fetch.mockImplementationOnce(() => {
      markFetchStarted();
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    });

    const submitPromise = submitReport(PAYLOAD_A);
    // Deterministically wait until submitReport has enqueued and entered fetch()
    await fetchStarted;

    // Opportunistic drain runs while submitReport's fetch is still pending
    await drainQueueOnce();
    expect(fetch).toHaveBeenCalledTimes(1);

    resolveFetch({ ok: true, status: 201, json: async () => ({ fingerprint: 'fp-a' }) });
    const res = await submitPromise;
    expect(res.ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('report-dialog.js Error & circular serialization in installErrorBuffer', () => {
  let store;
  let origError;

  beforeEach(() => {
    origError = console.error;
    store = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (k) => ({ [k]: store[k] })),
          set: vi.fn(async (obj) => { Object.assign(store, obj); }),
        },
      },
    });
    _resetBufferForTest();
    installErrorBuffer();
  });

  afterEach(() => {
    console.error = origError;
    vi.unstubAllGlobals();
    _resetBufferForTest();
  });

  it('serializes Error instances with their message instead of "{}"', async () => {
    console.error('[PCT] parse failed:', new TypeError('invalid stream'));
    await new Promise(r => setTimeout(r, 10));
    expect(store.bugReportErrorBuffer).toHaveLength(1);
    expect(store.bugReportErrorBuffer[0].message).toContain('TypeError: invalid stream');
    expect(store.bugReportErrorBuffer[0].message).not.toContain('{}');
  });

  it('handles circular objects safely without dropping the entry', async () => {
    const circ = { a: 1 };
    circ.self = circ;
    console.error('[PCT] circular detail:', circ);
    await new Promise(r => setTimeout(r, 10));
    expect(store.bugReportErrorBuffer).toHaveLength(1);
    expect(store.bugReportErrorBuffer[0].message).toContain('[PCT] circular detail:');
  });
});

describe('Extension lifecycle & UI structural regressions', () => {
  it('popup.js wires settingsLink and reportLink before early idle return and listens to storage.onChanged', () => {
    const src = readFileSync(path.join(REPO_ROOT, 'src/popup/popup.js'), 'utf8');
    const settingsIdx = src.indexOf("getElementById('settingsLink')");
    const reportIdx = src.indexOf("getElementById('reportLink')");
    const renderIdx = src.indexOf('renderPatentStatus(');
    expect(settingsIdx).toBeGreaterThan(-1);
    expect(reportIdx).toBeGreaterThan(-1);
    expect(settingsIdx).toBeLessThan(renderIdx);
    expect(reportIdx).toBeLessThan(renderIdx);
    expect(src).toContain('chrome.storage.onChanged');
  });

  it('service-worker.js resets creatingOffscreen in finally and guards stale patentId results', () => {
    const src = readFileSync(path.join(REPO_ROOT, 'src/background/service-worker.js'), 'utf8');
    expect(src).toMatch(/finally\s*\{\s*creatingOffscreen\s*=\s*null;/);
    expect(src).toContain('patent.patentId !== message.patentId');
  });

  it('webapp/index.html keeps #copy-all-announce outside #copy-all-btn for reliable screen-reader live announcements', () => {
    const html = readFileSync(path.join(REPO_ROOT, 'webapp/index.html'), 'utf8');
    const btnCloseIdx = html.indexOf('</button>', html.indexOf('id="copy-all-btn"'));
    const announceIdx = html.indexOf('id="copy-all-announce"');
    expect(btnCloseIdx).toBeGreaterThan(-1);
    expect(announceIdx).toBeGreaterThan(btnCloseIdx);
  });
});
