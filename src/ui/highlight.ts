import { isCjkChar } from '../engine/engine';
import { MatchGranularity } from '../engine/types';

const SENTENCE_PUNCT = new Set(['。', '！', '？', '!', '?', '；', ';']);
const CLAUSE_PUNCT = new Set(['，', ',', '、', '。', '！', '？', '!', '?', '；', ';', '：', ':']);

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Render poem paragraphs as safe HTML with matching ending characters highlighted
 * according to the active granularity (`end` | `rhyme` | `clause`).
 */
export function renderHighlightedParagraphs(
  paragraphs: string[],
  targetChars: Set<string>,
  granularity: MatchGranularity
): string {
  // Find the very last CJK character position across the whole poem
  let lastParaIdx = -1;
  let lastCharIdx = -1;
  for (let p = paragraphs.length - 1; p >= 0; p--) {
    const chars = Array.from(paragraphs[p]);
    let foundMissing = false;
    for (let i = chars.length - 1; i >= 0; i--) {
      if (chars[i] === '□') {
        foundMissing = true;
        break;
      }
      if (isCjkChar(chars[i])) {
        lastParaIdx = p;
        lastCharIdx = i;
        break;
      }
    }
    if (lastParaIdx !== -1 || foundMissing) break;
  }

  let firstClauseMarked = false;

  return paragraphs
    .map((para, pIdx) => {
      const chars = Array.from(para);
      const highlightIdx = new Set<number>();

      // Identify last CJK of this paragraph
      let paraLastCjk = -1;
      for (let i = chars.length - 1; i >= 0; i--) {
        if (chars[i] === '□') {
          break;
        }
        if (isCjkChar(chars[i])) {
          paraLastCjk = i;
          break;
        }
      }

      if (granularity === 'end') {
        if (pIdx === lastParaIdx && lastCharIdx >= 0 && targetChars.has(chars[lastCharIdx])) {
          highlightIdx.add(lastCharIdx);
        }
      } else {
        const punctSet = granularity === 'rhyme' ? SENTENCE_PUNCT : CLAUSE_PUNCT;

        if (paraLastCjk >= 0 && targetChars.has(chars[paraLastCjk])) {
          highlightIdx.add(paraLastCjk);
        }

        let lastCjkBeforePunct = -1;
        for (let i = 0; i < chars.length; i++) {
          const ch = chars[i];
          if (ch === '□') {
            lastCjkBeforePunct = -1;
          } else if (isCjkChar(ch)) {
            lastCjkBeforePunct = i;
          } else if (punctSet.has(ch)) {
            if (lastCjkBeforePunct >= 0 && targetChars.has(chars[lastCjkBeforePunct])) {
              highlightIdx.add(lastCjkBeforePunct);
            }
            lastCjkBeforePunct = -1;
          } else if (
            granularity === 'rhyme' &&
            !firstClauseMarked &&
            CLAUSE_PUNCT.has(ch)
          ) {
            firstClauseMarked = true;
            if (lastCjkBeforePunct >= 0 && targetChars.has(chars[lastCjkBeforePunct])) {
              highlightIdx.add(lastCjkBeforePunct);
            }
          }
        }
      }

      let html = '';
      for (let i = 0; i < chars.length; i++) {
        const safe = escapeHtml(chars[i]);
        if (highlightIdx.has(i)) {
          html += `<mark class="match-char">${safe}</mark>`;
        } else {
          html += safe;
        }
      }
      return `<p class="poem-para">${html}</p>`;
    })
    .join('');
}
