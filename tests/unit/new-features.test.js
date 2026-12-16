import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  createSearchIndex,
  annotateClaimNumbers,
  getContextLines,
} from '../../src/shared/matching.js';
import {
  formatStyledCitation,
  formatQuoteWithCitation,
  cleanQuoteText,
  formatPatentNumberWithCommas,
} from '../../src/shared/citation-formatter.js';
import {
  parseCitationQuery,
  resolveReverseCitation,
} from '../../src/shared/reverse-lookup.js';
import {
  extractParagraphsFromHtml,
  matchParagraphText,
  formatParagraphCitation,
} from '../../src/shared/paragraph-matcher.js';
import {
  addToBasket,
  removeFromBasket,
  exportBasketMarkdown,
  exportBasketTsv,
  exportBasketCsv,
  exportBasketPlainText,
} from '../../src/shared/citation-basket.js';
import {
  parsePatentPathname,
  extractInventorSurname,
} from '../../src/content/patent-info.js';
import {
  normalizePatentInput,
  isParagraphPublication,
} from '../../webapp/js/normalizer.js';
import { createPatentPipeline } from '../../src/shared/patent-pipeline.js';
import { PATENT_TYPE } from '../../src/shared/constants.js';

const SAMPLE_PM = [
  { text: 'The apparatus comprises a housing', column: 4, lineNumber: 10, page: 3, section: 'description', hasWrapHyphen: false },
  { text: 'configured to receive a sensor sig-', column: 4, lineNumber: 11, page: 3, section: 'description', hasWrapHyphen: true },
  { text: 'nal from an optical detector', column: 4, lineNumber: 12, page: 3, section: 'description', hasWrapHyphen: false },
  { text: 'and transmit telemetry data', column: 4, lineNumber: 13, page: 3, section: 'description', hasWrapHyphen: false },
  { text: 'What is claimed is:', column: 12, lineNumber: 1, page: 8, section: 'claims', hasWrapHyphen: false },
  { text: '1. A method for processing signals comprising:', column: 12, lineNumber: 2, page: 8, section: 'claims', hasWrapHyphen: false },
  { text: 'receiving 50 samples per second at a node;', column: 12, lineNumber: 3, page: 8, section: 'claims', hasWrapHyphen: false },
  { text: '2. The method of claim 1 further comprising', column: 12, lineNumber: 4, page: 8, section: 'claims', hasWrapHyphen: false },
  { text: 'filtering noise below 10 Hz.', column: 12, lineNumber: 5, page: 8, section: 'claims', hasWrapHyphen: false },
  { text: '5. A non-transitory storage medium storing code.', column: 12, lineNumber: 6, page: 8, section: 'claims', hasWrapHyphen: false },
];

describe('SearchIndex, Claim Numbers & Context Lines', () => {
  it('createSearchIndex caches by reference and invalidates if mutated in place', () => {
    const pm = SAMPLE_PM.map(e => ({ ...e }));
    const idx1 = createSearchIndex(pm);
    const idx2 = createSearchIndex(pm);
    expect(idx1).toBe(idx2);

    pm[0].text = 'Updated first entry';
    const idx3 = createSearchIndex(pm);
    expect(idx3).not.toBe(idx1);
    expect(idx3.concat).toContain('Updated first entry');
  });

  it('annotateClaimNumbers tracks monotonic claim numbers and ignores description & stray numbers', () => {
    const map = annotateClaimNumbers(SAMPLE_PM);
    expect(map.has(0)).toBe(false); // description
    expect(map.has(4)).toBe(false); // "What is claimed is:" before claim 1
    expect(map.get(5)).toBe(1);
    expect(map.get(6)).toBe(1);
    expect(map.get(7)).toBe(2);
    expect(map.get(8)).toBe(2);
    expect(map.get(9)).toBe(5); // canceled claims 3-4 gap allowed
  });

  it('getContextLines returns surrounding lines with isMatch flags', () => {
    const ctx = getContextLines(SAMPLE_PM, SAMPLE_PM[1], SAMPLE_PM[2], 1);
    expect(ctx.map(l => l.lineNumber)).toEqual([10, 11, 12, 13]);
    expect(ctx.map(l => l.isMatch)).toEqual([false, true, true, false]);
  });
});

describe('Unified Citation Formatter (presets, templates & quotes)', () => {
  const baseArgs = {
    rawCitation: '4:15-22',
    startEntry: { column: 4, lineNumber: 15, section: 'claims' },
    endEntry: { column: 4, lineNumber: 22, section: 'claims' },
    patentId: 'US11427642B2',
    patentType: PATENT_TYPE.GRANT,
    inventor: 'Smith',
    claimNumber: 1,
    quote: 'a trans- actional processor',
  };

  it('formats short, long, bluebook, inventor, and ptab presets', () => {
    expect(formatStyledCitation({ ...baseArgs, options: { citationFormat: 'short' } }))
      .toBe('4:15-22');
    expect(formatStyledCitation({ ...baseArgs, options: { citationFormat: 'short', includePatentNumber: true } }))
      .toBe("'642 Pat., 4:15-22");
    expect(formatStyledCitation({ ...baseArgs, options: { citationFormat: 'long' } }))
      .toBe('Col. 4, ll. 15-22');
    expect(formatStyledCitation({ ...baseArgs, options: { citationFormat: 'bluebook' } }))
      .toBe('U.S. Pat. No. 11,427,642, col. 4, ll. 15\u201322');
    expect(formatStyledCitation({ ...baseArgs, options: { citationFormat: 'inventor' } }))
      .toBe('Smith, col. 4, ll. 15\u201322');
    expect(formatStyledCitation({ ...baseArgs, options: { citationFormat: 'ptab' } }))
      .toBe("'642 patent, 4:15\u201322");
    expect(formatStyledCitation({ ...baseArgs, options: { citationFormat: 'ptab', exhibitNumber: '1001' } }))
      .toBe('Ex. 1001, 4:15\u201322');
  });

  it('supports claim-number prefixing and custom templates', () => {
    expect(formatStyledCitation({
      ...baseArgs,
      options: { citationFormat: 'inventor', includeClaimNumber: true },
    })).toBe('Smith, Claim 1, col. 4, ll. 15\u201322');

    expect(formatStyledCitation({
      ...baseArgs,
      options: { citationFormat: 'custom', customTemplate: '{exhibit} ({inventor}) at {colLine} [{claim}]', exhibitNumber: 'Ex. 1004' },
    })).toBe('Ex. 1004 (Smith) at 4:15-22 [Claim 1]');
  });

  it('formats Bluebook citations for US applications, EP, and WO publications', () => {
    expect(formatPatentNumberWithCommas('US20230123456A1')).toBe('2023/0123456');
    expect(formatStyledCitation({
      rawCitation: '\u00B6 [0045]',
      patentId: 'US20230123456A1',
      patentType: PATENT_TYPE.APPLICATION,
      options: { citationFormat: 'bluebook' },
    })).toBe('U.S. Patent App. Pub. No. 2023/0123456, \u00B6 [0045]');
    expect(formatStyledCitation({
      rawCitation: '\u00B6 [0012]',
      patentId: 'EP3123456A1',
      patentType: PATENT_TYPE.APPLICATION,
      options: { citationFormat: 'bluebook' },
    })).toBe('Eur. Patent App. No. EP3123456A1, \u00B6 [0012]');
  });

  it('cleans soft hyphens and formats Quote + Citation cleanly', () => {
    expect(cleanQuoteText('a trans- actional\u00AD  method')).toBe('a transactional method');
    expect(formatQuoteWithCitation('a trans- actional method', 'Smith, col. 4, ll. 15\u201322'))
      .toBe('"a transactional method" (Smith, col. 4, ll. 15\u201322)');
  });
});

describe('Reverse Citation Lookup (parse & resolve)', () => {
  it('parses short, long, cross-column, prefixed, and paragraph citations', () => {
    expect(parseCitationQuery('5:12-14')).toEqual({ type: 'col-line', startCol: 5, startLine: 12, endCol: 5, endLine: 14 });
    expect(parseCitationQuery('5:12')).toEqual({ type: 'col-line', startCol: 5, startLine: 12, endCol: 5, endLine: 12 });
    expect(parseCitationQuery('Smith, Col. 5, ll. 12\u201314')).toEqual({ type: 'col-line', startCol: 5, startLine: 12, endCol: 5, endLine: 14 });
    expect(parseCitationQuery('3:60-4:5')).toEqual({ type: 'col-line', startCol: 3, startLine: 60, endCol: 4, endLine: 5 });
    expect(parseCitationQuery('Col. 3, l. 60 \u2013 Col. 4, l. 5')).toEqual({ type: 'col-line', startCol: 3, startLine: 60, endCol: 4, endLine: 5 });
    expect(parseCitationQuery('\u00B6 [0045]-[0047]')).toEqual({ type: 'paragraph', startPara: '0045', endPara: '0047' });
    expect(parseCitationQuery('para. 45')).toEqual({ type: 'paragraph', startPara: '0045', endPara: '0045' });
    expect(parseCitationQuery('not a citation')).toBeNull();
  });

  it('resolves column/line ranges and rejoins wrap hyphens cleanly', () => {
    const parsed = parseCitationQuery('4:11-12');
    const resolved = resolveReverseCitation(parsed, SAMPLE_PM, 1);
    expect(resolved.found).toBe(true);
    expect(resolved.targetText).toBe('configured to receive a sensor signal from an optical detector');
    expect(resolved.contextLines.map(l => l.lineNumber)).toEqual([10, 11, 12, 13]);
  });

  it('returns found=false when column/line is out of range', () => {
    const parsed = parseCitationQuery('99:1-5');
    expect(resolveReverseCitation(parsed, SAMPLE_PM).found).toBe(false);
  });
});

describe('Published Application & EP/WO Paragraph Matcher', () => {
  it('extracts paragraphs from Google Patents num="XXXX" HTML', () => {
    const html = `
      <section itemprop="description">
        <div num="0044"><p>Prior context sentence here.</p></div>
        <div num="0045"><p>The neural network processes telemetry frames.</p></div>
        <div num="0046"><p>Output vectors are stored in cache memory.</p></div>
      </section>
    `;
    const paras = extractParagraphsFromHtml(html);
    expect(paras).toHaveLength(3);
    expect(paras[1]).toEqual({ paraNum: '0045', text: 'The neural network processes telemetry frames.' });

    const single = matchParagraphText('processes telemetry frames', paras);
    expect(single.citation).toBe('\u00B6 [0045]');
    expect(single.confidence).toBe(1.0);

    const multi = matchParagraphText('telemetry frames. Output vectors are stored', paras);
    expect(multi.citation).toBe('\u00B6 [0045]-[0046]');
  });

  it('falls back to inline [XXXX] markers when num attributes are absent', () => {
    const html = '<body>[0001] First paragraph text. [0002] Second paragraph text.</body>';
    const paras = extractParagraphsFromHtml(html);
    expect(paras).toHaveLength(2);
    expect(formatParagraphCitation(paras[0].paraNum, paras[1].paraNum)).toBe('\u00B6 [0001]-[0002]');
  });
});

describe('Citation Basket & Claim-Chart Exporters', () => {
  it('deduplicates, removes, and exports Markdown, TSV, CSV, and plain text', () => {
    let basket = [];
    basket = addToBasket(basket, {
      patentId: 'US11427642B2',
      inventor: 'Smith',
      citation: 'Smith, col. 4, ll. 15\u201322',
      quote: 'a sensor, with | pipe',
      claimNumber: 1,
    });
    // Exact duplicate should not create a second entry
    basket = addToBasket(basket, {
      patentId: 'US11427642B2',
      inventor: 'Smith',
      citation: 'Smith, col. 4, ll. 15\u201322',
      quote: 'a sensor, with | pipe',
      claimNumber: 1,
    });
    expect(basket).toHaveLength(1);

    const md = exportBasketMarkdown(basket);
    expect(md).toContain('| Reference | Citation | Excerpt |');
    expect(md).toContain('Smith (US11427642B2)');
    expect(md).toContain('with \\| pipe');

    const tsv = exportBasketTsv(basket);
    expect(tsv.split('\n')[0]).toBe('Patent\tInventor\tCitation\tClaim\tExcerpt\tURL');
    expect(tsv).toContain('Claim 1');

    const csv = exportBasketCsv(basket);
    expect(csv).toContain('"a sensor, with | pipe"');

    const plain = exportBasketPlainText(basket);
    expect(plain).toContain('Smith (US11427642B2)');

    basket = removeFromBasket(basket, basket[0].id);
    expect(basket).toHaveLength(0);
  });
});

describe('International Patents (EP/WO) & First-Inventor Extraction', () => {
  it('parsePatentPathname classifies US grants, US apps, EP, and WO correctly', () => {
    expect(parsePatentPathname('/patent/US11427642B2/en')).toMatchObject({
      patentId: 'US11427642B2', authority: 'US', patentType: PATENT_TYPE.GRANT, kindCode: 'B2',
    });
    expect(parsePatentPathname('/patent/US20230123456A1/en')).toMatchObject({
      patentId: 'US20230123456A1', authority: 'US', patentType: PATENT_TYPE.APPLICATION, kindCode: 'A1',
    });
    expect(parsePatentPathname('/patent/EP3123456A1/en')).toMatchObject({
      patentId: 'EP3123456A1', authority: 'EP', patentType: PATENT_TYPE.APPLICATION, kindCode: 'A1',
    });
    expect(parsePatentPathname('/patent/WO2022123456A1/en')).toMatchObject({
      patentId: 'WO2022123456A1', authority: 'WO', patentType: PATENT_TYPE.APPLICATION, kindCode: 'A1',
    });
  });

  it('extractInventorSurname handles Western, comma-inverted, and suffixed names', () => {
    expect(extractInventorSurname('John A. Smith')).toBe('Smith');
    expect(extractInventorSurname('Smith, John A.')).toBe('Smith');
    expect(extractInventorSurname('Robert E. Jones Jr.')).toBe('Jones');
    expect(extractInventorSurname('')).toBeNull();
  });

  it('webapp normalizer preserves EP/WO prefixes and detects paragraph publications', () => {
    expect(normalizePatentInput('EP 3,123,456 A1')).toBe('EP3123456A1');
    expect(normalizePatentInput('wo-2022123456-a1')).toBe('WO2022123456A1');
    expect(isParagraphPublication('EP3123456A1')).toBe(true);
    expect(isParagraphPublication('WO2022123456A1')).toBe(true);
    expect(isParagraphPublication('US20230123456A1')).toBe(true);
    expect(isParagraphPublication('US11427642B2')).toBe(false);
  });
});

describe('Unified PatentPipeline forward & reverse lookup', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns claimNumber + contextLines on forward lookup and resolves reverse lookup from memory cache', async () => {
    // Simulate environment without IndexedDB to exercise in-memory cache path cleanly
    const pipeline = createPatentPipeline({ proxyToken: 'test-token', logPrefix: '[Test]' });
    await pipeline.storePositionMap('US11427642B2', SAMPLE_PM, { totalLines: SAMPLE_PM.length, totalColumns: 12, hasClaimsSection: true });

    const fwd = await pipeline.lookupPosition('receiving 50 samples per second at a node;', 'US11427642B2');
    expect(fwd.status).toBe('ok');
    expect(fwd.citation).toBe('12:3');
    expect(fwd.claimNumber).toBe(1);
    expect(fwd.contextLines.length).toBeGreaterThanOrEqual(3);

    const rev = await pipeline.reverseLookup('Col. 4, ll. 11-12', 'US11427642B2');
    expect(rev.success).toBe(true);
    expect(rev.targetText).toContain('sensor signal from an optical detector');
    expect(rev.contextLines.length).toBeGreaterThanOrEqual(2);
  });
});
