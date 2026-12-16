/**
 * PDF text extraction using PDF.js.
 *
 * Extracts text items with position data from each page of a patent PDF.
 * Returns per-page arrays of positioned text items for downstream
 * column/line analysis.
 */

import { getDocument, GlobalWorkerOptions } from '../lib/pdf.mjs';

/**
 * Configure the PDF.js worker source URL.
 * Must be called once before any extractTextFromPdf() calls.
 *
 * Extension callers:  configurePdfWorker(chrome.runtime.getURL('lib/pdf.worker.mjs'))
 * Webapp callers:     configurePdfWorker('/assets/pdf.worker.mjs')
 *
 * Importing this module without calling configurePdfWorker is safe — PDF.js
 * falls back to main-thread parsing if workerSrc is not set.
 */
export function configurePdfWorker(url) {
  GlobalWorkerOptions.workerSrc = url;
}

/**
 * Extract positioned text items from a patent PDF.
 *
 * Extracts each page once (checking the first up to 5 pages for a meaningful
 * text layer of at least 5 non-empty items) and always destroys the PDF.js
 * document in a finally block to avoid leaking worker memory on errors.
 *
 * @param {ArrayBuffer} pdfData - The raw PDF binary data.
 * @returns {Promise<Array<{pageNum: number, items: Array, pageWidth: number, pageHeight: number}>>}
 *   Per-page arrays of text items with position data.
 * @throws {Error} With message 'NO_TEXT_LAYER' if the PDF lacks a text layer.
 */
export async function extractTextFromPdf(pdfData) {
  const pdf = await getDocument({ data: pdfData, useSystemFonts: true }).promise;

  try {
    const results = [];
    const textCheckPages = Math.min(pdf.numPages, 5);
    let sampleTextItems = 0;

    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const textContent = await page.getTextContent();
      const viewport = page.getViewport({ scale: 1.0 });

      // Filter empty/whitespace-only items and map to positioned text items
      const pageItems = textContent.items
        .filter((item) => item.str && item.str.trim().length > 0)
        .map((item) => ({
          text: item.str,
          x: item.transform[4],
          y: item.transform[5],
          width: item.width,
          height: item.height,
          fontName: item.fontName,
          hasEOL: item.hasEOL,
          pageNum: i,
          pageWidth: viewport.width,
          pageHeight: viewport.height,
        }));

      if (i <= textCheckPages) {
        sampleTextItems += pageItems.length;
        if (i === textCheckPages && sampleTextItems < 5) {
          throw new Error('NO_TEXT_LAYER');
        }
      }

      results.push({
        pageNum: i,
        items: pageItems,
        pageWidth: viewport.width,
        pageHeight: viewport.height,
      });
    }

    if (pdf.numPages === 0 || sampleTextItems < 5) {
      throw new Error('NO_TEXT_LAYER');
    }

    return results;
  } finally {
    await pdf.destroy();
  }
}
