/**
 * Patent Cite Worker
 *
 * API gateway between the Chrome extension and the USPTO Open Data Portal.
 * Holds the USPTO API key server-side, validates incoming requests with a
 * bearer token, orchestrates the 3-step ODP lookup (search -> documents ->
 * download), and returns the PDF binary to the caller with proper CORS headers.
 *
 * Also provides a KV-backed cache for storing and retrieving position maps:
 *   GET  /cache?patent={number}&v={version} — read cached position map
 *   POST /cache?patent={number}&v={version} — create an operator-signed map
 *   PUT /cache?patent={number}&v={version} — replace an operator-signed map
 *   DELETE /cache?patent={number}&v={version} — remove a map
 * Mutations require a separate CACHE_WRITE_TOKEN, never the public browser token.
 *
 * Bug report route:
 *   POST /report — submit a bug report; authenticated by Bearer PROXY_TOKEN
 *
 * Request format for USPTO proxy:
 *   GET /?patent={number}
 *   Authorization: Bearer {PROXY_TOKEN}
 *
 * Supported patent number formats:
 *   - Bare digits: 12505414
 *   - US-prefixed: US12505414
 *   - Full ID with kind code: US12505414B2
 */

import { CACHE_VERSION, MAX_CACHE_BYTES, CACHE_TTL_SECONDS, validateCachePayload } from '../../src/shared/cache-schema.js';
import { extractParagraphsFromHtml } from '../../src/shared/paragraph-matcher.js';

const MAX_REPORT_BYTES = 65536;
const TEXT_ENCODER = new TextEncoder();

/**
 * Constant-time string equality check using crypto.subtle.timingSafeEqual
 * (with constant-time XOR fallback) to avoid timing side channels on tokens.
 */
function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aBytes = TEXT_ENCODER.encode(a);
  const bBytes = TEXT_ENCODER.encode(b);
  if (aBytes.byteLength !== bBytes.byteLength) {
    if (typeof crypto.subtle?.timingSafeEqual === 'function') {
      crypto.subtle.timingSafeEqual(bBytes, bBytes);
    }
    return false;
  }
  if (typeof crypto.subtle?.timingSafeEqual === 'function') {
    return crypto.subtle.timingSafeEqual(aBytes, bBytes);
  }
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) diff |= aBytes[i] ^ bBytes[i];
  return diff === 0;
}

/**
 * Stream a request body up to maxBytes without trusting Content-Length or
 * buffering an unbounded payload in memory.
 *
 * @param {Request} request
 * @param {number} maxBytes
 * @returns {Promise<{ tooLarge: true } | { tooLarge: false, text: string }>}
 */
async function readBoundedBody(request, maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) return { tooLarge: false, text: '' };
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, text: new TextDecoder().decode(bytes) };
}

function isCacheWriter(request, env) {
  if (!env.CACHE_WRITE_TOKEN || env.CACHE_WRITE_TOKEN === env.PROXY_TOKEN) return false;
  const auth = request.headers.get('Authorization') || '';
  return timingSafeEqualString(auth, `Bearer ${env.CACHE_WRITE_TOKEN}`);
}

async function cacheSigningKey(secret) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function cacheSignedBytes(key, record) {
  // Bind the record to its namespace and patent number as well as its content.
  return new TextEncoder().encode(`patent-cache\n${key}\n${JSON.stringify(record)}`);
}

async function signCacheRecord(key, record, secret) {
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await cacheSigningKey(secret), cacheSignedBytes(key, record)));
  return Array.from(signature, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyCacheRecord(key, cached, env) {
  if (!env.CACHE_WRITE_TOKEN || env.CACHE_WRITE_TOKEN === env.PROXY_TOKEN || cached.source !== 'operator' ||
      !/^[a-f0-9]{64}$/.test(cached.signature || '')) return false;
  const { signature, ...record } = cached;
  const bytes = Uint8Array.from(signature.match(/../g), byte => parseInt(byte, 16));
  return crypto.subtle.verify('HMAC', await cacheSigningKey(env.CACHE_WRITE_TOKEN), bytes, cacheSignedBytes(key, record));
}

const ODP_BASE = 'https://api.uspto.gov/api/v1/patent/applications';

/** Returns CORS headers applied to every response. */
function corsHeaders() {
  return { 'Access-Control-Allow-Origin': '*' };
}

/**
 * Cleans a raw patent number string from the extension into bare digits.
 * Strips optional US prefix and optional kind code suffix (e.g. B1, B2, A1).
 *
 * @param {string} raw - e.g. "US12505414B2" or "12505414" or "12505414B2"
 * @returns {string} - bare digits, e.g. "12505414"
 */
function cleanPatentNumber(raw) {
  return raw
    .replace(/^US/i, '')         // strip optional US prefix
    .replace(/[A-Z]\d*$/i, '');  // strip optional kind code suffix (B1, B2, A1, etc.)
}

/**
 * Orchestrates the 3-step USPTO ODP lookup for a given patent number.
 * Returns a Response whose body is the raw PDF stream.
 *
 * @param {string} patentNumber - bare digits, e.g. "12505414"
 * @param {string} apiKey - USPTO ODP API key
 * @returns {Promise<Response>} - streaming PDF response from ODP
 */
async function fetchEgrantPdf(patentNumber, apiKey) {
  const odp_headers = { 'X-API-Key': apiKey };

  // Step 1 — Search: patent number -> application number
  const searchUrl = `${ODP_BASE}/search?q=applicationMetaData.patentNumber:${encodeURIComponent(patentNumber)}&offset=0&limit=25&fields=applicationNumberText`;
  const searchResp = await fetch(searchUrl, {
    headers: odp_headers,
    signal: AbortSignal.timeout(15000),
  });

  if (!searchResp.ok) {
    throw new Error(`ODP search failed: ${searchResp.status} ${searchResp.statusText}`);
  }

  const searchData = await searchResp.json();
  const results = searchData.patentFileWrapperDataBag || searchData.results || [];

  if (results.length === 0) {
    throw new Error(`Patent ${patentNumber} not found in USPTO ODP`);
  }

  const appNumber = results[0].applicationNumberText;
  if (!appNumber) {
    throw new Error(`No applicationNumberText in ODP search result for ${patentNumber}`);
  }

  // Step 2 — List documents: application number -> EGRANT.PDF download URL
  const docsUrl = `${ODP_BASE}/${encodeURIComponent(appNumber)}/documents?documentCodes=EGRANT.PDF`;
  const docsResp = await fetch(docsUrl, {
    headers: odp_headers,
    signal: AbortSignal.timeout(15000),
  });

  if (!docsResp.ok) {
    throw new Error(`ODP documents failed: ${docsResp.status} ${docsResp.statusText}`);
  }

  const docsData = await docsResp.json();
  const documentBag = docsData.documentBag || docsData.results || [];

  // Match EGRANT.PDF by code or by description keywords
  const egrantDoc = documentBag.find(doc => {
    const code = (doc.documentCode || '').toUpperCase();
    const desc = (doc.documentDescription || '').toUpperCase();
    return (
      code === 'EGRANT.PDF' ||
      code === 'GRANT' ||
      desc.includes('ELECTRONIC GRANT') ||
      desc.includes('ISSUE GRANT')
    );
  });

  if (!egrantDoc) {
    throw new Error(`EGRANT.PDF not found in file wrapper for application ${appNumber}`);
  }

  // Prefer mimeTypeIdentifier=PDF; fall back to first option
  const downloadOption =
    egrantDoc.downloadOptionBag?.find(opt => opt.mimeTypeIdentifier === 'PDF') ||
    egrantDoc.downloadOptionBag?.[0];

  if (!downloadOption?.downloadUrl) {
    throw new Error(`Download URL not found for EGRANT.PDF (application ${appNumber})`);
  }

  // Step 3 — Download: return PDF stream directly
  const pdfResp = await fetch(downloadOption.downloadUrl, {
    headers: odp_headers,
    signal: AbortSignal.timeout(30000),
  });

  if (!pdfResp.ok) {
    throw new Error(`ODP PDF download failed: ${pdfResp.status} ${pdfResp.statusText}`);
  }

  return pdfResp;
}

// ─── /report route helpers ────────────────────────────────────────────────────

/**
 * Frozen list of valid report categories (D-09).
 * Extension source of truth for Phase 2 payload builder.
 */
const REPORT_CATEGORIES = Object.freeze([
  'inaccurate_citation',
  'no_match',
  'tool_not_working',
  'other',
]);

/**
 * Category-to-Discord embed color map (D-05, D-07).
 * Red for tool failures, orange for inaccurate, yellow for no match, gray for other.
 */
const CATEGORY_COLORS = {
  tool_not_working:     0xEF4444,  // red
  inaccurate_citation:  0xF97316,  // orange
  no_match:             0xEAB308,  // yellow
  other:                0x6B7280,  // gray
};

/** Dedup window — 15 minutes in milliseconds (LIMIT-01). */
const DEDUP_WINDOW_MS = 15 * 60 * 1000;

/**
 * Computes a 16-hex-char fingerprint for a report submission (PAY-04).
 *
 * selectionHash = first 4 bytes hex of SHA-256 of normalized selection
 * fingerprint   = first 8 bytes hex of SHA-256 of "{patentNumber}|{category}|{selectionHash}"
 *
 * @param {string} patentNumber
 * @param {string} category
 * @param {string|null|undefined} selectionText
 * @returns {Promise<string>} 16 hex chars
 */
async function computeFingerprint(patentNumber, category, selectionText) {
  // Normalize selection text: collapse whitespace, lowercase, take first 64 chars
  const normalizedSelection = (selectionText || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);

  // Compute selectionHash as first 4 bytes of SHA-256 of normalized selection
  const selectionHashBuf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(normalizedSelection)
  );
  const selectionHash = Array.from(new Uint8Array(selectionHashBuf))
    .slice(0, 4)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  // Final fingerprint: first 8 bytes of SHA-256 of "patent|category|selectionHash"
  const input = `${patentNumber}|${category}|${selectionHash}`;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .slice(0, 8)
    .map(b => b.toString(16).padStart(2, '0'))
    .join(''); // 16 hex chars = 8 bytes
}

/**
 * Validates required fields in the report request body (D-09).
 *
 * @param {object} body - parsed JSON body
 * @returns {string|null} reason string if invalid; null if valid
 */
function validateReportBody(body) {
  if (!body || typeof body !== 'object') {
    return 'Request body must be a JSON object';
  }
  if (!body.patentNumber || typeof body.patentNumber !== 'string') {
    return 'Missing required field: patentNumber';
  }
  // Format guard (parity with the /cache + USPTO proxy routes, which both enforce a
  // patent-number pattern). Alphanumerics only — patent/publication numbers with an
  // optional kind-code suffix (e.g. "12505414", "10617174B1", "20210123456A1"). Blocks
  // markdown/link injection into the Discord triage card via the [US${patentNumber}](url)
  // field, and rejects malformed records.
  if (!/^[A-Za-z0-9]{6,20}$/.test(body.patentNumber)) {
    return 'Invalid patentNumber format';
  }
  if (!REPORT_CATEGORIES.includes(body.category)) {
    return `Invalid category. Must be one of: ${REPORT_CATEGORIES.join(', ')}`;
  }
  if (!body.extensionVersion || typeof body.extensionVersion !== 'string') {
    return 'Missing required field: extensionVersion';
  }
  return null; // valid
}

/**
 * Sanitize patentUrl so untrusted clients cannot inject arbitrary phishing links
 * or Discord markdown into the `[US...](patentUrl)` triage card field.
 * Only permits https://patents.google.com/patent/... URLs with no whitespace or
 * markdown delimiters; otherwise falls back to the canonical URL.
 */
function sanitizePatentUrl(rawUrl, patentNumber) {
  const fallback = `https://patents.google.com/patent/US${patentNumber}`;
  if (typeof rawUrl !== 'string' || !rawUrl || /[\s()[\]<>]/.test(rawUrl)) {
    return fallback;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' && parsed.hostname === 'patents.google.com' &&
        parsed.pathname.startsWith('/patent/')) {
      return parsed.href;
    }
  } catch {
    // Fall through to canonical URL
  }
  return fallback;
}

/**
 * Builds the KV record from an allowlist of fields (PAY-01, D-08).
 * NEVER includes ip, clientIp, or userAgent (PAY-03 hard constraint).
 *
 * @param {object} body - validated request body
 * @param {string} fingerprint - computed fingerprint
 * @param {number} timestamp - Date.now() at time of submission
 * @returns {object} KV record (safe to JSON.stringify)
 */
function buildKvRecord(body, fingerprint, timestamp) {
  return {
    fingerprint,
    timestamp,
    category:          body.category,
    patentNumber:      body.patentNumber,
    patentUrl:         sanitizePatentUrl(body.patentUrl, body.patentNumber),
    selectionText:     body.selectionText || null,   // null when user toggled off
    returnedCitation:  body.returnedCitation || null,
    confidenceTier:    body.confidenceTier || null,
    extensionVersion:  body.extensionVersion,
    browser:           body.browser || null,
    os:                body.os || null,
    xpathNode:         body.xpathNode || null,
    scrollY:           body.scrollY ?? null,
    viewportWidth:     body.viewportWidth ?? null,
    viewportHeight:    body.viewportHeight ?? null,
    pdfParseStatus:    body.pdfParseStatus || null,
    triggerMode:       body.triggerMode || null,
    errorLog:          Array.isArray(body.errorLog) ? body.errorLog.slice(0, 20) : [],
    note:              body.note || null,
    duplicate_count:   0,
    // NO: ip, clientIp, userAgent (PAY-03 hard constraint)
  };
}

// ─── Security gate helpers (Phase 6 — SEC-03/04/05, WRKR-01/02/03/04) ──────

/**
 * Allowlisted origins for webapp routes (SEC-03).
 * Fixed two-item literal — NOT env-configurable (deferred per CONTEXT.md).
 */
const ALLOWED_ORIGINS = ['https://cite.tonyrowles.com', 'http://localhost:8788'];

/**
 * Checks if the request Origin header matches the webapp allowlist.
 *
 * @param {Request} request
 * @returns {string|null} matched origin string, or null if not matched
 */
function matchOrigin(request) {
  const origin = request.headers.get('Origin') || '';
  return ALLOWED_ORIGINS.includes(origin) ? origin : null;
}

/**
 * Resolves the authentication method for a request (SEC-03).
 * Returns { method: 'bearer' } for valid Bearer token,
 * { method: 'origin', origin } for allowlisted Origin,
 * or null if neither matched.
 *
 * @param {Request} request
 * @param {{ PROXY_TOKEN: string }} env
 * @returns {{ method: 'bearer' } | { method: 'origin', origin: string } | null}
 */
function resolveAuth(request, env) {
  const auth = request.headers.get('Authorization') || '';
  // Defense-in-depth (code-review WR-01): never let an unset/empty PROXY_TOKEN
  // produce a matchable `Bearer undefined` / `Bearer ` value. Without this guard,
  // a misconfigured Worker (no secret bound) would authenticate any client that
  // sends `Authorization: Bearer undefined`.
  if (env.PROXY_TOKEN && timingSafeEqualString(auth, `Bearer ${env.PROXY_TOKEN}`)) {
    return { method: 'bearer' };
  }
  const origin = matchOrigin(request);
  if (origin) return { method: 'origin', origin };
  return null;
}

/**
 * Returns origin-reflecting CORS headers for webapp routes (Pitfall 5: Vary always present).
 *
 * @param {string} origin - the matched/allowlisted origin string
 * @returns {{ 'Access-Control-Allow-Origin': string, 'Vary': string }}
 */
function webappCorsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
  };
}

/**
 * Checks and enforces per-IP webapp rate limit (SEC-04).
 * Max 30 requests per 60-second window per IP.
 * Mirrors checkIpRateLimit exactly with wrl: prefix and threshold 30.
 * With testMode=true, the wrl: counter read still happens but increment is suppressed.
 *
 * @param {{ BUG_REPORTS: KVNamespace }} env
 * @param {string} clientIp
 * @param {boolean} [testMode=false]
 * @returns {Promise<{allowed: boolean}>}
 */
async function checkWebappRateLimit(env, clientIp, testMode = false) {
  const key = `wrl:${clientIp}`;
  const countStr = await env.BUG_REPORTS.get(key);
  const count = countStr ? parseInt(countStr, 10) : 0;

  if (count >= 30) {
    return { allowed: false };
  }

  // Increment counter; reset TTL on each request within the window
  if (!testMode) {
    await env.BUG_REPORTS.put(key, String(count + 1), { expirationTtl: 60 });
  }
  return { allowed: true };
}

/**
 * Checks and enforces global daily KV-write guard (SEC-05).
 * Max 900 writes/day; key wq:YYYYMMDD in PATENT_CACHE, ~48h TTL.
 * With testMode=true, the counter read still happens but increment is suppressed.
 * Non-atomic by design — 100-write buffer absorbs bounded concurrent overshoot.
 *
 * @param {{ PATENT_CACHE: KVNamespace }} env
 * @param {boolean} [testMode=false]
 * @returns {Promise<{allowed: boolean}>}
 */
async function checkDailyWriteGuard(env, testMode = false) {
  const dateKey = `wq:${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  const countStr = await env.PATENT_CACHE.get(dateKey);
  const count = countStr ? parseInt(countStr, 10) : 0;

  if (count >= 900) {
    return { allowed: false };
  }

  if (!testMode) {
    await env.PATENT_CACHE.put(dateKey, String(count + 1), { expirationTtl: 172800 });
  }
  return { allowed: true };
}

/**
 * Returns true if the raw patent input is a published application number (WRKR-04).
 * Must be called on the RAW string BEFORE cleanPatentNumber — kind-code suffix
 * is stripped by cleanPatentNumber and the check becomes unreliable (Pitfall 2).
 *
 * Detects:
 *   - Kind codes A1, A2, A9 suffix: /[Aa][129]$/
 *   - 11-digit 20XXXXXXXXX format (US-prefixed or bare): /^20\d{9}/
 *
 * True: 20210123456A1, US20210123456A1, 20210123456, US20210123456, 10617174A1
 * False: 12505414B2, 12505414, US12505414B2
 *
 * @param {string} raw - raw patent string before cleaning
 * @returns {boolean}
 */
function isPublishedApplication(raw) {
  if (/[Aa][129]$/.test(raw)) return true;       // kind codes A1, A2, A9
  const stripped = raw.replace(/^US/i, '');
  return /^20\d{9}/.test(stripped);              // 11-digit 20XXXXXXXXX format
}

/**
 * Checks and enforces IP-keyed rate limit (LIMIT-02).
 * Max 5 requests per 60-second window per IP.
 * CF-Connecting-IP flows ONLY to rl:{ip} key (60s TTL) — never to report records (PAY-03).
 *
 * @param {{ BUG_REPORTS: KVNamespace }} env
 * @param {string} clientIp
 * @returns {Promise<{allowed: boolean}>}
 */
async function checkIpRateLimit(env, clientIp) {
  const key = `rl:${clientIp}`;
  const countStr = await env.BUG_REPORTS.get(key);
  const count = countStr ? parseInt(countStr, 10) : 0;

  if (count >= 5) {
    return { allowed: false };
  }

  // Increment counter; reset TTL on each request within the window
  await env.BUG_REPORTS.put(key, String(count + 1), { expirationTtl: 60 });
  return { allowed: true };
}

/**
 * Checks for duplicate fingerprint within a 15-minute window (LIMIT-01, D-02).
 * When a duplicate is found, increments duplicate_count on the most recent record.
 *
 * @param {{ BUG_REPORTS: KVNamespace }} env
 * @param {string} fingerprint
 * @param {number} now - Date.now()
 * @returns {Promise<{isDuplicate: boolean, fingerprint?: string}>}
 */
async function checkAndHandleDuplication(env, fingerprint, now, testMode = false) {
  const { keys } = await env.BUG_REPORTS.list({ prefix: `report:${fingerprint}:` });

  // Filter to records within the 15-minute window (Pitfall 3: only in-window keys are dups)
  // Key format: report:{fp}:{timestamp_ms}
  const recentKeys = keys.filter(k => {
    const parts = k.name.split(':');
    const ts = parseInt(parts[parts.length - 1], 10);
    return !isNaN(ts) && (now - ts) < DEDUP_WINDOW_MS;
  });

  if (recentKeys.length === 0) {
    return { isDuplicate: false };
  }

  // Increment duplicate_count on the most recent in-window record
  const mostRecent = recentKeys[recentKeys.length - 1];
  const existing = await env.BUG_REPORTS.get(mostRecent.name, { type: 'json' });
  if (existing) {
    existing.duplicate_count = (existing.duplicate_count ?? 0) + 1;
    // INJ-01: suppress the KV write in test mode so test/CI submissions never mutate
    // production records via the dedup path (parity with the canonical write guard below).
    if (!testMode) {
      await env.BUG_REPORTS.put(mostRecent.name, JSON.stringify(existing), {
        expirationTtl: 7776000,
      });
    }
  }

  return { isDuplicate: true, fingerprint };
}

/**
 * Posts a compact triage card embed to the Discord webhook (D-05, D-06, D-07).
 * Runs inside ctx.waitUntil() — failures do NOT affect the 201 response (D-04).
 *
 * @param {string} webhookUrl - env.DISCORD_WEBHOOK_URL (never committed to code)
 * @param {object} record - KV record from buildKvRecord()
 * @param {string} fingerprint - 16-hex fingerprint
 * @returns {Promise<void>}
 */
async function postToDiscord(webhookUrl, record, fingerprint) {
  if (!webhookUrl) return;

  // D-07: title format locked — [category] — US{patentNumber}
  const title = `[${record.category}] — US${record.patentNumber}`.slice(0, 256);

  // D-06: selection snippet (~200 chars, quoted) — only when present
  const selectionSnippet = record.selectionText
    ? `> ${record.selectionText.slice(0, 200)}${record.selectionText.length > 200 ? '…' : ''}`
    : null;

  const patentUrl = sanitizePatentUrl(record.patentUrl, record.patentNumber);

  const embed = {
    title,
    color: CATEGORY_COLORS[record.category] ?? 0x6B7280,
    fields: [
      {
        name: 'Patent',
        value: `[US${record.patentNumber}](${patentUrl})`.slice(0, 1024),
        inline: true,
      },
      {
        name: 'Category',
        value: record.category,
        inline: true,
      },
      {
        name: 'Confidence',
        value: record.confidenceTier || 'n/a',
        inline: true,
      },
      {
        name: 'Version / Browser / OS',
        value: `v${record.extensionVersion} · ${record.browser || 'n/a'} · ${record.os || 'n/a'}`.slice(0, 1024),
        inline: false,
      },
      ...(record.note ? [{ name: 'Note', value: record.note.slice(0, 1024), inline: false }] : []),
      ...(selectionSnippet ? [{ name: 'Selection', value: selectionSnippet.slice(0, 1024), inline: false }] : []),
    ],
    footer: { text: `fp:${fingerprint}` },
    timestamp: new Date(record.timestamp).toISOString(),
  };

  // T-1-05: allowed_mentions: { parse: [] } neutralizes @everyone/@here injection
  // Best-effort: errors are silently swallowed — Discord outage must never lose a report (D-04)
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [embed],
        allowed_mentions: { parse: [] },
      }),
    });
  } catch (_) {
    // Intentionally swallowed — Discord is best-effort only (D-04)
  }
}

/**
 * Handles POST /report requests.
 * Cheapest-first operation ordering (RESEARCH Pattern 6):
 *   1. Body size check — zero I/O
 *   2. IP rate limit — one KV read
 *   3. JSON parse
 *   4. Required-field validation
 *   5. Fingerprint computation
 *   6. Dedup check
 *   7. KV write (canonical)
 *   8. Return 201; Discord via ctx.waitUntil() (best-effort, D-04)
 *
 * @param {Request} request
 * @param {{ BUG_REPORTS: KVNamespace, DISCORD_WEBHOOK_URL: string }} env
 * @param {ExecutionContext} ctx
 * @returns {Promise<Response>}
 */
async function handleReport(request, env, ctx) {
  // Non-POST methods → 405
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
    });
  }

  // 1. Body size check — stream up to MAX_REPORT_BYTES (64 KB) without buffering unbounded input
  const bodyRead = await readBoundedBody(request, MAX_REPORT_BYTES);
  if (bodyRead.tooLarge) {
    return new Response('Request body too large (max 64 KB)', {
      status: 413,
      headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
    });
  }
  const raw = bodyRead.text;

  // 2. IP rate limit check (LIMIT-02)
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { allowed } = await checkIpRateLimit(env, clientIp);
  if (!allowed) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: {
        ...corsHeaders(),
        'Content-Type': 'text/plain',
        'Retry-After': '60',
      },
    });
  }

  // 3. JSON parse
  let body;
  try {
    body = JSON.parse(raw);
  } catch (_) {
    return new Response('Invalid JSON body', {
      status: 400,
      headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
    });
  }

  // 4. Required-field validation (D-09)
  const validationError = validateReportBody(body);
  if (validationError) {
    return new Response(validationError, {
      status: 400,
      headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
    });
  }

  // 5. Compute fingerprint (PAY-04)
  const fingerprint = await computeFingerprint(body.patentNumber, body.category, body.selectionText);
  const now = Date.now();

  // INJ-01: X-PCT-Test-Mode suppresses ALL KV writes (canonical + dedup increment) and Discord.
  const testMode = request.headers.get('X-PCT-Test-Mode') === 'true';

  // 6. Dedup check (LIMIT-01, D-02)
  const { isDuplicate } = await checkAndHandleDuplication(env, fingerprint, now, testMode);
  if (isDuplicate) {
    // Write the incremented record (unless test-mode); Discord SUPPRESSED for dups (D-03)
    return new Response(
      JSON.stringify({ ok: true, fingerprint, deduped: true }),
      {
        status: 200,
        headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
      }
    );
  }

  // 7. Build record and KV write (canonical — must succeed before 201)
  const record = buildKvRecord(body, fingerprint, now);
  const kvKey = `report:${fingerprint}:${now}`;

  // INJ-01: X-PCT-Test-Mode suppresses KV write AND Discord POST
  if (!testMode) {
    await env.BUG_REPORTS.put(kvKey, JSON.stringify(record), { expirationTtl: 7776000 });
  }

  // 8. Return 201 response; fire Discord in background (D-04 — best-effort after response)
  const response = new Response(
    JSON.stringify({ ok: true, fingerprint, deduped: false }),
    {
      status: 201,
      headers: { ...corsHeaders(), 'Content-Type': 'application/json' },
    }
  );

  // Discord POST runs after response is queued; outage/misconfiguration never costs a report
  if (!testMode) {
    ctx.waitUntil(postToDiscord(env.DISCORD_WEBHOOK_URL, record, fingerprint));
  }

  return response;
}

export default {
  /**
   * Main fetch handler for the Cloudflare Worker.
   *
   * @param {Request} request
   * @param {{ PROXY_TOKEN: string, USPTO_API_KEY: string, PATENT_CACHE: KVNamespace, BUG_REPORTS: KVNamespace, DISCORD_WEBHOOK_URL: string }} env
   * @param {ExecutionContext} ctx
   * @returns {Promise<Response>}
   */
  async fetch(request, env, ctx) {
    // 1. CORS preflight — must be handled before auth check (preflight has no Authorization)
    if (request.method === 'OPTIONS') {
      const preflightOrigin = matchOrigin(request);
      return new Response(null, {
        status: 204,
        headers: {
          // Reflect specific origin for webapp callers; fall back to wildcard for extension
          ...(preflightOrigin ? webappCorsHeaders(preflightOrigin) : corsHeaders()),
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-PCT-Test-Mode',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // 2. Route dispatch — parse URL once for all routes
    const url = new URL(request.url);
    const path = url.pathname;

    // Shared request context (cheapest-first: header reads are zero-I/O)
    const testMode = request.headers.get('X-PCT-Test-Mode') === 'true';
    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';
    const auth = resolveAuth(request, env);

    // 3. GET /webapp/pdf — Origin-only PDF proxy (WRKR-01)
    if (path === '/webapp/pdf') {
      const rawPatent = url.searchParams.get('patent') || '';

      // WRKR-04: published-application check runs FIRST (zero-I/O) before auth/rate-limit
      if (isPublishedApplication(rawPatent)) {
        const corsH = auth && auth.method === 'origin'
          ? webappCorsHeaders(auth.origin)
          : corsHeaders();
        return new Response('Published application numbers are not supported', {
          status: 400,
          headers: { ...corsH, 'Content-Type': 'text/plain' },
        });
      }

      // SEC-03: require Origin auth (no Bearer on this route)
      if (!auth || auth.method !== 'origin') {
        return new Response('Forbidden', {
          status: 403,
          headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
        });
      }

      // SEC-04: webapp rate limit
      const { allowed: rlAllowed } = await checkWebappRateLimit(env, clientIp, testMode);
      if (!rlAllowed) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: {
            ...webappCorsHeaders(auth.origin),
            'Content-Type': 'text/plain',
            'Retry-After': '60',
          },
        });
      }

      // Validate patent number (after published-app guard and after cleaning)
      const patentNumber = cleanPatentNumber(rawPatent);
      if (!/^\d{6,8}$/.test(patentNumber)) {
        return new Response(
          `Invalid patent number: "${rawPatent}". Expected 6-8 digits.`,
          {
            status: 400,
            headers: { ...webappCorsHeaders(auth.origin), 'Content-Type': 'text/plain' },
          }
        );
      }

      // Proxy the USPTO PDF
      try {
        const pdfResponse = await fetchEgrantPdf(patentNumber, env.USPTO_API_KEY);
        return new Response(pdfResponse.body, {
          status: 200,
          headers: {
            ...webappCorsHeaders(auth.origin),
            'Content-Type': 'application/pdf',
          },
        });
      } catch (err) {
        return new Response(`USPTO lookup failed: ${err.message}`, {
          status: 502,
          headers: { ...webappCorsHeaders(auth.origin), 'Content-Type': 'text/plain' },
        });
      }
    }

    // 3b. GET /webapp/paragraphs — Origin-only published-app (US A1/A2/A9, EP, WO) paragraph map
    if (path === '/webapp/paragraphs') {
      if (!auth || auth.method !== 'origin') {
        return new Response('Forbidden', {
          status: 403,
          headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
        });
      }

      const { allowed: rlAllowed } = await checkWebappRateLimit(env, clientIp, testMode);
      if (!rlAllowed) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: {
            ...webappCorsHeaders(auth.origin),
            'Content-Type': 'text/plain',
            'Retry-After': '60',
          },
        });
      }

      const rawPatent = (url.searchParams.get('patent') || '').trim().toUpperCase();
      if (!/^(?:US|EP|WO)[A-Z0-9]{6,20}$/.test(rawPatent)) {
        return new Response(`Invalid publication number: "${rawPatent}"`, {
          status: 400,
          headers: { ...webappCorsHeaders(auth.origin), 'Content-Type': 'text/plain' },
        });
      }

      try {
        const gpResp = await fetch(
          `https://patents.google.com/patent/${encodeURIComponent(rawPatent)}/en`,
          {
            headers: { 'Accept': 'text/html' },
            signal: AbortSignal.timeout(15000),
          }
        );
        if (!gpResp.ok) {
          return new Response(`Publication lookup failed: HTTP ${gpResp.status}`, {
            status: 502,
            headers: { ...webappCorsHeaders(auth.origin), 'Content-Type': 'text/plain' },
          });
        }
        const html = await gpResp.text();
        const paragraphs = extractParagraphsFromHtml(html);
        const invMatch = html.match(/<meta\b[^>]*name=["']DC\.contributor["'][^>]*scheme=["']inventor["'][^>]*content=["']([^"']+)["']/i)
          || html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["']DC\.contributor["'][^>]*scheme=["']inventor["']/i);
        const inventorFull = invMatch ? invMatch[1].trim() : null;
        return new Response(JSON.stringify({ patentId: rawPatent, inventorFull, paragraphs }), {
          status: 200,
          headers: {
            ...webappCorsHeaders(auth.origin),
            'Content-Type': 'application/json',
          },
        });
      } catch (err) {
        return new Response(`Publication lookup failed: ${err.message}`, {
          status: 502,
          headers: { ...webappCorsHeaders(auth.origin), 'Content-Type': 'text/plain' },
        });
      }
    }

    // 4. Cache routes: GET /cache (read) and POST /cache (operator create), PUT (repair), DELETE (remove)
    if (path === '/cache') {
      const rawPatent = url.searchParams.get('patent') || '';
      const version = url.searchParams.get('v') || CACHE_VERSION;

      // WRKR-04: published-application check FIRST (zero-I/O)
      if (isPublishedApplication(rawPatent)) {
        const corsH = auth && auth.method === 'origin'
          ? webappCorsHeaders(auth.origin)
          : corsHeaders();
        return new Response('Published application numbers are not supported', {
          status: 400,
          headers: { ...corsH, 'Content-Type': 'text/plain' },
        });
      }

      // WRKR-02: dual-auth — require Bearer OR Origin; neither → 403/401
      if (!auth && !(['POST', 'PUT', 'DELETE'].includes(request.method) && isCacheWriter(request, env))) {
        return new Response('Forbidden', {
          status: 403,
          headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
        });
      }

      const patentNumber = cleanPatentNumber(rawPatent);
      if (!/^\d{6,8}$/.test(patentNumber)) {
        const corsH = auth?.method === 'origin' ? webappCorsHeaders(auth.origin) : corsHeaders();
        return new Response(
          `Invalid patent number: "${rawPatent}". Expected 6-8 digits.`,
          {
            status: 400,
            headers: { ...corsH, 'Content-Type': 'text/plain' },
          }
        );
      }

      const matchedOrigin = auth?.method === 'origin' ? auth.origin : matchOrigin(request);
      const corsH = matchedOrigin ? webappCorsHeaders(matchedOrigin) : corsHeaders();
      const respond = (body, status) => new Response(body, {
        status, headers: { ...corsH, 'Content-Type': 'text/plain' },
      });
      // Never serve pre-v6 records, which could have been written by public clients.
      if (version !== CACHE_VERSION) return respond('Unsupported cache version', 400);
      const key = `${version}:${patentNumber}`;

      if (request.method === 'GET') {
        if (auth.method === 'origin') {
          const { allowed } = await checkWebappRateLimit(env, clientIp, testMode);
          if (!allowed) return new Response('Too Many Requests', {
            status: 429, headers: { ...corsH, 'Retry-After': '60' },
          });
        }
        let cached;
        try {
          cached = await env.PATENT_CACHE.get(key, { type: 'json' });
        } catch {
          return respond('Not found', 404);
        }
        if (!validateCachePayload(cached, version) || !await verifyCacheRecord(key, cached, env)) return respond('Not found', 404);
        return new Response(JSON.stringify(cached), {
          headers: { ...corsH, 'Content-Type': 'application/json' },
        });
      }

      if (['POST', 'PUT', 'DELETE'].includes(request.method)) {
        // Origin headers and the distributed extension token are public. Only a
        // separate operator credential may create, repair, or remove shared maps.
        // Refuse credential reuse so a misconfiguration cannot reopen public writes.
        if (!isCacheWriter(request, env)) return respond('Cache writes require an operator credential', 403);
        if (request.method === 'DELETE') {
          if (!testMode) await env.PATENT_CACHE.delete(key);
          return respond('Deleted', 200);
        }
        // Read a bounded stream; do not trust Content-Length or buffer an unlimited body.
        const bodyRead = await readBoundedBody(request, MAX_CACHE_BYTES);
        if (bodyRead.tooLarge) {
          return respond('Cache payload too large', 413);
        }
        let payload;
        try {
          payload = JSON.parse(bodyRead.text);
        } catch { return respond('Invalid JSON body', 400); }
        if (!validateCachePayload(payload, version)) return respond('Invalid cache payload', 400);
        if (request.method === 'POST' && await env.PATENT_CACHE.get(key) !== null) {
          return respond('Already cached; use PUT to replace', 409);
        }
        const { allowed } = await checkDailyWriteGuard(env, testMode);
        if (!allowed) return respond('Service Unavailable', 503);
        // Store only allowed fields and server-owned provenance/timestamps.
        const entries = payload.entries.map(({ text, column, lineNumber, page, section, hasWrapHyphen }) =>
          ({ text, column, lineNumber, page, section, hasWrapHyphen }));
        const record = {
          entries, meta: { totalLines: payload.meta.totalLines, totalColumns: payload.meta.totalColumns,
            hasClaimsSection: payload.meta.hasClaimsSection }, version, cachedAt: Date.now(), source: 'operator',
        };
        if (!testMode) {
          record.signature = await signCacheRecord(key, record, env.CACHE_WRITE_TOKEN);
          await env.PATENT_CACHE.put(key, JSON.stringify(record), { expirationTtl: CACHE_TTL_SECONDS });
        }
        return respond(request.method === 'PUT' ? 'Replaced' : 'Cached', request.method === 'PUT' ? 200 : 201);
      }
      return respond('Method Not Allowed', 405);
    }

    // 5. Bug report route: POST /report — Bearer-only (D-01)
    if (path === '/report') {
      if (!auth || auth.method !== 'bearer') {
        return new Response('Unauthorized', {
          status: 401,
          headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
        });
      }
      return handleReport(request, env, ctx);
    }

    // 6. USPTO proxy route: GET / — Bearer-only (extension)
    if (!auth || auth.method !== 'bearer') {
      return new Response('Unauthorized', {
        status: 401,
        headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
      });
    }

    const rawPatent = url.searchParams.get('patent') || '';

    // WRKR-04: published-application check FIRST on the extension path too
    if (isPublishedApplication(rawPatent)) {
      return new Response('Published application numbers are not supported', {
        status: 400,
        headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
      });
    }

    const patentNumber = cleanPatentNumber(rawPatent);

    if (!/^\d{6,8}$/.test(patentNumber)) {
      return new Response(
        `Invalid patent number: "${rawPatent}". Expected 6-8 digits (e.g. 12505414 or US12505414B2).`,
        {
          status: 400,
          headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
        }
      );
    }

    // Orchestrate ODP lookup and stream PDF back
    try {
      const pdfResponse = await fetchEgrantPdf(patentNumber, env.USPTO_API_KEY);
      return new Response(pdfResponse.body, {
        status: 200,
        headers: { ...corsHeaders(), 'Content-Type': 'application/pdf' },
      });
    } catch (err) {
      // CORS header is critical so extension gets HTTP status not opaque error
      return new Response(`USPTO lookup failed: ${err.message}`, {
        status: 502,
        headers: { ...corsHeaders(), 'Content-Type': 'text/plain' },
      });
    }
  },
};
