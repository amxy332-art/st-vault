/* ==========================================================================
   ST Vault — Dual-Mode Regex Pipeline & Shadow DOM Isolated CSS Renderer
   Supports SillyTavern /pattern/flags, {{user}}/{{char}} macros, trimStrings,
   Surface (display-only) vs Direct (permanent) processing, balanced HTML card
   preservation, Shadow DOM CSS selector adaptation, and CSS isolation.
   ========================================================================== */

/**
 * Replace SillyTavern {{user}} and {{char}} macros (case-insensitive).
 */
export function replaceMacros(text, context = {}) {
  if (!text || typeof text !== 'string') return '';
  const userName = context.userName || 'User';
  const charName = context.charName || 'Character';
  return text
    .replace(/\{\{user\}\}/gi, userName)
    .replace(/\{\{char\}\}/gi, charName);
}

/**
 * Parse a SillyTavern findRegex string such as "/<tag>([\\s\\S]*?)<\\/tag>/gi"
 * or a plain pattern string into a compiled RegExp.
 */
export function compileStRegex(patternInput, defaultFlags = 'gm', macroCtx = null) {
  if (!patternInput || typeof patternInput !== 'string') return null;
  const raw = macroCtx ? replaceMacros(patternInput, macroCtx) : patternInput;

  // Match /pattern/flags syntax used by SillyTavern
  const slashMatch = raw.match(/^\/([\s\S]+)\/([dgimsuvy]*)$/);
  try {
    if (slashMatch) {
      const body = slashMatch[1];
      const flags = slashMatch[2] || 'g';
      return new RegExp(body, flags);
    }
    return new RegExp(raw, defaultFlags);
  } catch (err) {
    console.warn('[ST Vault] Invalid regex skipped:', patternInput, err);
    return null;
  }
}

/**
 * Execute a single regex rule against a text string with ST trimStrings support.
 */
export function runSingleRegexRule(text, rule, macroCtx = {}) {
  if (!text || !rule || !rule.enabled) return text;
  const regex = compileStRegex(rule.findRegex, rule.flags || 'gm', macroCtx);
  if (!regex) return text;

  const replaceTemplate = replaceMacros(rule.replaceString ?? '', macroCtx);
  const trimList = Array.isArray(rule.trimStrings)
    ? rule.trimStrings.filter(Boolean)
    : typeof rule.trimStrings === 'string'
      ? rule.trimStrings.split('\n').map(s => s.trim()).filter(Boolean)
      : [];

  try {
    if (trimList.length === 0) {
      // Convert ST {{match}} shorthand to $&
      const normalizedReplace = replaceTemplate.replace(/\{\{match\}\}/gi, '$&');
      return text.replace(regex, normalizedReplace);
    }

    // Full SillyTavern trimStrings group post-processing
    return text.replace(regex, (...args) => {
      const hasNamedGroups = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
      const groupsObj = hasNamedGroups ? args[args.length - 1] : null;
      const fullMatch = args[0];
      const groupCount = hasNamedGroups ? args.length - 3 : args.length - 2;

      const cleanStr = (val) => {
        if (typeof val !== 'string') return '';
        let out = val;
        for (const t of trimList) {
          out = out.split(replaceMacros(t, macroCtx)).join('');
        }
        return out;
      };

      let result = replaceTemplate.replace(/\{\{match\}\}/gi, () => cleanStr(fullMatch));
      result = result.replace(/\$\&/g, () => cleanStr(fullMatch));

      if (groupsObj) {
        result = result.replace(/\$<([^>]+)>/g, (_, gName) => cleanStr(groupsObj[gName] ?? ''));
      }
      result = result.replace(/\$(\d+)/g, (m, numStr) => {
        const idx = parseInt(numStr, 10);
        if (idx >= 1 && idx <= groupCount) {
          return cleanStr(args[idx] ?? '');
        }
        return m;
      });
      return result;
    });
  } catch (err) {
    console.warn('[ST Vault] Regex replace error:', rule.name, err);
    return text;
  }
}

/**
 * Check whether a rule applies to a given floor (User vs AI scope).
 */
export function doesRuleMatchScope(rule, isUserFloor) {
  const scope = rule.scope || 'all';
  if (scope === 'all') return true;
  if (scope === 'user' && isUserFloor) return true;
  if (scope === 'ai' && !isUserFloor) return true;
  return false;
}

/**
 * Run an ordered list of regex rules filtered by mode ('surface' | 'direct').
 */
export function applyRegexPipeline(rawText, rules, { mode = 'surface', isUser = false, macroCtx = {} } = {}) {
  let output = rawText ?? '';
  if (!Array.isArray(rules)) return output;

  for (const rule of rules) {
    if (!rule || !rule.enabled) continue;
    if ((rule.mode || 'surface') !== mode) continue;
    if (!doesRuleMatchScope(rule, isUser)) continue;
    output = runSingleRegexRule(output, rule, macroCtx);
  }
  return output;
}

/**
 * Convert SillyTavern exported regex JSON (single object or array) into ST Vault rule objects.
 */
export function normalizeImportedRegexRules(parsedJson, defaults = {}) {
  const rawList = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
  const converted = [];
  const defaultBindType = defaults.bindType === 'character' ? 'character' : 'global';
  const defaultCharacterId = defaultBindType === 'character' ? (defaults.characterId || null) : null;
  const defaultGroupId = defaults.groupId ?? null;
  const defaultSource = defaults.source || 'imported';

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const findRegex = item.findRegex ?? item.pattern ?? '';
    if (!findRegex) continue;

    // SillyTavern placement: 1 = User Input, 2 = AI Output
    let scope = item.scope || 'all';
    if (!item.scope && Array.isArray(item.placement)) {
      const hasUser = item.placement.includes(1);
      const hasAi = item.placement.includes(2);
      if (hasAi && !hasUser) scope = 'ai';
      else if (hasUser && !hasAi) scope = 'user';
      else scope = 'all';
    }

    // Mode mapping: preserve explicit mode if from ST Vault, else default ST markdownOnly -> surface
    let mode = 'surface';
    if (item.mode === 'direct' || item.mode === 'surface') {
      mode = item.mode;
    } else if (item.markdownOnly === false && item.promptOnly === false) {
      mode = 'surface';
    }

    const bindType = item.bindType === 'character' || item.bindType === 'global'
      ? item.bindType
      : defaultBindType;

    const rawGroupName = [
      item.group,
      item.groupName,
      item.presetName,
      item.folder,
      item.category,
    ].find(v => typeof v === 'string' && v.trim()) || '';

    converted.push({
      id: item.id || ('rx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
      name: item.name || item.scriptName || '未命名酒馆正则',
      findRegex: String(findRegex),
      replaceString: String(item.replaceString ?? ''),
      trimStrings: Array.isArray(item.trimStrings) ? item.trimStrings : [],
      mode,
      scope,
      enabled: item.enabled !== undefined ? Boolean(item.enabled) : !Boolean(item.disabled),
      bindType,
      characterId: bindType === 'character' ? (item.characterId || defaultCharacterId) : null,
      groupId: item.groupId !== undefined ? (item.groupId || null) : defaultGroupId,
      groupName: rawGroupName ? rawGroupName.trim() : '',
      presetName: typeof item.presetName === 'string' && item.presetName.trim() ? item.presetName.trim() : '',
      importOrigin: item.source === 'preset' ? 'preset' : 'character',
      source: defaultSource,
      order: typeof item.order === 'number' ? item.order : converted.length,
    });
  }

  return converted;
}

/**
 * Sanitize dangerous active scripts while preserving rich HTML + CSS layout tags.
 */
function sanitizeHtmlFragment(html) {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, 'blocked:');
}

/**
 * Extract balanced top-level HTML container blocks (<div>, <table>, <section>, <details>,
 * <svg>, etc.) into placeholders BEFORE Markdown/newline processing.
 * This guarantees newlines inside complex HTML cards are NEVER converted into <br> or <p>,
 * preserving flex/inline-flex/grid layouts and nested structures verbatim.
 */
const BLOCK_HTML_TAG_NAMES = new Set([
  'div', 'table', 'section', 'article', 'aside', 'header', 'footer',
  'nav', 'main', 'figure', 'figcaption', 'form', 'fieldset', 'details',
  'ul', 'ol', 'dl', 'pre', 'svg', 'center', 'blockquote', 'iframe',
]);

function extractBalancedHtmlBlocks(src) {
  const placeholders = [];
  let out = '';
  let i = 0;
  const len = src.length;

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      out += src.slice(i);
      break;
    }

    // Copy plain text before '<'
    if (lt > i) {
      out += src.slice(i, lt);
      i = lt;
    }

    // Check if this is an opening block-level HTML tag
    const openMatch = src.slice(i).match(/^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])[^>]*>/);
    if (!openMatch) {
      out += '<';
      i += 1;
      continue;
    }

    const tagName = openMatch[1].toLowerCase();
    const isSelfClosing = openMatch[0].endsWith('/>');
    if (!BLOCK_HTML_TAG_NAMES.has(tagName) || isSelfClosing) {
      out += openMatch[0];
      i += openMatch[0].length;
      continue;
    }

    // Scan forward balancing nested occurrences of the same tagName
    let depth = 1;
    let cursor = i + openMatch[0].length;
    const tagRe = new RegExp(`<(\\/)?${tagName}(?=[\\s/>])[^>]*>`, 'gi');
    tagRe.lastIndex = cursor;

    let endPos = -1;
    let m;
    while ((m = tagRe.exec(src)) !== null) {
      const fullTag = m[0];
      const isClosing = Boolean(m[1]);
      const selfClosed = !isClosing && fullTag.endsWith('/>');
      if (isClosing) {
        depth -= 1;
        if (depth === 0) {
          endPos = tagRe.lastIndex;
          break;
        }
      } else if (!selfClosed) {
        depth += 1;
      }
    }

    if (endPos !== -1) {
      const blockHtml = src.slice(i, endPos);
      const idx = placeholders.length;
      placeholders.push(blockHtml);
      out += `\n\n\u0000HTMLBLOCK_${idx}\u0000\n\n`;
      i = endPos;
    } else {
      // Unclosed tag fallback: emit opening tag and continue safely
      out += openMatch[0];
      i += openMatch[0].length;
    }
  }

  return { text: out, placeholders };
}

/**
 * Transform prose text outside HTML tags (dialogue highlighting, *action italics*, **bold**).
 */
function formatOutsideHtmlTags(htmlWithText) {
  const tokens = htmlWithText.split(/(<[^>]+>)/g);
  return tokens.map(token => {
    if (token.startsWith('<') && token.endsWith('>')) {
      return token;
    }
    let t = token;
    // Bold **text**
    t = t.replace(/\*\*([^\n*]+?)\*\*/g, '<strong>$1</strong>');
    // Action / thought *text*
    t = t.replace(/\*([^\n*]+?)\*/g, '<em class="st-em">$1</em>');
    // Chinese & curly dialogue quotes (“...” or 「...」)
    t = t.replace(/(“[^”\n]+”|「[^」\n]+」)/g, '<span class="st-quote">$1</span>');
    return t;
  }).join('');
}

/**
 * Convert processed floor text (after regex pipeline + macro substitution)
 * into clean `{ html, extractedStyles }` ready for Shadow DOM injection.
 */
export function renderFloorMarkup(processedText, macroCtx = {}) {
  let src = replaceMacros(processedText ?? '', macroCtx);

  // 1. Unwrap ```html ... ``` front-end status blocks commonly used by ST cards
  src = src.replace(/```html\s*\r?\n?([\s\S]*?)```/gi, (_, innerHtml) => `\n\n${innerHtml}\n\n`);

  // 2. Preserve non-HTML fenced code blocks safely
  const codePlaceholders = [];
  src = src.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
    const escaped = code
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const idx = codePlaceholders.length;
    codePlaceholders.push(`<pre class="st-codeblock" data-lang="${lang}"><code>${escaped}</code></pre>`);
    return `\n\n\u0000CODEBLOCK_${idx}\u0000\n\n`;
  });

  // 3. Extract inline <style>...</style> blocks BEFORE any HTML/Markdown formatting
  const extractedStyles = [];
  src = src.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, cssBody) => {
    extractedStyles.push(cssBody);
    return '';
  });

  // 4. Sanitize dangerous script tags and inline event handlers
  src = sanitizeHtmlFragment(src);

  // 5. Protect complete HTML block cards (<div>, <table>, <details>, <section>, etc.)
  //    so Markdown and newline-to-<br> rules NEVER corrupt their internal structure!
  const { text: proseWithPlaceholders, placeholders: htmlBlockPlaceholders } = extractBalancedHtmlBlocks(src);
  src = proseWithPlaceholders;

  // 6. Markdown headings, blockquotes, horizontal rules (strictly on prose outside HTML cards)
  src = src
    .replace(/^###\s+(.+)$/gm, '<h3>$1</h3>')
    .replace(/^##\s+(.+)$/gm, '<h2>$1</h2>')
    .replace(/^#\s+(.+)$/gm, '<h1>$1</h1>')
    .replace(/^>\s?(.+)$/gm, '<blockquote>$1</blockquote>')
    .replace(/^---$/gm, '<hr />');

  // 7. Apply inline emphasis & dialogue quote highlighting strictly on prose
  src = formatOutsideHtmlTags(src);

  // 8. Paragraph & line-break wrapping (never wraps HTMLBLOCK/CODEBLOCK placeholders)
  const blocks = src.trim().split(/\n{2,}/);
  const htmlBlocks = blocks.map(block => {
    const trimmed = block.trim();
    if (!trimmed) return '';
    if (/^\u0000(?:HTMLBLOCK|CODEBLOCK)_\d+\u0000$/.test(trimmed)) {
      return trimmed;
    }
    if (/^<(h[1-6]|hr|blockquote)\b/i.test(trimmed)) {
      return trimmed;
    }
    return `<p>${trimmed.replace(/\n/g, '<br />')}</p>`;
  });

  let finalHtml = htmlBlocks.filter(Boolean).join('\n');

  // 9. Restore protected HTML cards and code blocks verbatim
  finalHtml = finalHtml.replace(/\u0000HTMLBLOCK_(\d+)\u0000/g, (_, idx) => htmlBlockPlaceholders[Number(idx)] || '');
  finalHtml = finalHtml.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codePlaceholders[Number(idx)] || '');

  return {
    html: finalHtml,
    extractedStyles: extractedStyles.join('\n'),
  };
}

/* ==========================================================================
   Shadow DOM CSS Compatibility Adapter
   - Extracts & hoists @import rules (also mirrors to document.head for webfonts)
   - Maps :root / html / body -> :host, and #chat / .mes_text / .mes -> .st-msg
   - Preserves @keyframes, @media, @supports, @font-face, CSS vars, !important
   ========================================================================== */

const registeredHeadImports = new Set();

function ensureDocumentHeadImports(importRules) {
  if (!importRules.length || typeof document === 'undefined' || !document.head) return;
  let styleEl = document.getElementById('st-vault-shadow-imports');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'st-vault-shadow-imports';
    document.head.appendChild(styleEl);
  }
  const toAppend = [];
  for (const rule of importRules) {
    const norm = rule.trim();
    if (norm && !registeredHeadImports.has(norm)) {
      registeredHeadImports.add(norm);
      toAppend.push(norm);
    }
  }
  if (toAppend.length > 0) {
    styleEl.textContent += (styleEl.textContent ? '\n' : '') + toAppend.join('\n');
  }
}

function rewriteSelectorList(selectorText) {
  return selectorText
    .split(',')
    .map(part => {
      let s = part.trim();
      if (!s) return s;
      // Map :root, html, body -> :host (only as standalone selector tokens)
      s = s.replace(/(?<![.#\w-]):root(?![\w-])/g, ':host');
      s = s.replace(/(?<![.#\w-:])(?:html|body)(?![\w-])/gi, ':host');
      // Map SillyTavern container selectors -> .st-msg
      s = s.replace(/(?<![\w-])#chat(?![\w-])/g, '.st-msg');
      s = s.replace(/(?<![\w-])\.(?:mes_text|mes_block|mes)(?![\w-])/g, '.st-msg');
      // Deduplicate accidental ".st-msg .st-msg" from "#chat .mes_text"
      s = s.replace(/(\.st-msg)(\s+\.st-msg)+/g, '$1');
      // Handle ":host .st-msg" cleanly (still valid in Shadow DOM!)
      return s;
    })
    .join(', ');
}

/**
 * Rewrite CSS selector headers for Shadow DOM compatibility while leaving
 * declaration bodies, @keyframes, @font-face, strings, comments, and !important untouched.
 */
export function adaptCssForShadowDom(rawCss) {
  if (!rawCss || typeof rawCss !== 'string') {
    return { css: '', imports: [] };
  }

  // 1. Extract @import rules so they can be hoisted cleanly
  const imports = [];
  const withoutImports = rawCss.replace(/@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;]*;/gi, (match) => {
    imports.push(match.trim());
    return '';
  });

  // 2. Walk CSS structure, rewriting only selector headers (not inside declarations or @keyframes/@font-face)
  let out = '';
  let buf = '';
  let i = 0;
  const len = withoutImports.length;
  // Stack entries: 'rule' (inside {declarations}), 'at-nest' (@media/@supports/@layer), 'at-raw' (@keyframes/@font-face)
  const blockStack = [];

  const currentContext = () => blockStack[blockStack.length - 1] || 'top';

  while (i < len) {
    const ch = withoutImports[i];

    // Preserve comments verbatim
    if (ch === '/' && withoutImports[i + 1] === '*') {
      const end = withoutImports.indexOf('*/', i + 2);
      const comment = end === -1 ? withoutImports.slice(i) : withoutImports.slice(i, end + 2);
      buf += comment;
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Preserve quoted strings verbatim
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (withoutImports[j] === '\\') { j += 2; continue; }
        if (withoutImports[j] === quote) { j += 1; break; }
        j += 1;
      }
      buf += withoutImports.slice(i, j);
      i = j;
      continue;
    }

    if (ch === '{') {
      const ctx = currentContext();
      if (ctx === 'top' || ctx === 'at-nest') {
        const header = buf.trim();
        if (/^@(?:media|supports|layer|container|document)\b/i.test(header)) {
          out += buf + '{';
          blockStack.push('at-nest');
        } else if (/^@(?:(?:-webkit-|-moz-)?keyframes|font-face|page|property)\b/i.test(header)) {
          out += buf + '{';
          blockStack.push('at-raw');
        } else {
          // Normal CSS rule selector header -> adapt for Shadow DOM
          const leadingWs = buf.match(/^\s*/)?.[0] || '';
          const trailingWs = buf.match(/\s*$/)?.[0] || '';
          out += leadingWs + rewriteSelectorList(header) + trailingWs + '{';
          blockStack.push('rule');
        }
      } else {
        out += buf + '{';
        blockStack.push(ctx);
      }
      buf = '';
      i += 1;
      continue;
    }

    if (ch === '}') {
      out += buf + '}';
      buf = '';
      blockStack.pop();
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  out += buf;
  return { css: out, imports };
}

const BASE_SHADOW_RESET = `
:host {
  display: block;
  overflow: visible;
  color: var(--reader-text-color, var(--text-primary, #d6dce4));
  font-family: var(--reader-font-family, "Source Han Serif SC", "Noto Serif CJK SC", "Songti SC", Georgia, serif);
  font-size: var(--reader-font-size, 16px);
  font-weight: var(--reader-font-weight, 400);
  line-height: var(--reader-line-height, 1.85);
  word-break: break-word;
}
*, *::before, *::after { box-sizing: border-box; }
.st-msg {
  overflow: visible;
}
:where(.st-msg > p) {
  margin: 0 0 var(--reader-para-gap, 0.95em);
}
:where(.st-msg > p:last-child) {
  margin-bottom: 0;
}
:where(.st-msg img) {
  max-width: 100%;
  height: auto;
  border-radius: 8px;
}
:where(.st-msg pre.st-codeblock) {
  background: rgba(0, 0, 0, 0.24);
  padding: 10px 12px;
  border-radius: 6px;
  overflow-x: auto;
  font-size: 12.5px;
  line-height: 1.55;
}
:where(.st-msg blockquote) {
  margin: 0.7em 0;
  padding: 6px 12px;
  border-left: 3px solid var(--reader-quote-color, var(--accent, #b5544b));
  background: rgba(128, 128, 128, 0.08);
  border-radius: 0 6px 6px 0;
}
span.sv-dialogue-quote {
  color: var(--reader-dialogue-color, inherit);
}
mark.st-search-mark {
  background: rgba(215, 152, 72, 0.34);
  color: inherit;
  padding: 0 2px;
  border-radius: 3px;
}
mark.st-search-mark.active {
  background: var(--accent, #b86b42);
  color: #ffffff;
  font-weight: 650;
  box-shadow: 0 0 0 2px rgba(184, 107, 66, 0.35);
}
`;

/**
 * Highlight keyword occurrences safely inside text nodes of a ShadowRoot without breaking HTML tags.
 * Returns array of created <mark> elements.
 */
export function highlightShadowMatches(hostEl, query) {
  if (!hostEl || !hostEl.shadowRoot) return [];
  const root = hostEl.shadowRoot.querySelector('.st-msg');
  if (!root) return [];

  const q = String(query || '').trim();
  if (!q) return [];
  const qLower = q.toLowerCase();
  const qLen = q.length;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  const textNodes = [];
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue && node.nodeValue.toLowerCase().includes(qLower)) {
      textNodes.push(node);
    }
  }

  const marks = [];
  for (const tNode of textNodes) {
    const text = tNode.nodeValue;
    const lower = text.toLowerCase();
    const frag = document.createDocumentFragment();
    let cursor = 0;
    let idx = lower.indexOf(qLower, cursor);
    while (idx !== -1) {
      if (idx > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, idx)));
      }
      const mark = document.createElement('mark');
      mark.className = 'st-search-mark';
      mark.textContent = text.slice(idx, idx + qLen);
      frag.appendChild(mark);
      marks.push(mark);
      cursor = idx + qLen;
      idx = lower.indexOf(qLower, cursor);
    }
    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }
    tNode.parentNode.replaceChild(frag, tNode);
  }
  return marks;
}

const DIALOGUE_SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'CODE', 'PRE', 'BUTTON', 'TEXTAREA', 'INPUT',
  'SELECT', 'OPTION', 'NOSCRIPT', 'SVG', 'MATH', 'IFRAME', 'OBJECT', 'EMBED',
]);
const DIALOGUE_CARD_CLASS_RE = /(?:^|\s)(?:st-card|custom-card|html-card|status-card|interactive-card|card-container|st-status)(?:\s|$)/i;
const CHINESE_QUOTE_PAIR_RE = /“[^”\r\n]*”|「[^」\r\n]*」|『[^』\r\n]*』/g;

function shouldSkipDialogueAncestor(el, boundary) {
  let cur = el;
  while (cur && cur !== boundary) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      if (DIALOGUE_SKIP_TAGS.has(cur.tagName)) return true;
      if (cur.shadowRoot) return true;
      if (cur.classList && cur.classList.contains('sv-dialogue-quote')) return true;
      if (
        cur.hasAttribute('data-st-card') ||
        cur.hasAttribute('data-custom-card') ||
        cur.hasAttribute('data-html-card')
      ) {
        return true;
      }
      if (typeof cur.className === 'string' && DIALOGUE_CARD_CLASS_RE.test(cur.className)) {
        return true;
      }
    }
    cur = cur.parentNode;
  }
  return false;
}

/**
 * Safely wrap Chinese dialogue quote pairs (“...”, 「...」, 『...』) inside pure prose TextNodes.
 * Never mutates raw HTML strings or touches ASCII double quotes ("), scripts, styles, code,
 * buttons, Shadow DOM hosts, or custom HTML card containers.
 */
export function applyDialogueQuoteColoring(hostEl, enabled = false) {
  if (!hostEl || !hostEl.shadowRoot) return 0;
  const root = hostEl.shadowRoot.querySelector('.st-msg');
  if (!root) return 0;

  // Unwrap previously wrapped spans first to stay idempotent and allow instant off/toggle.
  const existing = root.querySelectorAll('span.sv-dialogue-quote');
  if (existing.length > 0) {
    const parentsToNormalize = new Set();
    for (const span of existing) {
      const parent = span.parentNode;
      if (!parent) continue;
      while (span.firstChild) {
        parent.insertBefore(span.firstChild, span);
      }
      parent.removeChild(span);
      parentsToNormalize.add(parent);
    }
    for (const p of parentsToNormalize) {
      try { p.normalize(); } catch (_) {}
    }
  }

  if (!enabled) return 0;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node.nodeValue || '';
      if (!text || (!text.includes('“') && !text.includes('「') && !text.includes('『'))) {
        return NodeFilter.FILTER_REJECT;
      }
      if (shouldSkipDialogueAncestor(node.parentNode, root)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes = [];
  let current;
  while ((current = walker.nextNode())) {
    textNodes.push(current);
  }

  let wrappedCount = 0;
  for (const tNode of textNodes) {
    const text = tNode.nodeValue || '';
    CHINESE_QUOTE_PAIR_RE.lastIndex = 0;
    let match = CHINESE_QUOTE_PAIR_RE.exec(text);
    if (!match) continue;

    const frag = document.createDocumentFragment();
    let cursor = 0;
    while (match) {
      if (match.index > cursor) {
        frag.appendChild(document.createTextNode(text.slice(cursor, match.index)));
      }
      const span = document.createElement('span');
      span.className = 'sv-dialogue-quote';
      span.textContent = match[0];
      frag.appendChild(span);
      wrappedCount++;
      cursor = match.index + match[0].length;
      match = CHINESE_QUOTE_PAIR_RE.exec(text);
    }
    if (cursor < text.length) {
      frag.appendChild(document.createTextNode(text.slice(cursor)));
    }
    if (tNode.parentNode) {
      tNode.parentNode.replaceChild(frag, tNode);
    }
  }
  return wrappedCount;
}

/**
 * Mount rendered floor HTML + layered CSS safely inside an isolated ShadowRoot.
 */
export function mountShadowFloor(hostEl, { html, extractedStyles = '', globalCss = '', archiveCss = '', highlightQuery = '', dialogueColorEnabled = false }) {
  if (!hostEl) return [];
  const shadow = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });

  const adaptedGlobal = adaptCssForShadowDom(globalCss || '');
  const adaptedArchive = adaptCssForShadowDom(archiveCss || '');
  const adaptedExtracted = adaptCssForShadowDom(extractedStyles || '');

  const allImports = [
    ...adaptedGlobal.imports,
    ...adaptedArchive.imports,
    ...adaptedExtracted.imports,
  ];
  ensureDocumentHeadImports(allImports);

  const importBlock = allImports.length > 0 ? `<style>${allImports.join('\n')}</style>` : '';

  shadow.innerHTML = `
    ${importBlock}
    <style>${BASE_SHADOW_RESET}</style>
    ${adaptedGlobal.css ? `<style>${adaptedGlobal.css}</style>` : ''}
    ${adaptedArchive.css ? `<style>${adaptedArchive.css}</style>` : ''}
    ${adaptedExtracted.css ? `<style>${adaptedExtracted.css}</style>` : ''}
    <div class="st-msg">${html}</div>
  `;
  if (dialogueColorEnabled) {
    applyDialogueQuoteColoring(hostEl, true);
  }
  return highlightQuery ? highlightShadowMatches(hostEl, highlightQuery) : [];
}
