/* ==========================================================================
   ST Vault — Dual-Track Frontend Card Sandbox Engine
   Modeled after SillyTavern JS-Slash-Runner (酒馆助手):
   - isFrontendHtml(code) classifier
   - Track A: Pre-Markdown bare HTML document & interactive component extractor
   - replaceVhInContent(html): 4-class vh -> var(--TH-viewport-height) rewrite
   - createSrcContent(html, opts): HTML5 shell, base reset, anti-collapse CSS,
     offline zero-crash TavernHelper / SillyTavern / $ / _ shims, and
     power-saving 5-frame rAF height-tracking loop
   - Lazy IntersectionObserver (400px rootMargin) srcdoc mounting, viewport
     height resize broadcast, and offline toast forwarding
   ========================================================================== */

const FRONTEND_DOC_RE = /<(?:!doctype|html|head|body)(?=[\s/>])/i;
const FRONTEND_ACTIVE_TAG_RE = /<(?:style|script)(?=[\s/>])/i;
const FRONTEND_UI_TAG_RE = /<(?:div|section|main|details|article|aside|header|footer|nav|figure|fieldset|dialog|svg|canvas|button|table|form|ul|ol)(?=[\s/>])/i;

/**
 * Determine whether a code snippet qualifies as a renderable frontend HTML card.
 * Plain code examples (e.g. a lone <div> snippet without style/script/doc tags)
 * return false and remain untouched code blocks.
 */
export function isFrontendHtml(code) {
  if (typeof code !== 'string') return false;
  const trimmed = code.trim();
  if (!trimmed || !trimmed.includes('<')) return false;
  if (FRONTEND_DOC_RE.test(trimmed)) return true;
  if (FRONTEND_ACTIVE_TAG_RE.test(trimmed) && FRONTEND_UI_TAG_RE.test(trimmed)) {
    return true;
  }
  return false;
}

/* ==========================================================================
   Track A: Pre-Markdown Bare Frontend Card Extractor
   - Strictly skips fenced code blocks (``` / ~~~), leaving them for Track B
   - Extracts:
     1) Bare complete HTML documents (<!DOCTYPE / <html / <head to closing)
     2) Bare interactive component blocks containing <script>...</script> plus
        immediately adjacent <style>, <link>/<meta>, and top-level HTML containers
     3) Bare self-contained <style>...</style> + UI container cards (e.g. pure CSS cards)
   - Never swallows normal novel prose or <details class="st-cot"> thinking blocks
   ========================================================================== */

const TRACK_A_CONTAINER_TAGS = new Set([
  'div', 'section', 'main', 'article', 'aside', 'header', 'footer',
  'nav', 'table', 'form', 'svg', 'canvas', 'button', 'details',
  'figure', 'fieldset', 'ul', 'ol', 'dl', 'center', 'blockquote',
  'audio', 'video', 'iframe', 'template', 'dialog',
]);

const TRACK_A_VOID_META_TAGS = new Set(['link', 'meta', 'base']);

/**
 * Find fenced code block ranges [start, end) so Track A never touches them.
 * Handles 3+ backticks or tildes, line-anchored closing fences (safe with JS
 * template literal backticks inside HTML cards), and single-line inline fences.
 */
export function findFencedCodeRanges(text) {
  const ranges = [];
  if (!text || typeof text !== 'string') return ranges;

  const len = text.length;
  let pos = 0;

  while (pos < len) {
    const lineEnd = text.indexOf('\n', pos);
    const nextPos = lineEnd === -1 ? len : lineEnd + 1;
    const rawLine = lineEnd === -1 ? text.slice(pos) : text.slice(pos, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})([^\r\n]*)$/);
    if (openMatch) {
      const fence = openMatch[1];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const rest = openMatch[2] || '';

      // Single-line inline fence e.g. ```html <div>...</div>``` or ```html<!DOCTYPE ...></html>```
      const inlineCloseIdx = fenceChar === '`' ? rest.lastIndexOf(fence) : -1;
      if (inlineCloseIdx !== -1) {
        const startIdx = pos + line.indexOf(fence);
        const endIdx = pos + line.indexOf(fence) + fenceLen + inlineCloseIdx + fenceLen;
        ranges.push([startIdx, endIdx]);
        pos = nextPos;
        continue;
      }

      // Multi-line fence: scan until matching closing fence line
      const blockStart = pos;
      let scan = nextPos;
      let foundEnd = -1;
      const closeRe = new RegExp(`^[ \\t]*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`);
      const tailCloseRe = new RegExp(`>[ \\t]*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`);

      while (scan < len) {
        const sLineEnd = text.indexOf('\n', scan);
        const sNext = sLineEnd === -1 ? len : sLineEnd + 1;
        const sRaw = sLineEnd === -1 ? text.slice(scan) : text.slice(scan, sLineEnd);
        const sLine = sRaw.endsWith('\r') ? sRaw.slice(0, -1) : sRaw;
        if (closeRe.test(sLine) || tailCloseRe.test(sLine)) {
          foundEnd = sNext;
          break;
        }
        scan = sNext;
      }

      if (foundEnd !== -1) {
        ranges.push([blockStart, foundEnd]);
        pos = foundEnd;
        continue;
      }
    }

    pos = nextPos;
  }

  return ranges;
}

/**
 * Find the end index (exclusive) of an HTML tag opening starting at `start` ('<'),
 * respecting single/double quoted attributes so '>' inside attributes won't terminate early.
 */
function findTagOpenEnd(src, start) {
  let i = start + 1;
  const len = src.length;
  let quote = '';
  while (i < len) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        return i + 1;
      }
    }
    i += 1;
  }
  return -1;
}

/**
 * Scan forward from `start` for a closing tag `</tagName>` while skipping
 * nested `<script>...</script>`, `<style>...</style>`, and HTML comments.
 * When `balanceNested` is true, balances nested `<tagName>` pairs.
 */
function findMatchingCloseTag(src, tagName, afterOpenIdx, balanceNested = true) {
  const lowerTag = tagName.toLowerCase();
  const len = src.length;
  let depth = 1;
  let i = afterOpenIdx;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) return -1;

    // Skip HTML comments
    if (src.startsWith('<!--', lt)) {
      const cEnd = src.indexOf('-->', lt + 4);
      i = cEnd === -1 ? len : cEnd + 3;
      continue;
    }

    // Skip <script>...</script> interiors (unless we're searching for </script> itself)
    if (lowerTag !== 'script' && /^<script(?=[\s/>])/i.test(src.slice(lt, lt + 10))) {
      const openEnd = findTagOpenEnd(src, lt);
      if (openEnd === -1) return -1;
      const closeM = src.slice(openEnd).match(/<\/script\s*>/i);
      i = closeM ? openEnd + closeM.index + closeM[0].length : len;
      continue;
    }

    // Skip <style>...</style> interiors (unless we're searching for </style> itself)
    if (lowerTag !== 'style' && /^<style(?=[\s/>])/i.test(src.slice(lt, lt + 9))) {
      const openEnd = findTagOpenEnd(src, lt);
      if (openEnd === -1) return -1;
      const closeM = src.slice(openEnd).match(/<\/style\s*>/i);
      i = closeM ? openEnd + closeM.index + closeM[0].length : len;
      continue;
    }

    // Closing tag check
    const closeMatch = src.slice(lt, lt + lowerTag.length + 12).match(new RegExp(`^<\\/${lowerTag}\\s*>`, 'i'));
    if (closeMatch) {
      depth -= 1;
      if (depth === 0) {
        return lt + closeMatch[0].length;
      }
      i = lt + closeMatch[0].length;
      continue;
    }

    // Nested opening tag check
    if (balanceNested) {
      const openCheck = src.slice(lt, lt + lowerTag.length + 3).match(new RegExp(`^<${lowerTag}(?=[\\s/>])`, 'i'));
      if (openCheck) {
        const openEnd = findTagOpenEnd(src, lt);
        if (openEnd !== -1) {
          const isSelfClosed = src[openEnd - 2] === '/';
          if (!isSelfClosed) depth += 1;
          i = openEnd;
          continue;
        }
      }
    }

    i = lt + 1;
  }

  return -1;
}

function isCotDetailsTag(openTagText) {
  return /^<details\b[^>]*\bclass\s*=\s*(?:"[^"]*\b(?:st-cot|st-cot-details|mes_reasoning_details)\b[^"]*"|'[^']*\b(?:st-cot|st-cot-details|mes_reasoning_details)\b[^']*'|(?:st-cot|st-cot-details|mes_reasoning_details)\b)/i.test(openTagText);
}

/**
 * Try to parse a single top-level HTML unit at `pos` inside a non-fenced text segment.
 * Returns { type, start, end, hasScript, isDocClose } or null.
 */
function parseTopLevelHtmlUnit(src, pos) {
  if (src[pos] !== '<') return null;

  // 1. HTML comment (preserve existing placeholders as non-card barriers)
  if (src.startsWith('<!--', pos)) {
    const cEnd = src.indexOf('-->', pos + 4);
    if (cEnd === -1) return null;
    const raw = src.slice(pos, cEnd + 3);
    if (/^<!--\s*ST_SANDBOX_CARD_\d+\s*-->$/.test(raw)) return null;
    return { type: 'comment', start: pos, end: cEnd + 3, hasScript: false };
  }

  // 2. <!DOCTYPE ...>
  if (/^<!doctype(?=\s|>)/i.test(src.slice(pos, pos + 12))) {
    const end = findTagOpenEnd(src, pos);
    if (end === -1) return null;
    return { type: 'doctype', start: pos, end, hasScript: false };
  }

  // 3. Opening tag name
  const nameMatch = src.slice(pos, pos + 40).match(/^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/);
  if (!nameMatch) return null;

  const tagName = nameMatch[1].toLowerCase();
  const openEnd = findTagOpenEnd(src, pos);
  if (openEnd === -1) return null;
  const openTag = src.slice(pos, openEnd);
  const isSelfClosing = openTag.endsWith('/>');

  // Exclude ST Vault thinking collapse blocks from being sucked into an interactive card
  if (tagName === 'details' && isCotDetailsTag(openTag)) {
    return null;
  }

  if (tagName === 'html') {
    const closeEnd = findMatchingCloseTag(src, 'html', openEnd, true);
    if (closeEnd === -1) return null;
    const raw = src.slice(pos, closeEnd);
    return { type: 'html', start: pos, end: closeEnd, hasScript: /<script(?=[\s/>])/i.test(raw), isDocClose: true };
  }

  if (tagName === 'head') {
    const closeEnd = findMatchingCloseTag(src, 'head', openEnd, true);
    if (closeEnd === -1) return null;
    const raw = src.slice(pos, closeEnd);
    return { type: 'head', start: pos, end: closeEnd, hasScript: /<script(?=[\s/>])/i.test(raw) };
  }

  if (tagName === 'body') {
    const closeEnd = findMatchingCloseTag(src, 'body', openEnd, true);
    if (closeEnd === -1) return null;
    const raw = src.slice(pos, closeEnd);
    return { type: 'body', start: pos, end: closeEnd, hasScript: /<script(?=[\s/>])/i.test(raw), isDocClose: true };
  }

  if (tagName === 'script') {
    if (isSelfClosing) {
      return { type: 'script', start: pos, end: openEnd, hasScript: true };
    }
    const closeM = src.slice(openEnd).match(/<\/script\s*>/i);
    if (!closeM) return null;
    return { type: 'script', start: pos, end: openEnd + closeM.index + closeM[0].length, hasScript: true };
  }

  if (tagName === 'style') {
    if (isSelfClosing) {
      return { type: 'style', start: pos, end: openEnd, hasScript: false, hasStyle: true };
    }
    const closeM = src.slice(openEnd).match(/<\/style\s*>/i);
    if (!closeM) return null;
    return { type: 'style', start: pos, end: openEnd + closeM.index + closeM[0].length, hasScript: false, hasStyle: true };
  }

  if (tagName === 'title') {
    const closeM = src.slice(openEnd).match(/<\/title\s*>/i);
    if (!closeM) return null;
    return { type: 'meta', start: pos, end: openEnd + closeM.index + closeM[0].length, hasScript: false, hasStyle: false };
  }

  if (TRACK_A_VOID_META_TAGS.has(tagName)) {
    return { type: 'meta', start: pos, end: openEnd, hasScript: false, hasStyle: false };
  }

  if (tagName === 'input') {
    return { type: 'control', start: pos, end: openEnd, hasScript: false, hasStyle: false };
  }

  if (tagName === 'label') {
    if (isSelfClosing) {
      return { type: 'control', start: pos, end: openEnd, hasScript: false, hasStyle: false };
    }
    const closeEnd = findMatchingCloseTag(src, 'label', openEnd, true);
    if (closeEnd === -1) return null;
    const raw = src.slice(pos, closeEnd);
    return {
      type: 'control',
      start: pos,
      end: closeEnd,
      hasScript: /<script(?=[\s/>])/i.test(raw),
      hasStyle: /<style(?=[\s/>])/i.test(raw),
    };
  }

  if (TRACK_A_CONTAINER_TAGS.has(tagName)) {
    if (isSelfClosing) {
      return { type: 'container', start: pos, end: openEnd, hasScript: false, hasStyle: false };
    }
    const closeEnd = findMatchingCloseTag(src, tagName, openEnd, true);
    if (closeEnd === -1) return null;
    const raw = src.slice(pos, closeEnd);
    return {
      type: 'container',
      start: pos,
      end: closeEnd,
      hasScript: /<script(?=[\s/>])/i.test(raw),
      hasStyle: /<style(?=[\s/>])/i.test(raw),
    };
  }

  return null;
}

/**
 * Scan a non-fenced text segment and extract Track A bare HTML documents,
 * bare <script>-powered interactive clusters, and bare <style> + UI container cards into `cards`.
 */
function extractTrackAFromSegment(segment, cards, staticShadowCards = null) {
  if (!segment || !segment.includes('<')) return segment;

  // Quick pre-filter: bare full doc, <script> block, or <style> paired with a UI container
  const hasDocOrScript = FRONTEND_DOC_RE.test(segment) || /<script(?=[\s/>])/i.test(segment);
  const hasStyleAndUi = /<style(?=[\s/>])/i.test(segment) && FRONTEND_UI_TAG_RE.test(segment);
  if (!hasDocOrScript && !hasStyleAndUi) {
    return segment;
  }

  // Tokenize top-level HTML units within this segment
  const units = [];
  let i = 0;
  const len = segment.length;

  while (i < len) {
    const lt = segment.indexOf('<', i);
    if (lt === -1) break;
    const unit = parseTopLevelHtmlUnit(segment, lt);
    if (unit) {
      units.push(unit);
      i = unit.end;
    } else {
      i = lt + 1;
    }
  }

  if (units.length === 0) return segment;

  // Group units separated ONLY by whitespace into contiguous clusters,
  // splitting after complete document closers (</html> or </body>) or blank-line-separated new cards
  const clusters = [];
  let current = [units[0]];

  for (let u = 1; u < units.length; u++) {
    const prev = units[u - 1];
    const curr = units[u];
    const gap = segment.slice(prev.end, curr.start);
    const onlyWhitespace = /^[\s\r\n]*$/.test(gap);
    const hasBlankLine = /\n[ \t]*\n/.test(gap);

    // End cluster right after </html> or </body>, except when immediately followed by companion <script>/<style>
    const isCompanionTail = curr.type === 'script' || curr.type === 'style';
    const prevClosedDoc =
      (prev.type === 'html' && !isCompanionTail) ||
      (prev.type === 'body' && curr.type !== 'html' && !isCompanionTail);
    // Also split when a completed card container/script is followed across a blank line by a fresh card starter
    const startsFreshCardAfterBlankLine =
      hasBlankLine &&
      (prev.type === 'container' || prev.type === 'script') &&
      (curr.type === 'style' || curr.type === 'doctype' || curr.type === 'html' || curr.type === 'head' || curr.type === 'body');

    if (onlyWhitespace && !prevClosedDoc && !startsFreshCardAfterBlankLine) {
      current.push(curr);
    } else {
      clusters.push(current);
      current = [curr];
    }
  }
  clusters.push(current);

  // Determine which clusters qualify for Track A extraction (iframe sandbox vs isolated Shadow DOM)
  const replacements = [];
  for (const cluster of clusters) {
    // Trim leading/trailing pure HTML comments from a cluster so stray comments aren't swallowed
    let startIdx = 0;
    let endIdx = cluster.length - 1;
    while (startIdx <= endIdx && cluster[startIdx].type === 'comment') startIdx++;
    while (endIdx >= startIdx && cluster[endIdx].type === 'comment') endIdx--;
    if (startIdx > endIdx) continue;

    const trimmedCluster = cluster.slice(startIdx, endIdx + 1);
    const hasDocTag = trimmedCluster.some(u =>
      u.type === 'doctype' || u.type === 'html' || u.type === 'head' || u.type === 'body'
    );
    const hasScript = trimmedCluster.some(u => u.hasScript);
    const hasStyle = trimmedCluster.some(u => u.hasStyle || u.type === 'style');
    const hasContainer = trimmedCluster.some(u => u.type === 'container');

    if (!hasDocTag && !hasScript && !(hasStyle && hasContainer)) continue;

    const spanStart = trimmedCluster[0].start;
    const spanEnd = trimmedCluster[trimmedCluster.length - 1].end;
    const rawHtml = segment.slice(spanStart, spanEnd);

    if (!isFrontendHtml(rawHtml)) continue;

    const hasInlineEventHandler = /\son[a-z]+\s*=/i.test(rawHtml);
    const isStaticStyleCard =
      !hasDocTag &&
      !hasScript &&
      !hasInlineEventHandler &&
      hasStyle &&
      hasContainer;

    if (isStaticStyleCard && Array.isArray(staticShadowCards)) {
      const shadowIdx = staticShadowCards.length;
      staticShadowCards.push(rawHtml);
      replacements.push({
        start: spanStart,
        end: spanEnd,
        placeholder: `\n\n\u0000SHADOWCARD_${shadowIdx}\u0000\n\n`,
      });
    } else {
      const cardIdx = cards.length;
      cards.push(rawHtml);
      replacements.push({
        start: spanStart,
        end: spanEnd,
        placeholder: `\n\n\u0000SANDBOXCARD_${cardIdx}\u0000\n\n`,
      });
    }
  }

  if (replacements.length === 0) return segment;

  let out = '';
  let cursor = 0;
  for (const rep of replacements) {
    out += segment.slice(cursor, rep.start);
    out += rep.placeholder;
    cursor = rep.end;
  }
  out += segment.slice(cursor);
  return out;
}

/**
 * Track A entry point: extract bare frontend HTML documents & interactive <script>
 * cards into `cards` (\u0000SANDBOXCARD_N\u0000 -> iframe sandbox), and bare static
 * `<style> + HTML` cards into `staticShadowCards` (\u0000SHADOWCARD_N\u0000 -> Shadow DOM).
 */
export function extractBareFrontendCards(text, existingCards = null, existingStaticCards = null) {
  const cards = Array.isArray(existingCards) ? existingCards : [];
  const staticShadowCards = Array.isArray(existingStaticCards) ? existingStaticCards : null;
  if (!text || typeof text !== 'string') {
    return { text: '', cards, staticShadowCards: staticShadowCards || [] };
  }
  const hasDocOrScript = FRONTEND_DOC_RE.test(text) || /<script(?=[\s/>])/i.test(text);
  const hasStyleAndUi = /<style(?=[\s/>])/i.test(text) && FRONTEND_UI_TAG_RE.test(text);
  if (!hasDocOrScript && !hasStyleAndUi) {
    return { text, cards, staticShadowCards: staticShadowCards || [] };
  }

  const fencedRanges = findFencedCodeRanges(text);

  if (fencedRanges.length === 0) {
    return {
      text: extractTrackAFromSegment(text, cards, staticShadowCards),
      cards,
      staticShadowCards: staticShadowCards || [],
    };
  }

  let out = '';
  let cursor = 0;
  for (const [fStart, fEnd] of fencedRanges) {
    if (fStart > cursor) {
      out += extractTrackAFromSegment(text.slice(cursor, fStart), cards, staticShadowCards);
    }
    out += text.slice(fStart, fEnd);
    cursor = fEnd;
  }
  if (cursor < text.length) {
    out += extractTrackAFromSegment(text.slice(cursor), cards, staticShadowCards);
  }

  return { text: out, cards, staticShadowCards: staticShadowCards || [] };
}

/* ==========================================================================
   Port of JS-Slash-Runner replaceVhInContent
   4 replacement classes to eliminate min-height/height vh feedback loops:
   1. CSS declaration blocks inside <style>...</style>
   2. Inline style="..." / style='...' attributes
   3. JS .style.minHeight / .style.height / .style.maxHeight = "...vh"
   4. JS .setProperty('min-height' | 'height' | 'max-height', "...vh")
   ========================================================================== */

function formatVhReplacement(numStr) {
  const num = parseFloat(numStr);
  if (!Number.isFinite(num)) return `${numStr}vh`;
  if (num === 0) return '0px';
  if (num === 100) return 'var(--TH-viewport-height)';
  return `calc(var(--TH-viewport-height) * ${numStr}/100)`;
}

function replaceVhInCssValue(val) {
  return val.replace(/(^|[\s,(+\-*/])(\d+(?:\.\d+)?|\.\d+)(?:[dsl]?vh)\b/gi, (_, prefix, numStr) => {
    return `${prefix}${formatVhReplacement(numStr)}`;
  });
}

function replaceVhInStyleBlock(cssText) {
  // Rewrite vh only inside CSS declaration values inside rule blocks { ... },
  // avoiding selectors like .panel-100vh and @media (min-height: ...) conditions.
  let out = '';
  let i = 0;
  const len = cssText.length;
  let braceDepth = 0;
  let inAtRuleHeader = false;

  while (i < len) {
    const ch = cssText[i];

    // Preserve comments
    if (ch === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      const chunk = end === -1 ? cssText.slice(i) : cssText.slice(i, end + 2);
      out += chunk;
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Preserve strings
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (cssText[j] === '\\') { j += 2; continue; }
        if (cssText[j] === q) { j += 1; break; }
        j += 1;
      }
      out += cssText.slice(i, j);
      i = j;
      continue;
    }

    if (ch === '@' && braceDepth >= 0) {
      inAtRuleHeader = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      inAtRuleHeader = false;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      inAtRuleHeader = false;
      out += ch;
      i += 1;
      continue;
    }

    // Inside a rule block (and not an @media/@supports header), rewrite property values after ':'
    if (ch === ':' && braceDepth > 0 && !inAtRuleHeader) {
      // Skip pseudo-classes/elements in nested selectors (e.g. &:hover { ... } or ::before)
      if (cssText[i + 1] === ':') {
        out += '::';
        i += 2;
        continue;
      }
      // Scan value until ';' or '}' or '{'
      let j = i + 1;
      let valQuote = '';
      let isSelectorPseudo = false;
      while (j < len) {
        const c = cssText[j];
        if (valQuote) {
          if (c === '\\') { j += 2; continue; }
          if (c === valQuote) valQuote = '';
        } else {
          if (c === '"' || c === "'") {
            valQuote = c;
          } else if (c === '{') {
            isSelectorPseudo = true;
            break;
          } else if (c === ';' || c === '}') {
            break;
          }
        }
        j += 1;
      }
      const valueChunk = cssText.slice(i + 1, j);
      out += ':' + (isSelectorPseudo ? valueChunk : replaceVhInCssValue(valueChunk));
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

export function replaceVhInContent(html) {
  if (!html || typeof html !== 'string') return '';
  if (!/vh\b/i.test(html)) return html;

  let result = html;

  // 1. CSS declaration blocks inside <style>...</style>
  result = result.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, open, cssBody, close) => {
    return `${open}${replaceVhInStyleBlock(cssBody)}${close}`;
  });

  // 2. Inline style="..." and style='...' attributes
  result = result.replace(/(\bstyle\s*=\s*")([^"]*)(")/gi, (_, pre, styleVal, post) => {
    return `${pre}${replaceVhInCssValue(styleVal)}${post}`;
  });
  result = result.replace(/(\bstyle\s*=\s*')([^']*)(')/gi, (_, pre, styleVal, post) => {
    return `${pre}${replaceVhInCssValue(styleVal)}${post}`;
  });

  // 3. JS .style.minHeight / .style.height / .style.maxHeight = "...vh"
  result = result.replace(
    /(\.style\.(?:minHeight|maxHeight|height)\s*=\s*)(['"`])([^'"`\r\n]*?)\2/g,
    (_, prefix, quote, val) => `${prefix}${quote}${replaceVhInCssValue(val)}${quote}`
  );

  // 4. JS .setProperty('min-height' | 'height' | 'max-height', "...vh")
  result = result.replace(
    /(\.setProperty\s*\(\s*(['"`])(?:min-height|max-height|height)\2\s*,\s*)(['"`])([^'"`\r\n]*?)\3/gi,
    (_, prefix, _propQ, valQ, val) => `${prefix}${valQ}${replaceVhInCssValue(val)}${valQ}`
  );

  return result;
}

/* ==========================================================================
   Offline Zero-Crash Shims (TavernHelper / SillyTavern / $ / _ / toastr)
   Injected at the very front of <head>, BEFORE any card scripts execute.
   Only mounts when globals are undefined, allowing card-bundled jQuery/Lodash
   to overwrite seamlessly.
   ========================================================================== */

function isPlainObj(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Safely serialize any JSON-compatible value for inline <script> injection,
 * preventing </script>, <!--, or Unicode line separators from breaking script parsing.
 */
export function safeJsonForInlineScript(val) {
  let json;
  try {
    json = JSON.stringify(val === undefined ? null : val);
  } catch (_) {
    json = 'null';
  }
  if (typeof json !== 'string') json = 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildOfflineShimScript({
  cardId = '',
  userName = 'User',
  charName = 'Character',
  floorIdx = 0,
  totalFloors = 1,
  swipeId = 0,
  swipeVariables = null,
  floorVariables = null,
  chatVariables = null,
  floorMessage = '',
  floorIsUser = false,
} = {}) {
  const safeId = safeJsonForInlineScript(String(cardId || ''));
  const safeUser = safeJsonForInlineScript(String(userName || 'User'));
  const safeChar = safeJsonForInlineScript(String(charName || 'Character'));
  const safeFloorIdx = Number.isFinite(Number(floorIdx)) && Number(floorIdx) >= 0 ? Math.floor(Number(floorIdx)) : 0;
  const parsedTotal = Number.isFinite(Number(totalFloors)) && Number(totalFloors) > 0 ? Math.floor(Number(totalFloors)) : 1;
  const safeTotalFloors = Math.max(parsedTotal, safeFloorIdx + 1);
  const safeSwipeId = Number.isFinite(Number(swipeId)) && Number(swipeId) >= 0 ? Math.floor(Number(swipeId)) : 0;
  const isNonEmptyPlain = (v) => isPlainObj(v) && Object.keys(v).length > 0;
  const resolvedFloorVars = (
    (Array.isArray(swipeVariables) && isNonEmptyPlain(swipeVariables[safeSwipeId]) ? swipeVariables[safeSwipeId] : null) ||
    (isNonEmptyPlain(floorVariables) ? floorVariables : null) ||
    (isNonEmptyPlain(chatVariables) ? chatVariables : null) ||
    {}
  );
  const safeFloorVars = safeJsonForInlineScript(resolvedFloorVars);
  const safeChatVars = safeJsonForInlineScript(isNonEmptyPlain(chatVariables) ? chatVariables : {});
  const safeFloorMessage = safeJsonForInlineScript(typeof floorMessage === 'string' ? floorMessage : '');
  const safeFloorIsUser = Boolean(floorIsUser);

  return `<script data-st-vault="offline-shim">
(function(){
  var CARD_ID = ${safeId};
  var USER_NAME = ${safeUser};
  var CHAR_NAME = ${safeChar};
  var FLOOR_IDX = ${safeFloorIdx};
  var TOTAL_FLOORS = ${safeTotalFloors};
  var SWIPE_ID = ${safeSwipeId};
  var INITIAL_FLOOR_VARS = ${safeFloorVars};
  var INITIAL_CHAT_VARS = ${safeChatVars};
  var FLOOR_MESSAGE = ${safeFloorMessage};
  var FLOOR_IS_USER = ${safeFloorIsUser};
  var OFFLINE_MSG = '离线归档模式仅支持卡片本地交互';
  var lastToastAt = 0;

  function notifyOffline(action) {
    var now = Date.now();
    if (now - lastToastAt < 650) return;
    lastToastAt = now;
    try {
      window.parent.postMessage({
        type: 'st-card-offline-toast',
        id: CARD_ID,
        message: OFFLINE_MSG,
        action: action || ''
      }, '*');
    } catch (_) {}
  }

  /* ---- 1. Lightweight jQuery ($) fallback (only when $ & jQuery undefined) ---- */
  if (typeof window.$ === 'undefined' && typeof window.jQuery === 'undefined') {
    var dataStore = new WeakMap();
    var displayStore = new WeakMap();
    var listenerStore = new WeakMap();

    function getDataMap(el) {
      var m = dataStore.get(el);
      if (!m) { m = Object.create(null); dataStore.set(el, m); }
      return m;
    }

    function camelToKebab(s) {
      return String(s).replace(/([A-Z])/g, '-$1').toLowerCase();
    }

    function kebabToCamel(s) {
      return String(s).replace(/-([a-z])/g, function(_, c) { return c.toUpperCase(); });
    }

    function parseHtmlNodes(html) {
      var tpl = document.createElement('template');
      tpl.innerHTML = html.trim();
      return Array.prototype.slice.call(tpl.content.childNodes);
    }

    function resolveContext(ctx) {
      if (!ctx) return document;
      if (ctx instanceof MiniJQ) return ctx[0] || document;
      if (ctx.querySelectorAll) return ctx;
      return document;
    }

    function MiniJQ(selector, context) {
      if (!(this instanceof MiniJQ)) {
        if (typeof selector === 'function') {
          if (document.readyState !== 'loading') {
            setTimeout(selector, 0);
          } else {
            document.addEventListener('DOMContentLoaded', selector, { once: true });
          }
          return new MiniJQ(document);
        }
        return new MiniJQ(selector, context);
      }

      var nodes = [];
      if (!selector) {
        nodes = [];
      } else if (selector instanceof MiniJQ) {
        return selector;
      } else if (typeof selector === 'string') {
        var trimmed = selector.trim();
        if (trimmed[0] === '<' && trimmed[trimmed.length - 1] === '>') {
          nodes = parseHtmlNodes(trimmed);
        } else {
          try {
            nodes = Array.prototype.slice.call(resolveContext(context).querySelectorAll(trimmed));
          } catch (_) {
            nodes = [];
          }
        }
      } else if (selector.nodeType || selector === window) {
        nodes = [selector];
      } else if (typeof selector.length === 'number') {
        for (var i = 0; i < selector.length; i++) {
          if (selector[i]) nodes.push(selector[i]);
        }
      }

      for (var k = 0; k < nodes.length; k++) {
        this[k] = nodes[k];
      }
      this.length = nodes.length;
    }

    MiniJQ.prototype = {
      constructor: MiniJQ,
      each: function(fn) {
        if (typeof fn !== 'function') return this;
        for (var i = 0; i < this.length; i++) {
          if (fn.call(this[i], i, this[i]) === false) break;
        }
        return this;
      },
      eq: function(idx) {
        var i = idx < 0 ? this.length + idx : idx;
        return new MiniJQ(i >= 0 && i < this.length ? this[i] : null);
      },
      first: function() { return this.eq(0); },
      last: function() { return this.eq(this.length - 1); },
      get: function(idx) {
        if (idx === undefined) {
          var arr = [];
          for (var i = 0; i < this.length; i++) arr.push(this[i]);
          return arr;
        }
        var n = idx < 0 ? this.length + idx : idx;
        return this[n];
      },
      find: function(sel) {
        var out = [];
        var seen = new Set();
        this.each(function(_, el) {
          if (!el || !el.querySelectorAll) return;
          try {
            var found = el.querySelectorAll(sel);
            for (var i = 0; i < found.length; i++) {
              if (!seen.has(found[i])) { seen.add(found[i]); out.push(found[i]); }
            }
          } catch (_) {}
        });
        return new MiniJQ(out);
      },
      children: function(sel) {
        var out = [];
        this.each(function(_, el) {
          if (!el || !el.children) return;
          for (var i = 0; i < el.children.length; i++) {
            var c = el.children[i];
            if (!sel || (c.matches && c.matches(sel))) out.push(c);
          }
        });
        return new MiniJQ(out);
      },
      parent: function() {
        var out = [];
        this.each(function(_, el) {
          if (el && el.parentElement && out.indexOf(el.parentElement) === -1) out.push(el.parentElement);
        });
        return new MiniJQ(out);
      },
      closest: function(sel) {
        var out = [];
        this.each(function(_, el) {
          if (el && el.closest) {
            try {
              var m = el.closest(sel);
              if (m && out.indexOf(m) === -1) out.push(m);
            } catch (_) {}
          }
        });
        return new MiniJQ(out);
      },
      siblings: function(sel) {
        var out = [];
        this.each(function(_, el) {
          if (!el || !el.parentElement) return;
          var kids = el.parentElement.children;
          for (var i = 0; i < kids.length; i++) {
            var k = kids[i];
            if (k !== el && (!sel || (k.matches && k.matches(sel))) && out.indexOf(k) === -1) {
              out.push(k);
            }
          }
        });
        return new MiniJQ(out);
      },
      on: function(events, selectorOrFn, maybeFn) {
        var delegateSel = typeof selectorOrFn === 'string' ? selectorOrFn : null;
        var handler = delegateSel ? maybeFn : selectorOrFn;
        if (typeof handler !== 'function' || typeof events !== 'string') return this;
        var evList = events.trim().split(/\\s+/).filter(Boolean);
        return this.each(function(_, el) {
          if (!el || !el.addEventListener) return;
          var reg = listenerStore.get(el);
          if (!reg) { reg = []; listenerStore.set(el, reg); }
          for (var i = 0; i < evList.length; i++) {
            var parts = evList[i].split('.');
            var evType = parts[0];
            var ns = parts.slice(1).join('.');
            if (!evType) continue;
            var wrapped = delegateSel
              ? (function(sel, fn) {
                  return function(ev) {
                    var target = ev.target && ev.target.closest ? ev.target.closest(sel) : null;
                    if (target && el.contains(target)) {
                      fn.call(target, ev);
                    }
                  };
                })(delegateSel, handler)
              : handler;
            el.addEventListener(evType, wrapped);
            reg.push({ type: evType, ns: ns, orig: handler, wrapped: wrapped });
          }
        });
      },
      off: function(events, handler) {
        var evList = typeof events === 'string' ? events.trim().split(/\\s+/).filter(Boolean) : [];
        return this.each(function(_, el) {
          var reg = listenerStore.get(el);
          if (!reg || !el.removeEventListener) return;
          var kept = [];
          for (var i = 0; i < reg.length; i++) {
            var item = reg[i];
            var remove = false;
            if (evList.length === 0) {
              remove = !handler || item.orig === handler;
            } else {
              for (var j = 0; j < evList.length; j++) {
                var parts = evList[j].split('.');
                var t = parts[0];
                var ns = parts.slice(1).join('.');
                var typeMatch = !t || item.type === t;
                var nsMatch = !ns || item.ns === ns;
                var fnMatch = !handler || item.orig === handler;
                if (typeMatch && nsMatch && fnMatch) { remove = true; break; }
              }
            }
            if (remove) el.removeEventListener(item.type, item.wrapped);
            else kept.push(item);
          }
          listenerStore.set(el, kept);
        });
      },
      one: function(events, selectorOrFn, maybeFn) {
        var self = this;
        var delegateSel = typeof selectorOrFn === 'string' ? selectorOrFn : null;
        var handler = delegateSel ? maybeFn : selectorOrFn;
        if (typeof handler !== 'function') return this;
        var onceFn = function(ev) {
          self.off(events, onceFn);
          return handler.call(this, ev);
        };
        return delegateSel ? this.on(events, delegateSel, onceFn) : this.on(events, onceFn);
      },
      click: function(fn) {
        if (typeof fn === 'function') return this.on('click', fn);
        return this.each(function(_, el) { if (el && typeof el.click === 'function') el.click(); });
      },
      change: function(fn) {
        if (typeof fn === 'function') return this.on('change', fn);
        return this.trigger('change');
      },
      input: function(fn) {
        if (typeof fn === 'function') return this.on('input', fn);
        return this.trigger('input');
      },
      trigger: function(evType, detail) {
        return this.each(function(_, el) {
          if (!el || !el.dispatchEvent) return;
          try {
            el.dispatchEvent(new CustomEvent(evType, { bubbles: true, cancelable: true, detail: detail }));
          } catch (_) {}
        });
      },
      addClass: function(cls) {
        var list = String(cls || '').trim().split(/\\s+/).filter(Boolean);
        if (!list.length) return this;
        return this.each(function(_, el) {
          if (el && el.classList) {
            for (var i = 0; i < list.length; i++) el.classList.add(list[i]);
          }
        });
      },
      removeClass: function(cls) {
        if (cls === undefined) {
          return this.each(function(_, el) { if (el && el.className !== undefined) el.className = ''; });
        }
        var list = String(cls || '').trim().split(/\\s+/).filter(Boolean);
        return this.each(function(_, el) {
          if (el && el.classList) {
            for (var i = 0; i < list.length; i++) el.classList.remove(list[i]);
          }
        });
      },
      toggleClass: function(cls, force) {
        var list = String(cls || '').trim().split(/\\s+/).filter(Boolean);
        return this.each(function(_, el) {
          if (el && el.classList) {
            for (var i = 0; i < list.length; i++) {
              if (typeof force === 'boolean') el.classList.toggle(list[i], force);
              else el.classList.toggle(list[i]);
            }
          }
        });
      },
      hasClass: function(cls) {
        var c = String(cls || '').trim();
        if (!c) return false;
        for (var i = 0; i < this.length; i++) {
          if (this[i] && this[i].classList && this[i].classList.contains(c)) return true;
        }
        return false;
      },
      html: function(val) {
        if (val === undefined) return this[0] ? this[0].innerHTML : '';
        return this.each(function(_, el) { if (el) el.innerHTML = val == null ? '' : String(val); });
      },
      text: function(val) {
        if (val === undefined) {
          var out = '';
          this.each(function(_, el) { if (el) out += el.textContent || ''; });
          return out;
        }
        return this.each(function(_, el) { if (el) el.textContent = val == null ? '' : String(val); });
      },
      val: function(v) {
        if (v === undefined) return this[0] ? this[0].value : undefined;
        return this.each(function(_, el) { if (el) el.value = v == null ? '' : String(v); });
      },
      attr: function(name, val) {
        if (typeof name === 'object' && name !== null) {
          var keys = Object.keys(name);
          for (var i = 0; i < keys.length; i++) this.attr(keys[i], name[keys[i]]);
          return this;
        }
        if (val === undefined) {
          return this[0] && this[0].getAttribute ? this[0].getAttribute(name) : undefined;
        }
        return this.each(function(_, el) {
          if (!el || !el.setAttribute) return;
          if (val === null) el.removeAttribute(name);
          else el.setAttribute(name, String(val));
        });
      },
      removeAttr: function(name) {
        return this.each(function(_, el) { if (el && el.removeAttribute) el.removeAttribute(name); });
      },
      prop: function(name, val) {
        if (val === undefined) return this[0] ? this[0][name] : undefined;
        return this.each(function(_, el) { if (el) el[name] = val; });
      },
      data: function(key, val) {
        if (key === undefined) {
          if (!this[0]) return {};
          return Object.assign({}, this[0].dataset || {}, getDataMap(this[0]));
        }
        var camel = kebabToCamel(key);
        if (val === undefined) {
          var el = this[0];
          if (!el) return undefined;
          var m = getDataMap(el);
          if (camel in m) return m[camel];
          if (el.dataset && camel in el.dataset) {
            var raw = el.dataset[camel];
            if (raw === 'true') return true;
            if (raw === 'false') return false;
            if (raw === 'null') return null;
            if (raw !== '' && !isNaN(Number(raw))) return Number(raw);
            if ((raw[0] === '{' && raw[raw.length - 1] === '}') || (raw[0] === '[' && raw[raw.length - 1] === ']')) {
              try { return JSON.parse(raw); } catch (_) {}
            }
            return raw;
          }
          return undefined;
        }
        return this.each(function(_, el) {
          if (el) getDataMap(el)[camel] = val;
        });
      },
      css: function(prop, val) {
        if (typeof prop === 'object' && prop !== null) {
          var keys = Object.keys(prop);
          return this.each(function(_, el) {
            if (!el || !el.style) return;
            for (var i = 0; i < keys.length; i++) {
              var k = keys[i];
              var v = prop[k];
              if (k.indexOf('--') === 0) el.style.setProperty(k, v == null ? '' : String(v));
              else el.style[kebabToCamel(k)] = v == null ? '' : String(v);
            }
          });
        }
        if (val === undefined) {
          var el = this[0];
          if (!el) return '';
          var cs = window.getComputedStyle(el);
          return prop.indexOf('--') === 0 ? cs.getPropertyValue(prop) : cs.getPropertyValue(camelToKebab(prop));
        }
        return this.each(function(_, el) {
          if (!el || !el.style) return;
          if (prop.indexOf('--') === 0) el.style.setProperty(prop, val == null ? '' : String(val));
          else el.style[kebabToCamel(prop)] = val == null ? '' : String(val);
        });
      },
      show: function() {
        return this.each(function(_, el) {
          if (!el || !el.style) return;
          var prev = displayStore.get(el);
          if (el.style.display === 'none') {
            el.style.display = prev && prev !== 'none' ? prev : '';
          }
          if (window.getComputedStyle(el).display === 'none') {
            el.style.display = prev && prev !== 'none' ? prev : 'block';
          }
        });
      },
      hide: function() {
        return this.each(function(_, el) {
          if (!el || !el.style) return;
          var cur = el.style.display || window.getComputedStyle(el).display;
          if (cur && cur !== 'none') displayStore.set(el, cur);
          el.style.display = 'none';
        });
      },
      toggle: function(force) {
        return this.each(function(_, el) {
          var hidden = window.getComputedStyle(el).display === 'none';
          var shouldShow = typeof force === 'boolean' ? force : hidden;
          new MiniJQ(el)[shouldShow ? 'show' : 'hide']();
        });
      },
      append: function(content) {
        return this.each(function(idx, el) {
          if (!el || !el.appendChild) return;
          if (typeof content === 'string') {
            el.insertAdjacentHTML('beforeend', content);
          } else if (content instanceof MiniJQ) {
            content.each(function(_, c) { el.appendChild(idx === 0 ? c : c.cloneNode(true)); });
          } else if (content && content.nodeType) {
            el.appendChild(idx === 0 ? content : content.cloneNode(true));
          }
        });
      },
      prepend: function(content) {
        return this.each(function(idx, el) {
          if (!el || !el.insertBefore) return;
          if (typeof content === 'string') {
            el.insertAdjacentHTML('afterbegin', content);
          } else if (content instanceof MiniJQ) {
            content.each(function(_, c) { el.insertBefore(idx === 0 ? c : c.cloneNode(true), el.firstChild); });
          } else if (content && content.nodeType) {
            el.insertBefore(idx === 0 ? content : content.cloneNode(true), el.firstChild);
          }
        });
      },
      empty: function() {
        return this.each(function(_, el) { if (el) el.innerHTML = ''; });
      },
      remove: function() {
        return this.each(function(_, el) { if (el && el.parentNode) el.parentNode.removeChild(el); });
      },
      is: function(sel) {
        if (!this[0]) return false;
        if (sel === ':visible') return window.getComputedStyle(this[0]).display !== 'none';
        if (sel === ':hidden') return window.getComputedStyle(this[0]).display === 'none';
        try { return Boolean(this[0].matches && this[0].matches(sel)); } catch (_) { return false; }
      }
    };

    MiniJQ.fn = MiniJQ.prototype;
    MiniJQ.extend = Object.assign;
    MiniJQ.isArray = Array.isArray;
    MiniJQ.trim = function(s) { return s == null ? '' : String(s).trim(); };
    MiniJQ.noop = function() {};
    MiniJQ.__stVaultShim = true;

    window.$ = MiniJQ;
    window.jQuery = MiniJQ;
  }

  /* ---- 2. Lightweight Lodash (_) fallback (only when window._ undefined) ---- */
  if (typeof window._ === 'undefined') {
    function toPath(path) {
      if (Array.isArray(path)) return path.map(String);
      if (path == null) return [];
      var out = [];
      String(path).replace(/[^.[\\]]+|\\[(\\d+|'[^']*'|"[^"]*")\\]/g, function(m, bracket) {
        if (bracket !== undefined) {
          out.push(bracket.replace(/^['"]|['"]$/g, ''));
        } else {
          out.push(m);
        }
      });
      return out;
    }

    function cloneDeepImpl(val, seen) {
      if (val === null || typeof val !== 'object') return val;
      if (val instanceof Date) return new Date(val.getTime());
      if (val instanceof RegExp) return new RegExp(val.source, val.flags);
      if (seen.has(val)) return seen.get(val);
      if (Array.isArray(val)) {
        var arr = [];
        seen.set(val, arr);
        for (var i = 0; i < val.length; i++) arr[i] = cloneDeepImpl(val[i], seen);
        return arr;
      }
      if (val instanceof Map) {
        var map = new Map();
        seen.set(val, map);
        val.forEach(function(v, k) { map.set(cloneDeepImpl(k, seen), cloneDeepImpl(v, seen)); });
        return map;
      }
      if (val instanceof Set) {
        var set = new Set();
        seen.set(val, set);
        val.forEach(function(v) { set.add(cloneDeepImpl(v, seen)); });
        return set;
      }
      var obj = {};
      seen.set(val, obj);
      var keys = Object.keys(val);
      for (var j = 0; j < keys.length; j++) {
        var k = keys[j];
        obj[k] = cloneDeepImpl(val[k], seen);
      }
      return obj;
    }

    window._ = {
      __stVaultShim: true,
      throttle: function(fn, wait, options) {
        var ms = Number(wait) || 0;
        var opts = options || {};
        var leading = opts.leading !== false;
        var trailing = opts.trailing !== false;
        var lastCall = 0;
        var timer = null;
        var lastArgs, lastThis;
        function invoke() {
          lastCall = Date.now();
          timer = null;
          var res = fn.apply(lastThis, lastArgs);
          lastArgs = lastThis = null;
          return res;
        }
        function throttled() {
          var now = Date.now();
          if (!lastCall && !leading) lastCall = now;
          var remaining = ms - (now - lastCall);
          lastArgs = arguments;
          lastThis = this;
          if (remaining <= 0 || remaining > ms) {
            if (timer) { clearTimeout(timer); timer = null; }
            return invoke();
          } else if (!timer && trailing) {
            timer = setTimeout(invoke, remaining);
          }
        }
        throttled.cancel = function() { if (timer) clearTimeout(timer); timer = null; lastCall = 0; };
        return throttled;
      },
      debounce: function(fn, wait, options) {
        var ms = Number(wait) || 0;
        var leading = Boolean(options && options.leading);
        var timer = null;
        function debounced() {
          var ctx = this;
          var args = arguments;
          var callNow = leading && !timer;
          if (timer) clearTimeout(timer);
          timer = setTimeout(function() {
            timer = null;
            if (!leading) fn.apply(ctx, args);
          }, ms);
          if (callNow) fn.apply(ctx, args);
        }
        debounced.cancel = function() { if (timer) clearTimeout(timer); timer = null; };
        return debounced;
      },
      cloneDeep: function(val) {
        return cloneDeepImpl(val, new WeakMap());
      },
      get: function(obj, path, defaultValue) {
        if (obj == null) return defaultValue;
        var keys = toPath(path);
        var cur = obj;
        for (var i = 0; i < keys.length; i++) {
          if (cur == null || !(keys[i] in Object(cur))) return defaultValue;
          cur = cur[keys[i]];
        }
        return cur === undefined ? defaultValue : cur;
      },
      set: function(obj, path, value) {
        if (obj == null || typeof obj !== 'object') return obj;
        var keys = toPath(path);
        if (!keys.length) return obj;
        var cur = obj;
        for (var i = 0; i < keys.length - 1; i++) {
          var k = keys[i];
          var nextKey = keys[i + 1];
          if (cur[k] == null || typeof cur[k] !== 'object') {
            cur[k] = /^\\d+$/.test(nextKey) ? [] : {};
          }
          cur = cur[k];
        }
        cur[keys[keys.length - 1]] = value;
        return obj;
      },
      has: function(obj, path) {
        if (obj == null) return false;
        var keys = toPath(path);
        if (!keys.length) return false;
        var cur = obj;
        for (var i = 0; i < keys.length; i++) {
          if (cur == null || !Object.prototype.hasOwnProperty.call(Object(cur), keys[i])) return false;
          cur = cur[keys[i]];
        }
        return true;
      },
      isPlainObject: function(v) {
        if (v === null || typeof v !== 'object' || Object.prototype.toString.call(v) !== '[object Object]') return false;
        var proto = Object.getPrototypeOf(v);
        return proto === null || proto === Object.prototype;
      },
      isObject: function(v) {
        var t = typeof v;
        return v != null && (t === 'object' || t === 'function');
      },
      isArray: Array.isArray,
      isNil: function(v) {
        return v === null || v === undefined;
      },
      escape: function(str) {
        if (str == null) return '';
        var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
        return String(str).replace(/[&<>"']/g, function(ch) { return map[ch]; });
      },
      merge: function(target) {
        var out = target && typeof target === 'object' ? target : {};
        for (var i = 1; i < arguments.length; i++) {
          var src = arguments[i];
          if (!src || typeof src !== 'object') continue;
          var keys = Object.keys(src);
          for (var j = 0; j < keys.length; j++) {
            var k = keys[j];
            if (src[k] && typeof src[k] === 'object' && !Array.isArray(src[k]) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
              window._.merge(out[k], src[k]);
            } else {
              out[k] = src[k];
            }
          }
        }
        return out;
      },
      isEmpty: function(v) {
        if (v == null) return true;
        if (Array.isArray(v) || typeof v === 'string') return v.length === 0;
        if (v instanceof Map || v instanceof Set) return v.size === 0;
        if (typeof v === 'object') return Object.keys(v).length === 0;
        return false;
      },
      clamp: function(n, min, max) {
        return Math.min(max, Math.max(min, Number(n)));
      }
    };
  }

  /* ---- 3. Offline TavernHelper / Mvu / SillyTavern / toastr API Shims (MVU Ready) ---- */
  function safeDeepClone(val) {
    if (!val || typeof val !== 'object') return {};
    try {
      return JSON.parse(JSON.stringify(val));
    } catch (_) {
      return Object.assign({}, val);
    }
  }
  function hasOwnKeys(obj) {
    return Boolean(obj) && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length > 0;
  }
  function parseVarPath(path) {
    if (Array.isArray(path)) return path.map(String);
    if (path == null) return [];
    var out = [];
    String(path).replace(/[^.[\\]]+|\\[(\\d+|'[^']*'|"[^"]*")\\]/g, function(m, bracket) {
      if (bracket !== undefined) {
        out.push(bracket.replace(/^['"]|['"]$/g, ''));
      } else {
        out.push(m);
      }
    });
    return out;
  }
  function readPathValue(obj, path) {
    if (obj == null || typeof obj !== 'object') return undefined;
    var keys = parseVarPath(path);
    if (!keys.length) return obj;
    var cur = obj;
    for (var i = 0; i < keys.length; i++) {
      if (cur == null || !(keys[i] in Object(cur))) return undefined;
      cur = cur[keys[i]];
    }
    return cur;
  }

  var floorVars = safeDeepClone(INITIAL_FLOOR_VARS);
  var chatVars = safeDeepClone(INITIAL_CHAT_VARS);
  var eventBus = Object.create(null);

  function localEventOn(name, fn) {
    if (!name || typeof fn !== 'function') return function() {};
    if (!eventBus[name]) eventBus[name] = [];
    eventBus[name].push(fn);
    return function() { localEventRemove(name, fn); };
  }
  function localEventOnce(name, fn) {
    if (!name || typeof fn !== 'function') return function() {};
    var wrap = function() {
      localEventRemove(name, wrap);
      return fn.apply(this, arguments);
    };
    return localEventOn(name, wrap);
  }
  function localEventRemove(name, fn) {
    var list = eventBus[name];
    if (!list) return;
    if (!fn) { delete eventBus[name]; return; }
    eventBus[name] = list.filter(function(f) { return f !== fn; });
  }
  function localEventEmit(name) {
    var list = eventBus[name];
    if (!list || !list.length) return;
    var args = Array.prototype.slice.call(arguments, 1);
    list.slice().forEach(function(fn) {
      try { fn.apply(null, args); } catch (_) {}
    });
  }

  function safeTriggerSlash(cmd) {
    notifyOffline('triggerSlash');
    return Promise.resolve('');
  }
  function safeGetCurrentMessageId() {
    return FLOOR_IDX;
  }
  function safeGetLastMessageId() {
    return Math.max(0, TOTAL_FLOORS - 1);
  }
  function safeGetVariables(option) {
    var opt = option && typeof option === 'object' ? option : {};
    var type = opt.type;
    if (type === 'message') {
      return hasOwnKeys(floorVars) ? safeDeepClone(floorVars) : safeDeepClone(chatVars);
    }
    if (type === 'chat') {
      return hasOwnKeys(chatVars) ? safeDeepClone(chatVars) : safeDeepClone(floorVars);
    }
    return safeDeepClone(Object.assign({}, chatVars, floorVars));
  }
  function syncStContextRefs() {
    if (typeof stContext !== 'undefined' && stContext) {
      stContext.chatMetadata.variables = chatVars;
      if (stContext.chat[FLOOR_IDX]) {
        stContext.chat[FLOOR_IDX].variables = [floorVars];
      }
    }
  }
  function safeReplaceVariables(nextVars, option) {
    var opt = option && typeof option === 'object' ? option : {};
    var targetIsChat = opt.type === 'chat';
    var nextObj = (nextVars && typeof nextVars === 'object' && !Array.isArray(nextVars))
      ? safeDeepClone(nextVars)
      : {};
    if (targetIsChat) chatVars = nextObj;
    else floorVars = nextObj;
    syncStContextRefs();
    return safeGetVariables(opt);
  }
  function safeInsertOrAssignVariables(patch, option) {
    var opt = option && typeof option === 'object' ? option : {};
    if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
      if (opt.type === 'chat') Object.assign(chatVars, safeDeepClone(patch));
      else Object.assign(floorVars, safeDeepClone(patch));
      syncStContextRefs();
    }
    return safeGetVariables(opt);
  }
  function safeUpdateVariablesWith(updater, option) {
    var opt = option && typeof option === 'object' ? option : {};
    if (typeof updater === 'function') {
      var next = updater(safeGetVariables(opt));
      if (next && typeof next === 'object') return safeReplaceVariables(next, opt);
    }
    return safeGetVariables(opt);
  }
  function safeDeleteVariable(key, option) {
    var opt = option && typeof option === 'object' ? option : {};
    var store = opt.type === 'chat' ? chatVars : floorVars;
    if (key in store) delete store[key];
    syncStContextRefs();
    return safeGetVariables(opt);
  }
  function safeGetChatMessages(range, option) {
    var activeVars = safeGetVariables({ type: 'message' });
    return [{
      message_id: FLOOR_IDX,
      name: FLOOR_IS_USER ? USER_NAME : CHAR_NAME,
      role: FLOOR_IS_USER ? 'user' : 'assistant',
      is_user: FLOOR_IS_USER,
      is_hidden: false,
      message: FLOOR_MESSAGE,
      swipe_id: SWIPE_ID,
      swipes: [FLOOR_MESSAGE],
      data: activeVars,
      swipes_data: [safeDeepClone(activeVars)]
    }];
  }
  function safeOnlineBlocked(action, fallback) {
    return function() {
      notifyOffline(action);
      return Promise.resolve(fallback);
    };
  }
  function safeSubstitudeMacros(str) {
    return String(str == null ? '' : str)
      .replace(/\\{\\{user\\}\\}/gi, USER_NAME)
      .replace(/\\{\\{char\\}\\}/gi, CHAR_NAME)
      .replace(/\\{\\{lastMessageId\\}\\}/gi, String(safeGetLastMessageId()));
  }

  /* ---- 3b. Read-only MVU (window.Mvu) & waitGlobalInitialized Runtime Shims ---- */
  var mvuEvents = Object.freeze({
    BEFORE_MESSAGE_UPDATE: 'mvu_before_message_update',
    SINGLE_VARIABLE_UPDATED: 'mvu_single_variable_updated',
    VARIABLE_UPDATE_STARTED: 'mvu_variable_update_started',
    VARIABLE_UPDATE_ENDED: 'mvu_variable_update_ended',
    VARIABLE_INITIALIZED: 'mvu_variable_initialized',
    COMMAND_PARSED: 'mvu_command_parsed'
  });

  function safeGetMvuData(opt) {
    var option = opt && typeof opt === 'object' ? opt : { type: 'message' };
    var snapshot = option.type === 'chat'
      ? safeGetVariables({ type: 'chat' })
      : safeGetVariables({ type: 'message' });
    var cloned = safeDeepClone(snapshot);
    if (!('stat_data' in cloned)) {
      cloned.stat_data = {};
    }
    return cloned;
  }

  function safeGetRecordFromMvuData(data, path) {
    if (!data || typeof data !== 'object') return undefined;
    if (path === undefined || path === null || path === '') {
      return data.stat_data !== undefined ? data.stat_data : data;
    }
    var direct = readPathValue(data, path);
    if (direct !== undefined) return direct;
    if (data.stat_data && typeof data.stat_data === 'object') {
      return readPathValue(data.stat_data, path);
    }
    return undefined;
  }

  var mvuApi = Object.freeze({
    __stVaultShim: true,
    events: mvuEvents,
    getMvuData: safeGetMvuData,
    getRecordFromMvuData: safeGetRecordFromMvuData,
    setMvuVariable: safeOnlineBlocked('Mvu.setMvuVariable', false),
    replaceMvuData: safeOnlineBlocked('Mvu.replaceMvuData', undefined),
    parseMessage: function() { return Promise.resolve(); },
    isDuringExtraAnalysis: function() { return false; }
  });

  if (typeof window.Mvu === 'undefined') {
    window.Mvu = mvuApi;
  }

  function safeWaitGlobalInitialized(name) {
    return Promise.resolve(name ? (window[name] !== undefined && window[name] !== null ? window[name] : {}) : {});
  }
  if (typeof window.waitGlobalInitialized === 'undefined') {
    window.waitGlobalInitialized = safeWaitGlobalInitialized;
  }

  var tavernHelperApi = {
    __stVaultShim: true,
    Mvu: window.Mvu || mvuApi,
    getMvuData: safeGetMvuData,
    getRecordFromMvuData: safeGetRecordFromMvuData,
    waitGlobalInitialized: safeWaitGlobalInitialized,
    triggerSlash: safeTriggerSlash,
    getChatMessages: safeGetChatMessages,
    setChatMessages: safeOnlineBlocked('setChatMessages', undefined),
    createChatMessages: safeOnlineBlocked('createChatMessages', undefined),
    deleteChatMessages: safeOnlineBlocked('deleteChatMessages', undefined),
    getLastMessageId: safeGetLastMessageId,
    getCurrentMessageId: safeGetCurrentMessageId,
    getIframeName: function() { return CARD_ID; },
    getVariables: safeGetVariables,
    replaceVariables: safeReplaceVariables,
    insertOrAssignVariables: safeInsertOrAssignVariables,
    updateVariablesWith: safeUpdateVariablesWith,
    deleteVariable: safeDeleteVariable,
    getWorldbook: function() { return Promise.resolve([]); },
    getWorldbookNames: function() { return []; },
    getCharWorldbookNames: function() { return { primary: null, additional: [] }; },
    getLorebookEntries: function() { return Promise.resolve([]); },
    setLorebookEntries: safeOnlineBlocked('setLorebookEntries', undefined),
    createLorebookEntries: safeOnlineBlocked('createLorebookEntries', undefined),
    deleteLorebookEntries: safeOnlineBlocked('deleteLorebookEntries', undefined),
    replaceWorldbook: safeOnlineBlocked('replaceWorldbook', undefined),
    updateWorldbookWith: safeOnlineBlocked('updateWorldbookWith', undefined),
    createWorldbookEntries: safeOnlineBlocked('createWorldbookEntries', undefined),
    deleteWorldbookEntries: safeOnlineBlocked('deleteWorldbookEntries', undefined),
    generate: safeOnlineBlocked('generate', ''),
    generateRaw: safeOnlineBlocked('generateRaw', ''),
    stopAllGeneration: function() { return Promise.resolve(); },
    eventOn: localEventOn,
    eventOnce: localEventOnce,
    eventEmit: localEventEmit,
    eventRemoveListener: localEventRemove,
    substitudeMacros: safeSubstitudeMacros,
    formatAsTavernRegexedString: function(str) { return String(str == null ? '' : str); }
  };

  if (typeof window.TavernHelper === 'undefined') {
    window.TavernHelper = tavernHelperApi;
  } else if (window.TavernHelper && typeof window.TavernHelper.Mvu === 'undefined') {
    try { window.TavernHelper.Mvu = window.Mvu || mvuApi; } catch (_) {}
  }
  if (typeof window.triggerSlash === 'undefined') window.triggerSlash = tavernHelperApi.triggerSlash;
  if (typeof window.getChatMessages === 'undefined') window.getChatMessages = tavernHelperApi.getChatMessages;
  if (typeof window.setChatMessages === 'undefined') window.setChatMessages = tavernHelperApi.setChatMessages;
  if (typeof window.createChatMessages === 'undefined') window.createChatMessages = tavernHelperApi.createChatMessages;
  if (typeof window.deleteChatMessages === 'undefined') window.deleteChatMessages = tavernHelperApi.deleteChatMessages;
  if (typeof window.getLastMessageId === 'undefined') window.getLastMessageId = tavernHelperApi.getLastMessageId;
  if (typeof window.getCurrentMessageId === 'undefined') window.getCurrentMessageId = tavernHelperApi.getCurrentMessageId;
  if (typeof window.getVariables === 'undefined') window.getVariables = tavernHelperApi.getVariables;
  if (typeof window.replaceVariables === 'undefined') window.replaceVariables = tavernHelperApi.replaceVariables;
  if (typeof window.insertOrAssignVariables === 'undefined') window.insertOrAssignVariables = tavernHelperApi.insertOrAssignVariables;
  if (typeof window.updateVariablesWith === 'undefined') window.updateVariablesWith = tavernHelperApi.updateVariablesWith;
  if (typeof window.deleteVariable === 'undefined') window.deleteVariable = tavernHelperApi.deleteVariable;
  if (typeof window.eventOn === 'undefined') window.eventOn = tavernHelperApi.eventOn;
  if (typeof window.eventOnce === 'undefined') window.eventOnce = tavernHelperApi.eventOnce;
  if (typeof window.eventEmit === 'undefined') window.eventEmit = tavernHelperApi.eventEmit;
  if (typeof window.eventRemoveListener === 'undefined') window.eventRemoveListener = tavernHelperApi.eventRemoveListener;
  if (typeof window.getWorldbook === 'undefined') window.getWorldbook = tavernHelperApi.getWorldbook;
  if (typeof window.getLorebookEntries === 'undefined') window.getLorebookEntries = tavernHelperApi.getLorebookEntries;
  if (typeof window.setLorebookEntries === 'undefined') window.setLorebookEntries = tavernHelperApi.setLorebookEntries;
  if (typeof window.createLorebookEntries === 'undefined') window.createLorebookEntries = tavernHelperApi.createLorebookEntries;
  if (typeof window.deleteLorebookEntries === 'undefined') window.deleteLorebookEntries = tavernHelperApi.deleteLorebookEntries;
  if (typeof window.generate === 'undefined') window.generate = tavernHelperApi.generate;
  if (typeof window.generateRaw === 'undefined') window.generateRaw = tavernHelperApi.generateRaw;

  var stContext = null;
  if (typeof window.SillyTavern === 'undefined') {
    var stChat = new Array(TOTAL_FLOORS);
    stChat[FLOOR_IDX] = {
      name: FLOOR_IS_USER ? USER_NAME : CHAR_NAME,
      is_user: FLOOR_IS_USER,
      mes: FLOOR_MESSAGE,
      swipe_id: SWIPE_ID,
      swipes: [FLOOR_MESSAGE],
      variables: [floorVars]
    };
    stContext = {
      chat: stChat,
      characters: [],
      characterId: 0,
      name1: USER_NAME,
      name2: CHAR_NAME,
      chatMetadata: {
        variables: chatVars
      },
      extensionSettings: {},
      event_types: {},
      eventSource: {
        on: localEventOn,
        once: localEventOnce,
        emit: localEventEmit,
        removeListener: localEventRemove
      },
      substituteParams: safeSubstitudeMacros,
      saveChat: safeOnlineBlocked('saveChat', undefined),
      saveSettingsDebounced: function() {},
      sendMessageAsUser: safeOnlineBlocked('sendMessageAsUser', undefined),
      Generate: safeOnlineBlocked('Generate', ''),
      executeSlashCommands: safeTriggerSlash,
      executeSlashCommandsWithOptions: function() {
        notifyOffline('executeSlashCommands');
        return Promise.resolve({ pipe: '' });
      }
    };
    window.SillyTavern = {
      __stVaultShim: true,
      getContext: function() { return stContext; }
    };
  }

  if (typeof window.toastr === 'undefined') {
    window.toastr = {
      __stVaultShim: true,
      options: {},
      info: function() {},
      success: function() {},
      warning: function() {},
      error: function() {},
      clear: function() {},
      remove: function() {}
    };
  }
})();
<` + `/script>`;
}

/* ==========================================================================
   Power-Saving Shrink-Safe rAF Height-Tracking Loop, Viewport Sync & Touch Activation
   Injected at the end of <body>:
   - Never uses documentElement.scrollHeight as a lower bound (allows shrinking cleanly
     when <details> collapses)
   - Measures Math.ceil(max(body.offsetHeight, max visible direct child bottom + marginBottom))
   - Captures ResizeObserver, MutationObserver, toggle (capture), load (capture),
     transitionend, animationend, fonts.ready, and TH_UPDATE_VIEWPORT_HEIGHT
   - Activates mobile pure-CSS :hover/:active via passive touchstart without preventDefault
   - Auto-stops after 5 consecutive unchanged frames (zero idle CPU/battery)
   ========================================================================== */

export function buildHeightMeasureScript(cardId) {
  const safeId = JSON.stringify(String(cardId || ''));
  return `<script data-st-vault="height-tracker">
(function(){
  var CARD_ID = ${safeId};
  var rafId = 0;
  var stableFrames = 0;
  var lastHeight = -1;

  var retryTimer = 0;

  function hasNonEmptyVisibleContent(body) {
    if (!body) return false;
    if (body.textContent && body.textContent.trim().length > 0) return true;
    var children = body.children;
    for (var k = 0; k < children.length; k++) {
      var node = children[k];
      var t = node.tagName;
      if (t === 'SCRIPT' || t === 'STYLE' || t === 'LINK' || t === 'META' || t === 'TEMPLATE' || t === 'NOSCRIPT') {
        continue;
      }
      var cs = window.getComputedStyle(node);
      if (cs.display !== 'none' && cs.visibility !== 'hidden') {
        return true;
      }
    }
    return false;
  }

  function computeEffectiveHeight() {
    var body = document.body;
    if (!body) return -1;
    var bodyOffsetH = body.offsetHeight || 0;
    var bodyRect = body.getBoundingClientRect();
    var bodyStyle = window.getComputedStyle(body);
    var padBottom = parseFloat(bodyStyle.paddingBottom) || 0;
    var maxChildBottom = 0;
    var children = body.children;

    for (var i = 0; i < children.length; i++) {
      var el = children[i];
      var tag = el.tagName;
      if (
        tag === 'SCRIPT' || tag === 'STYLE' || tag === 'LINK' ||
        tag === 'META' || tag === 'TEMPLATE' || tag === 'NOSCRIPT'
      ) continue;
      var cs = window.getComputedStyle(el);
      if (cs.display === 'none') continue;
      var rect = el.getBoundingClientRect();
      var mb = parseFloat(cs.marginBottom) || 0;
      var bottom = (rect.bottom - bodyRect.top) + mb;
      if (rect.height <= 0 && cs.overflow !== 'hidden' && cs.overflowY !== 'hidden' && cs.maxHeight === 'none') {
        var sh = el.scrollHeight || 0;
        var scrollBottom = (rect.top - bodyRect.top) + sh + mb;
        if (scrollBottom > bottom) bottom = scrollBottom;
        if (el.querySelectorAll) {
          var inner = el.querySelectorAll('.wa-sky-content, [class*="content"], section, div');
          for (var j = 0; j < inner.length && j < 40; j++) {
            var sub = inner[j];
            var subCs = window.getComputedStyle(sub);
            if (subCs.display === 'none') continue;
            var subRect = sub.getBoundingClientRect();
            if (subRect.height > 0) {
              var subBottom = (subRect.bottom - bodyRect.top) + (parseFloat(subCs.marginBottom) || 0);
              if (subBottom > bottom) bottom = subBottom;
            }
          }
        }
      }
      if (bottom > maxChildBottom) maxChildBottom = bottom;
    }

    var childHeight = maxChildBottom > 0 ? (maxChildBottom + padBottom) : 0;
    var effective = Math.max(bodyOffsetH, childHeight);
    if (!isFinite(effective) || effective <= 0) {
      if (hasNonEmptyVisibleContent(body)) {
        var fallbackScroll = Math.max(
          body.scrollHeight || 0,
          document.documentElement ? (document.documentElement.scrollHeight || 0) : 0
        );
        if (fallbackScroll > 0) {
          return Math.min(Math.ceil(fallbackScroll), 50000);
        }
        // Layout not painted yet: refuse to report 0px and schedule a retry
        if (!retryTimer) {
          retryTimer = setTimeout(function() {
            retryTimer = 0;
            scheduleUpdate();
          }, 160);
        }
        return -1;
      }
      return 0;
    }
    return Math.min(Math.ceil(effective), 50000);
  }

  function postHeight(h) {
    if (!isFinite(h) || h <= 0) return;
    try {
      window.parent.postMessage({ type: 'st-card-resize', id: CARD_ID, height: h }, '*');
    } catch (_) {}
  }

  function tick() {
    rafId = 0;
    var h = computeEffectiveHeight();
    if (h > 0 && h !== lastHeight) {
      lastHeight = h;
      stableFrames = 0;
      postHeight(h);
    } else if (h > 0) {
      stableFrames += 1;
    } else {
      stableFrames += 1;
    }
    if (stableFrames < 5) {
      rafId = window.requestAnimationFrame(tick);
    }
  }

  function scheduleUpdate() {
    stableFrames = 0;
    if (!rafId) {
      rafId = window.requestAnimationFrame(tick);
    }
  }

  function attachObservers() {
    if (!document.body) return;
    // Activate mobile pure-CSS :hover/:active without blocking native clicks or <summary> toggles
    try {
      document.body.addEventListener('touchstart', function() {}, { passive: true });
    } catch (_) {}

    if (typeof ResizeObserver === 'function') {
      try {
        var ro = new ResizeObserver(scheduleUpdate);
        ro.observe(document.body);
      } catch (_) {}
    }
    if (typeof MutationObserver === 'function') {
      try {
        var mo = new MutationObserver(scheduleUpdate);
        mo.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true
        });
      } catch (_) {}
    }
    scheduleUpdate();
  }

  window.addEventListener('message', function(ev) {
    var d = ev && ev.data;
    if (d && d.type === 'TH_UPDATE_VIEWPORT_HEIGHT' && typeof d.height === 'number' && d.height > 0) {
      document.documentElement.style.setProperty('--TH-viewport-height', Math.round(d.height) + 'px');
      scheduleUpdate();
    }
  });

  window.addEventListener('load', scheduleUpdate);
  document.addEventListener('toggle', scheduleUpdate, true);
  document.addEventListener('load', scheduleUpdate, true);
  document.addEventListener('transitionend', scheduleUpdate, true);
  document.addEventListener('animationend', scheduleUpdate, true);
  if (document.fonts) {
    if (document.fonts.ready && typeof document.fonts.ready.then === 'function') {
      document.fonts.ready.then(scheduleUpdate);
    }
    if (typeof document.fonts.addEventListener === 'function') {
      try {
        document.fonts.addEventListener('loadingdone', scheduleUpdate);
      } catch (_) {}
    }
  }

  if (document.body) {
    attachObservers();
  } else {
    document.addEventListener('DOMContentLoaded', attachObservers, { once: true });
  }
  setTimeout(scheduleUpdate, 120);
})();
<` + `/script>`;
}

/* ==========================================================================
   createSrcContent: Assemble Complete Sandboxed srcdoc HTML
   ========================================================================== */

/**
 * Hoist external `@import url('https://...')` rules out of card `<style>` blocks
 * into non-blocking `<link rel="stylesheet" media="print" onload="this.media='all'">`
 * tags so slow/blocked external webfont CDNs (e.g. Google Fonts in offline WebView)
 * NEVER block first paint, local CSS rules, or initial height measurement.
 */
function hoistExternalCssImportsToNonBlockingLinks(html) {
  if (!html || typeof html !== 'string' || !/@import\b/i.test(html)) {
    return { html, asyncLinksHtml: '' };
  }
  const seenUrls = new Set();
  const linkTags = [];

  const escapeHref = (u) => String(u).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const rewritten = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, open, cssBody, close) => {
    const cleanedBody = cssBody.replace(
      /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')\s*;/gi,
      (fullMatch, u1, u2, u3, u4, u5) => {
        const rawUrl = (u1 || u2 || u3 || u4 || u5 || '').trim();
        if (!/^(?:https?:)?\/\//i.test(rawUrl)) {
          return fullMatch;
        }
        if (!seenUrls.has(rawUrl)) {
          seenUrls.add(rawUrl);
          linkTags.push(`<link rel="stylesheet" href="${escapeHref(rawUrl)}" media="print" onload="this.media='all'">`);
        }
        return '';
      }
    );
    return `${open}${cleanedBody}${close}`;
  });

  return {
    html: rewritten,
    asyncLinksHtml: linkTags.join('\n'),
  };
}

function findClosingTagStartSafe(doc, tagName, openMatch) {
  if (!openMatch) return -1;
  const afterOpen = openMatch.index + openMatch[0].length;
  const closeEnd = findMatchingCloseTag(doc, tagName, afterOpen, false);
  if (closeEnd === -1) return -1;
  const closeTagRe = new RegExp(`</${tagName}\\s*>$`, 'i');
  const m = doc.slice(afterOpen, closeEnd).match(closeTagRe);
  return m ? closeEnd - m[0].length : -1;
}

export function createSrcContent(rawHtml, options = {}) {
  const cardId = options.cardId || generateCardId();
  const viewportHeight = Math.max(
    320,
    Math.round(Number(options.viewportHeight) || (typeof window !== 'undefined' ? window.innerHeight : 800) || 800)
  );

  // Step 1: Strip optional UTF-8 BOM, rewrite vh units across all 4 categories,
  // and convert blocking external @import font stylesheets into non-blocking <link> tags.
  const cleanRaw = String(rawHtml || '').replace(/^\uFEFF/, '');
  const vhProcessed = replaceVhInContent(cleanRaw);
  const { html: processed, asyncLinksHtml } = hoistExternalCssImportsToNonBlockingLinks(vhProcessed);

  const baseResetStyle = `<style data-st-vault="base-reset">:root{--TH-viewport-height:${viewportHeight}px;}*,*::before,*::after{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}html,body{margin:0!important;padding:0;width:100%;overflow:hidden!important;max-width:100%!important;background:transparent;-webkit-tap-highlight-color:transparent;}body :where(:not(summary):not(button):not(a):not(input):not(textarea):not(select)){-webkit-touch-callout:none;}</style>`;
  const antiCollapseStyle = `<style data-st-vault="anti-collapse">html{height:auto!important;min-height:0!important;}body{display:flow-root!important;width:100%!important;height:auto!important;min-height:0!important;}</style>`;
  const offlineShim = buildOfflineShimScript({
    cardId,
    userName: options.userName,
    charName: options.charName,
    floorIdx: options.floorIdx,
    totalFloors: options.totalFloors,
    swipeId: options.swipeId,
    swipeVariables: options.swipeVariables,
    floorVariables: options.floorVariables,
    chatVariables: options.chatVariables,
    floorMessage: options.floorMessage,
    floorIsUser: options.floorIsUser,
  });
  const heightScript = buildHeightMeasureScript(cardId);

  const hasCharset = /<meta\b[^>]*charset=/i.test(processed);
  const hasViewport = /<meta\b[^>]*name\s*=\s*["']?viewport["']?/i.test(processed);
  const hasReferrer = /<meta\b[^>]*name\s*=\s*["']?referrer["']?/i.test(processed);
  const metaTags = `${hasCharset ? '' : '<meta charset="UTF-8">'}${hasViewport ? '' : '<meta name="viewport" content="width=device-width,initial-scale=1.0">'}${hasReferrer ? '' : '<meta name="referrer" content="no-referrer">'}`;

  // Order inside <head> top: meta (incl. no-referrer) -> offline shims (before card scripts) -> non-blocking font links -> base reset (before card styles)
  const headPrefix = `${metaTags}\n${offlineShim}\n${asyncLinksHtml ? asyncLinksHtml + '\n' : ''}${baseResetStyle}\n`;
  const bodySuffix = `\n${antiCollapseStyle}\n${heightScript}\n`;

  const startsAsDoc = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\b|<html(?=[\s>])|<head(?=[\s>])|<body(?=[\s>]))/i.test(processed);
  const hasHtmlTag = startsAsDoc && /<html(?=\s|>)/i.test(processed);
  const hasHeadTag = startsAsDoc && /<head(?=\s|>)/i.test(processed);
  const hasBodyTag = startsAsDoc && /<body(?=\s|>)/i.test(processed);

  // Case A: Full or partial document structure present — inject directly without nesting double <html>/<body>
  if (startsAsDoc && (hasHtmlTag || hasHeadTag || hasBodyTag)) {
    let doc = processed;

    // Ensure <!DOCTYPE html>
    if (!/^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype\b/i.test(doc)) {
      doc = `<!DOCTYPE html>\n${doc}`;
    }

    // Wrap with <html> if only <head> or <body> is present
    if (!hasHtmlTag) {
      doc = doc.replace(/(<!doctype[^>]*>\s*)/i, (m) => `${m}<html lang="zh-CN">\n`) + '\n</html>';
    }

    // Inject headPrefix at very start of <head>
    const headOpenMatch = doc.match(/<head(?=\s|>)[^>]*>/i);
    if (headOpenMatch) {
      const insertAt = headOpenMatch.index + headOpenMatch[0].length;
      doc = doc.slice(0, insertAt) + '\n' + headPrefix + doc.slice(insertAt);
      // Also inject anti-collapse right before </head> so it follows all <head> styles immediately
      const updatedHeadOpen = doc.match(/<head(?=\s|>)[^>]*>/i);
      const headCloseIdx = findClosingTagStartSafe(doc, 'head', updatedHeadOpen);
      if (headCloseIdx !== -1) {
        doc = doc.slice(0, headCloseIdx) + '\n' + antiCollapseStyle + '\n' + doc.slice(headCloseIdx);
      }
    } else {
      const htmlOpenMatch = doc.match(/<html(?=\s|>)[^>]*>/i);
      if (htmlOpenMatch) {
        const insertAt = htmlOpenMatch.index + htmlOpenMatch[0].length;
        doc = doc.slice(0, insertAt) + `\n<head>\n${headPrefix}${antiCollapseStyle}\n</head>\n` + doc.slice(insertAt);
      } else {
        doc = `<head>\n${headPrefix}${antiCollapseStyle}\n</head>\n` + doc;
      }
    }

    // Inject anti-collapse (again, after any <body> <style>) + height measurement script before </body>
    const bodyOpenMatch = doc.match(/<body(?=\s|>)[^>]*>/i);
    const bodyCloseIdx = findClosingTagStartSafe(doc, 'body', bodyOpenMatch);
    if (bodyCloseIdx !== -1) {
      doc = doc.slice(0, bodyCloseIdx) + bodySuffix + doc.slice(bodyCloseIdx);
    } else {
      const htmlOpenMatch = doc.match(/<html(?=\s|>)[^>]*>/i);
      const htmlCloseIdx = findClosingTagStartSafe(doc, 'html', htmlOpenMatch);
      if (htmlCloseIdx !== -1) {
        doc = doc.slice(0, htmlCloseIdx) + bodySuffix + doc.slice(htmlCloseIdx);
      } else {
        doc = doc + bodySuffix;
      }
    }

    return doc;
  }

  // Case B: Fragment (e.g. <style>...<div>...<script>...) -> wrap in clean HTML5 shell
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
${headPrefix}</head>
<body>
${processed}
${bodySuffix}</body>
</html>`;
}

/* ==========================================================================
   Parent-Side Registry, Lazy IntersectionObserver, Resize Broadcast & Toast
   ========================================================================== */

let cardSeq = 0;
export function generateCardId() {
  cardSeq += 1;
  return `stcard_${cardSeq}_${Math.random().toString(36).slice(2, 7)}`;
}

const activeCardIframes = new Map(); // cardId -> HTMLIFrameElement
const pendingSrcdocFactories = new WeakMap(); // HTMLIFrameElement -> () => string
let lazyObserver = null;
let parentBridgeInitialized = false;
let offlineToastCallback = null;
let resizeBroadcastRaf = 0;

export function setCardOfflineToastHandler(fn) {
  offlineToastCallback = typeof fn === 'function' ? fn : null;
}

function pruneDisconnectedIframes() {
  for (const [id, iframe] of activeCardIframes.entries()) {
    if (!iframe || !iframe.isConnected) {
      if (lazyObserver && iframe) {
        try { lazyObserver.unobserve(iframe); } catch (_) {}
      }
      activeCardIframes.delete(id);
    }
  }
}

function broadcastViewportHeight() {
  if (typeof window === 'undefined') return;
  pruneDisconnectedIframes();
  const height = Math.max(320, Math.round(window.innerHeight || 800));
  for (const iframe of activeCardIframes.values()) {
    if (iframe && iframe.isConnected && iframe.contentWindow && iframe.dataset.srcdocLoaded === '1') {
      try {
        iframe.contentWindow.postMessage({ type: 'TH_UPDATE_VIEWPORT_HEIGHT', height }, '*');
      } catch (_) {}
    }
  }
}

export function ensureCardSandboxBridge() {
  if (parentBridgeInitialized || typeof window === 'undefined') return;
  parentBridgeInitialized = true;

  window.addEventListener('message', (ev) => {
    const data = ev && ev.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'st-card-resize' && typeof data.id === 'string' && typeof data.height === 'number') {
      if (!Number.isFinite(data.height) || data.height <= 0) return;
      const iframe = activeCardIframes.get(data.id);
      if (iframe && iframe.isConnected) {
        const clamped = Math.max(40, Math.min(50000, Math.ceil(data.height)));
        iframe.style.height = `${clamped}px`;
      }
      return;
    }

    if (data.type === 'st-card-offline-toast') {
      const msg = typeof data.message === 'string' && data.message.trim()
        ? data.message.trim()
        : '离线归档模式仅支持卡片本地交互';
      if (offlineToastCallback) {
        offlineToastCallback(msg);
      }
    }
  });

  window.addEventListener('resize', () => {
    if (resizeBroadcastRaf) return;
    resizeBroadcastRaf = window.requestAnimationFrame(() => {
      resizeBroadcastRaf = 0;
      broadcastViewportHeight();
    });
  }, { passive: true });
}

function getLazyObserver() {
  if (lazyObserver || typeof IntersectionObserver !== 'function') return lazyObserver;
  lazyObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const iframe = entry.target;
        lazyObserver.unobserve(iframe);
        const factory = pendingSrcdocFactories.get(iframe);
        if (factory && iframe.dataset.srcdocLoaded !== '1') {
          pendingSrcdocFactories.delete(iframe);
          iframe.dataset.srcdocLoaded = '1';
          iframe.srcdoc = factory();
        }
      }
    },
    { root: null, rootMargin: '400px 0px', threshold: 0 }
  );
  return lazyObserver;
}

/**
 * Create a standardized sandbox iframe element with DOM-property srcdoc hydration.
 */
export function createCardIframeElement(rawHtml, context = {}) {
  ensureCardSandboxBridge();
  pruneDisconnectedIframes();

  const cardId = generateCardId();
  const iframe = document.createElement('iframe');
  iframe.className = 'st-card-iframe';
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals');
  iframe.setAttribute('frameborder', '0');
  iframe.setAttribute('scrolling', 'no');
  iframe.setAttribute('data-st-sandbox-card', '1');
  iframe.setAttribute('data-card-id', cardId);
  iframe.style.height = '40px';

  activeCardIframes.set(cardId, iframe);

  const buildSrcdoc = () => createSrcContent(rawHtml, {
    cardId,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 800,
    userName: context.userName,
    charName: context.charName,
    floorIdx: context.floorIdx,
    totalFloors: context.totalFloors,
    swipeId: context.swipeId,
    swipeVariables: context.swipeVariables,
    floorVariables: context.floorVariables,
    chatVariables: context.chatVariables,
    floorMessage: context.floorMessage,
    floorIsUser: context.floorIsUser,
  });

  const observer = getLazyObserver();
  if (observer) {
    pendingSrcdocFactories.set(iframe, buildSrcdoc);
    observer.observe(iframe);
  } else {
    iframe.dataset.srcdocLoaded = '1';
    iframe.srcdoc = buildSrcdoc();
  }

  return iframe;
}

/**
 * Create a lightweight collapsed <details> element when frontend card rendering is toggled OFF.
 */
export function createCollapsedCardDetailsElement(rawHtml) {
  const details = document.createElement('details');
  details.className = 'st-card-collapsed';
  details.setAttribute('data-st-sandbox-card', 'collapsed');

  const summary = document.createElement('summary');
  summary.className = 'st-card-collapsed-summary';
  summary.textContent = '前端界面代码（已折叠，点击展开）';

  const pre = document.createElement('pre');
  pre.className = 'st-codeblock st-card-collapsed-code';

  const code = document.createElement('code');
  code.textContent = String(rawHtml || '');

  pre.appendChild(code);
  details.appendChild(summary);
  details.appendChild(pre);
  return details;
}
