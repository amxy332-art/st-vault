/* ==========================================================================
   ST Vault — Dual-Mode Regex Pipeline & Shadow DOM Isolated CSS Renderer
   Supports SillyTavern /pattern/flags, {{user}}/{{char}} macros, trimStrings,
   Surface (display-only) vs Direct (permanent) processing, and CSS isolation.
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
      // Permanent edit script in ST when neither markdownOnly nor promptOnly is checked
      mode = 'surface';
    }

    const bindType = item.bindType === 'character' || item.bindType === 'global'
      ? item.bindType
      : defaultBindType;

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
      source: item.source || defaultSource,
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
 * Transform text outside HTML tags (dialogue highlighting, *action italics*, **bold**).
 */
function formatOutsideHtmlTags(htmlWithText) {
  // Split by HTML tags so attributes inside <div class="..."> are never touched!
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
  src = src.replace(/```html\s*\n([\s\S]*?)```/gi, (_, innerHtml) => innerHtml);

  // 2. Preserve non-HTML fenced code blocks safely
  const codePlaceholders = [];
  src = src.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const escaped = code
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const idx = codePlaceholders.length;
    codePlaceholders.push(`<pre class="st-codeblock" data-lang="${lang}"><code>${escaped}</code></pre>`);
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  // 3. Extract inline <style>...</style> blocks BEFORE newline -> <br> formatting!
  const extractedStyles = [];
  src = src.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, cssBody) => {
    extractedStyles.push(cssBody);
    return '';
  });

  // 4. Sanitize dangerous script attributes
  src = sanitizeHtmlFragment(src);

  // 5. Markdown headings, blockquotes, horizontal rules (line-based)
  src = src
    .replace(/^###\s+(.+)$/gm, '<h3>$1</h3>')
    .replace(/^##\s+(.+)$/gm, '<h2>$1</h2>')
    .replace(/^#\s+(.+)$/gm, '<h1>$1</h1>')
    .replace(/^>\s?(.+)$/gm, '<blockquote>$1</blockquote>')
    .replace(/^---$/gm, '<hr />');

  // 6. Apply inline emphasis & dialogue quote highlighting strictly outside HTML tags
  src = formatOutsideHtmlTags(src);

  // 7. Smart paragraph/line-break handling that avoids inserting <br> inside block HTML tags
  const blocks = src.trim().split(/\n{2,}/);
  const htmlBlocks = blocks.map(block => {
    const trimmed = block.trim();
    if (!trimmed) return '';
    // If block already starts with an HTML block element, don't wrap in <p> or force <br> between tag lines
    if (/^<(div|table|details|section|article|aside|header|footer|ul|ol|blockquote|h[1-6]|hr|pre)\b/i.test(trimmed)) {
      return trimmed;
    }
    return `<p>${trimmed.replace(/\n/g, '<br />')}</p>`;
  });

  let finalHtml = htmlBlocks.join('\n');

  // 8. Restore code blocks
  finalHtml = finalHtml.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codePlaceholders[Number(idx)] || '');

  return {
    html: finalHtml,
    extractedStyles: extractedStyles.join('\n'),
  };
}

const BASE_SHADOW_RESET = `
:host {
  display: block;
  color: var(--text-primary, #efece6);
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans CJK SC", sans-serif;
  font-size: var(--reader-font-size, 15px);
  line-height: 1.75;
  word-break: break-word;
}
*, *::before, *::after { box-sizing: border-box; }
.st-msg > p { margin: 0 0 0.85em; }
.st-msg > p:last-child { margin-bottom: 0; }
.st-msg img { max-width: 100%; height: auto; border-radius: 8px; }
.st-msg pre.st-codeblock {
  background: rgba(0, 0, 0, 0.28);
  padding: 10px 12px;
  border-radius: 6px;
  overflow-x: auto;
  font-size: 12.5px;
}
.st-msg blockquote {
  margin: 0.7em 0;
  padding: 6px 12px;
  border-left: 3px solid var(--accent, #df8c49);
  background: rgba(128, 128, 128, 0.08);
  border-radius: 0 6px 6px 0;
}
mark.st-search-mark {
  background: rgba(235, 168, 72, 0.34);
  color: inherit;
  padding: 0 2px;
  border-radius: 3px;
}
mark.st-search-mark.active {
  background: #df8c49;
  color: #16181d;
  font-weight: 650;
  box-shadow: 0 0 0 2px rgba(223, 140, 73, 0.4);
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

/**
 * Mount rendered floor HTML + layered CSS safely inside an isolated ShadowRoot.
 */
export function mountShadowFloor(hostEl, { html, extractedStyles = '', globalCss = '', archiveCss = '', highlightQuery = '' }) {
  if (!hostEl) return [];
  const shadow = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>${BASE_SHADOW_RESET}</style>
    <style>${globalCss || ''}</style>
    ${archiveCss ? `<style>${archiveCss}</style>` : ''}
    ${extractedStyles ? `<style>${extractedStyles}</style>` : ''}
    <div class="st-msg">${html}</div>
  `;
  return highlightQuery ? highlightShadowMatches(hostEl, highlightQuery) : [];
}
