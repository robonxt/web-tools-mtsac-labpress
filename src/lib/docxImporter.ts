import JSZip from 'jszip';
import { LabBlock, StepItem } from '../types/lab';
import { createId } from './blockFactory';

export interface ImportedDocxResult {
  labNumber: string;
  title: string;
  blocks: LabBlock[];
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

function getAttr(el: Element, localName: string): string {
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    if (attr.localName === localName || attr.name === localName) {
      return attr.value;
    }
  }
  return '';
}

function getElementsByLocalName(root: Element | Document, localName: string): Element[] {
  const result: Element[] = [];
  const all = root.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    if (all[i].localName === localName) {
      result.push(all[i]);
    }
  }
  return result;
}

function getFirstChildByLocalName(parent: Element, localName: string): Element | null {
  for (let i = 0; i < parent.children.length; i++) {
    if (parent.children[i].localName === localName) {
      return parent.children[i];
    }
  }
  return null;
}

function extractParagraphRuns(p: Element): {
  rawText: string;
  markdownText: string;
  allBold: boolean;
  styleId: string;
  isListItem: boolean;
  embedIds: string[];
} {
  const pPr = getFirstChildByLocalName(p, 'pPr');
  const pStyleEl = pPr ? getFirstChildByLocalName(pPr, 'pStyle') : null;
  const styleId = pStyleEl ? getAttr(pStyleEl, 'val') : '';
  const isListItem = Boolean(pPr && getFirstChildByLocalName(pPr, 'numPr'));

  const embedIds: string[] = [];
  const blips = getElementsByLocalName(p, 'blip');
  for (const blip of blips) {
    const rId = getAttr(blip, 'embed');
    if (rId) embedIds.push(rId);
  }

  let rawText = '';
  let markdownText = '';
  let nonEmptyRuns = 0;
  let boldRuns = 0;

  const runs = getElementsByLocalName(p, 'r');
  for (const r of runs) {
    const rPr = getFirstChildByLocalName(r, 'rPr');
    const isBold = Boolean(rPr && getFirstChildByLocalName(rPr, 'b'));
    const isItalic = Boolean(rPr && getFirstChildByLocalName(rPr, 'i'));

    let runText = '';
    for (let i = 0; i < r.children.length; i++) {
      const child = r.children[i];
      if (child.localName === 't') {
        runText += child.textContent || '';
      } else if (child.localName === 'tab') {
        runText += '  ';
      } else if (child.localName === 'br') {
        runText += '\n';
      }
    }

    if (!runText) continue;
    rawText += runText;

    if (runText.trim()) {
      nonEmptyRuns++;
      if (isBold) boldRuns++;
    }

    // Preserve inline bold/italic unless it's just blank underscores
    const trimmed = runText.trim();
    if (!trimmed || /^_+$/.test(trimmed)) {
      markdownText += runText;
    } else if (isBold && isItalic) {
      markdownText += `***${runText}***`;
    } else if (isBold) {
      markdownText += `**${runText}**`;
    } else if (isItalic) {
      markdownText += `*${runText}*`;
    } else {
      markdownText += runText;
    }
  }

  return {
    rawText: rawText.trim(),
    markdownText: markdownText.trim(),
    allBold: nonEmptyRuns > 0 && boldRuns === nonEmptyRuns,
    styleId,
    isListItem,
    embedIds,
  };
}

function extractTableData(tbl: Element): string[][] {
  const rows: string[][] = [];
  for (let i = 0; i < tbl.children.length; i++) {
    const tr = tbl.children[i];
    if (tr.localName !== 'tr') continue;
    const rowCells: string[] = [];
    for (let j = 0; j < tr.children.length; j++) {
      const tc = tr.children[j];
      if (tc.localName !== 'tc') continue;
      const cellParts: string[] = [];
      for (let k = 0; k < tc.children.length; k++) {
        const p = tc.children[k];
        if (p.localName === 'p') {
          const { rawText } = extractParagraphRuns(p);
          if (rawText) cellParts.push(rawText);
        }
      }
      rowCells.push(cellParts.join('\n').trim());
    }
    if (rowCells.some((c) => c.length > 0) || rowCells.length > 0) {
      rows.push(rowCells);
    }
  }
  return rows;
}

function isHeadingCandidate(
  styleId: string,
  rawText: string,
  allBold: boolean
): { isHeading: boolean; level: 1 | 2 | 3 } {
  const lowerStyle = styleId.toLowerCase();
  if (lowerStyle === 'title' || lowerStyle === 'heading1') {
    return { isHeading: true, level: 1 };
  }
  if (lowerStyle === 'heading2') {
    return { isHeading: true, level: 2 };
  }
  if (lowerStyle.startsWith('heading')) {
    return { isHeading: true, level: 3 };
  }
  if (
    allBold &&
    rawText.length > 0 &&
    rawText.length <= 90 &&
    !/_{3,}/.test(rawText) &&
    !rawText.endsWith('.')
  ) {
    return { isHeading: true, level: 2 };
  }
  if (/^(part\s+\d+|introduction|review questions|computer troubleshooting)\b/i.test(rawText) && rawText.length <= 90) {
    return { isHeading: true, level: 2 };
  }
  return { isHeading: false, level: 2 };
}

function cleanQuestionPrompt(text: string): { prompt: string; hasBlank: boolean } {
  const hasBlank = /_{4,}/.test(text);
  const cleaned = text
    .replace(/^\d+[\.\)]\s*/, '')
    .replace(/\s*_{4,}\s*/g, ' ')
    .trim();
  return { prompt: cleaned, hasBlank };
}

/**
 * Parses a .docx File in-browser using JSZip + DOMParser and maps its
 * headings, paragraphs, lists, tables, callout boxes, images, and questions
 * into LabPress LabBlock[] structures.
 */
export async function parseDocxFile(file: File): Promise<ImportedDocxResult> {
  const buffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);

  const docXmlFile = zip.file('word/document.xml');
  if (!docXmlFile) {
    throw new Error('Invalid .docx file: missing word/document.xml');
  }

  const parser = new DOMParser();
  const docXml = parser.parseFromString(await docXmlFile.async('text'), 'application/xml');

  // Map relationship IDs to embedded media data URLs
  const imageMap = new Map<string, string>();
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (relsFile) {
    const relsXml = parser.parseFromString(await relsFile.async('text'), 'application/xml');
    const rels = getElementsByLocalName(relsXml, 'Relationship');
    for (const rel of rels) {
      const id = getAttr(rel, 'Id');
      const target = getAttr(rel, 'Target');
      if (!id || !target || !target.includes('media/')) continue;
      const mediaPath = target.startsWith('/') ? target.slice(1) : `word/${target}`;
      const mediaFile = zip.file(mediaPath);
      if (!mediaFile) continue;
      const ext = mediaPath.split('.').pop()?.toLowerCase() || 'png';
      const mime = MIME_BY_EXT[ext] || 'image/png';
      const base64 = await mediaFile.async('base64');
      imageMap.set(id, `data:${mime};base64,${base64}`);
    }
  }

  const body = getElementsByLocalName(docXml, 'body')[0];
  if (!body) {
    throw new Error('Invalid .docx file: missing document body');
  }

  const blocks: LabBlock[] = [];
  let pendingSteps: StepItem[] = [];
  let inReviewSection = false;
  let detectedTitle = file.name.replace(/\.docx$/i, '').trim();
  let detectedLabNumber = 'Lab';
  let titleConsumed = false;

  const flushSteps = () => {
    if (pendingSteps.length === 0) return;
    blocks.push({
      id: createId('blk'),
      type: 'steps',
      title: 'Instructions',
      startNumber: 1,
      audience: 'all',
      items: pendingSteps,
    });
    pendingSteps = [];
  };

  for (let i = 0; i < body.children.length; i++) {
    const node = body.children[i];

    if (node.localName === 'tbl') {
      flushSteps();
      const rows = extractTableData(node);
      if (rows.length === 0) continue;

      // Single-cell boxed note -> CalloutBlock
      if (rows.length === 1 && rows[0].length === 1) {
        const text = rows[0][0];
        if (!text) continue;
        const colonIdx = text.indexOf(':');
        const hasShortTitle = colonIdx > 0 && colonIdx < 40;
        blocks.push({
          id: createId('blk'),
          type: 'callout',
          variant: /cleanup|warning|caution|important/i.test(text) ? 'caution' : 'info',
          title: hasShortTitle ? text.slice(0, colonIdx).trim() : 'Note',
          body: hasShortTitle ? text.slice(colonIdx + 1).trim() : text,
          audience: 'all',
        });
        continue;
      }

      const headers = rows[0].map((h, idx) => h || `Column ${idx + 1}`);
      const dataRows = rows.length > 1 ? rows.slice(1) : [headers.map(() => '')];
      blocks.push({
        id: createId('blk'),
        type: 'table',
        caption: '',
        headers,
        rows: dataRows,
        audience: 'all',
      });
      continue;
    }

    if (node.localName !== 'p') continue;

    const { rawText, markdownText, allBold, styleId, isListItem, embedIds } =
      extractParagraphRuns(node);

    // Emit any images inside this paragraph
    for (const rId of embedIds) {
      const src = imageMap.get(rId);
      if (src) {
        flushSteps();
        blocks.push({
          id: createId('blk'),
          type: 'image',
          src,
          alt: 'Imported figure',
          caption: '',
          width: 85,
          align: 'center',
          bordered: false,
          audience: 'all',
        });
      }
    }

    if (!rawText) continue;

    // Extract document title/number from first heading-like line if present
    if (!titleConsumed && blocks.length === 0) {
      const titleMatch = rawText.match(/^(?:[A-Z0-9\s]+—\s*)?(Lab\s*\d+|HW\s*\d+|Guide\s*\d+)\s*[:\-–—]\s*(.+)$/i);
      if (titleMatch) {
        detectedLabNumber = titleMatch[1].trim();
        detectedTitle = titleMatch[2].trim();
        titleConsumed = true;
        continue;
      }
    }
    titleConsumed = true;

    const heading = isHeadingCandidate(styleId, rawText, allBold);
    if (heading.isHeading && !isListItem) {
      flushSteps();
      inReviewSection = /review\s+questions/i.test(rawText);
      blocks.push({
        id: createId('blk'),
        type: 'heading',
        level: heading.level,
        text: rawText,
        audience: 'all',
      });
      continue;
    }

    const { prompt, hasBlank } = cleanQuestionPrompt(rawText);
    const isNumberedQuestion =
      (inReviewSection || hasBlank) &&
      (/^(\d+[\.\)]|\?)/.test(rawText) || rawText.endsWith('?') || hasBlank);

    if (isNumberedQuestion) {
      flushSteps();
      blocks.push({
        id: createId('blk'),
        type: 'response',
        prompt: prompt || rawText,
        points: 5,
        answerLines: rawText.endsWith('?') && !hasBlank ? 3 : 2,
        instructorSolution: '',
        audience: 'all',
      });
      continue;
    }

    if (isListItem) {
      if (inReviewSection) {
        flushSteps();
        blocks.push({
          id: createId('blk'),
          type: 'response',
          prompt: rawText,
          points: 5,
          answerLines: 3,
          instructorSolution: '',
          audience: 'all',
        });
      } else {
        pendingSteps.push({
          id: createId('stp'),
          title: '',
          body: markdownText,
          minutes: '',
          checkpoint: '',
        });
      }
      continue;
    }

    flushSteps();
    blocks.push({
      id: createId('blk'),
      type: 'paragraph',
      text: markdownText,
      audience: 'all',
    });
  }

  flushSteps();

  return {
    labNumber: detectedLabNumber,
    title: detectedTitle || 'Imported Document',
    blocks,
  };
}
