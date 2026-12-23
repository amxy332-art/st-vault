/* ==========================================================================
   ST Vault — Dual-Mode Regex Pipeline & Shadow DOM Isolated CSS Renderer
   Supports SillyTavern /pattern/flags, {{user}}/{{char}} macros, trimStrings,
   Surface (display-only) vs Direct (permanent) processing, balanced HTML card
   preservation, Shadow DOM CSS selector adaptation, and CSS isolation.
   ========================================================================== */

import {
  isFrontendHtml,
  findFencedCodeRanges,
  extractBareFrontendCards,
  createCardIframeElement,
  createCollapsedCardDetailsElement,
} from './cardSandbox.js';

export { isFrontendHtml };

/**
 * Replace SillyTavern {{user}}, {{char}}, and {{lastMessageId}} macros (case-insensitive).
 */
export function replaceMacros(text, context = {}) {
  if (!text || typeof text !== 'string') return '';
  const userName = context.userName || 'User';
  const charName = context.charName || 'Character';
  const lastMessageId = context.lastMessageId !== undefined && context.lastMessageId !== null
    ? String(context.lastMessageId)
    : (context.floorIdx !== undefined && context.floorIdx !== null ? String(context.floorIdx) : '0');
  return text
    .replace(/\{\{user\}\}/gi, userName)
    .replace(/\{\{char\}\}/gi, charName)
    .replace(/\{\{lastMessageId\}\}/gi, lastMessageId);
}

/**
 * Return true if a rule is marked prompt-only in SillyTavern (promptOnly && !markdownOnly),
 * which MUST be hard-skipped during reading display rendering.
 */
export function isPromptOnlyRule(rule) {
  return Boolean(rule && rule.promptOnly === true && rule.markdownOnly !== true);
}

/**
 * Unescape `\/` -> `/` inside `/pattern/flags` regex bodies while preserving `\\/`,
 * preventing SyntaxError: Invalid escape under Unicode (`u` / `v`) flags.
 */
export function unescapeRegexSlashes(body) {
  if (!body || typeof body !== 'string' || !body.includes('\\/')) return body;
  let out = '';
  let i = 0;
  const len = body.length;
  while (i < len) {
    if (body[i] === '\\' && i + 1 < len) {
      if (body[i + 1] === '/') {
        out += '/';
        i += 2;
        continue;
      }
      out += body[i] + body[i + 1];
      i += 2;
      continue;
    }
    out += body[i];
    i += 1;
  }
  return out;
}

export function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse a SillyTavern findRegex string such as "/<wa_sky\\s+time=\"(.*?)\">[\\s\\S]*?<\\/wa_sky>/is",
 * "/<cen_postal>([\\s\\S]*?)<\\/cen_postal>/i", a non-slash regex like "<top>([\\s\\S]*?)<\\/top>",
 * or a plain literal tag like "<StatusPlaceHolderImpl/>" into a compiled RegExp.
 * - Strictly parses `/pattern/flags` ONLY when `findRegex` matches `/^\/([\s\S]+)\/([dgimsuvy]*)$/`.
 * - When not starting with `/` (e.g. `<StatusPlaceHolderImpl/>` or `<rg>([\s\S]*?)</rg>`),
 *   never splits on internal `/`; compiles via `new RegExp(trimmed, flags)` (falling back to
 *   `escapeRegExp(trimmed)` if `new RegExp` throws a SyntaxError).
 */
export function compileStRegex(patternInput, defaultFlags = 'gim', macroCtx = null) {
  if (!patternInput || typeof patternInput !== 'string') return null;
  const raw = macroCtx ? replaceMacros(patternInput, macroCtx) : patternInput;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Match /pattern/flags syntax strictly when delimited by leading and trailing `/`
  const slashMatch = trimmed.match(/^\/([\s\S]+)\/([dgimsuvy]*)$/);
  try {
    if (slashMatch) {
      const body = unescapeRegexSlashes(slashMatch[1]);
      const flagSet = new Set((slashMatch[2] || '').split('').filter(Boolean));
      if (!flagSet.has('g') && !flagSet.has('y')) {
        flagSet.add('g');
      }
      const flags = Array.from(flagSet).join('');
      return new RegExp(body, flags);
    }

    // Non-slash pattern (e.g. `<StatusPlaceHolderImpl/>` or `<top>([\s\S]*?)</top>`):
    // never split on internal `/`; compile as RegExp with g+i+m and fall back to literal escape on SyntaxError.
    const defaultSet = new Set(String(defaultFlags || 'gim').split('').filter(Boolean));
    if (!defaultSet.has('g') && !defaultSet.has('y')) {
      defaultSet.add('g');
    }
    if (!defaultSet.has('i')) {
      defaultSet.add('i');
    }
    const flags = Array.from(defaultSet).join('');
    try {
      return new RegExp(trimmed, flags);
    } catch (_) {
      return new RegExp(escapeRegExp(trimmed), flags);
    }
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
  const isSurfaceRule = (rule.mode || 'surface') === 'surface';
  if (isSurfaceRule && isPromptOnlyRule(rule)) return text;

  const sourceText = isSurfaceRule ? String(text).replace(/\r\n?/g, '\n') : String(text);
  const regex = compileStRegex(rule.findRegex, rule.flags || 'gim', macroCtx);
  if (!regex) return sourceText;

  const replaceTemplate = replaceMacros(rule.replaceString ?? '', macroCtx);
  const trimList = Array.isArray(rule.trimStrings)
    ? rule.trimStrings.filter(Boolean)
    : typeof rule.trimStrings === 'string'
      ? rule.trimStrings.split('\n').map(s => s.trim()).filter(Boolean)
      : [];

  try {
    const cleanStr = (val) => {
      if (typeof val !== 'string') return '';
      if (trimList.length === 0) return val;
      let out = val;
      for (const t of trimList) {
        out = out.split(replaceMacros(t, macroCtx)).join('');
      }
      return out;
    };

    // Single-pass safe replacer: avoids cascading replacement when captured text contains $,
    // preserves $' / $` inside large HTML/JS status bar bodies, and cleanly expands $1..$N & named groups.
    return sourceText.replace(regex, (...args) => {
      const hasNamedGroups = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
      const groupsObj = hasNamedGroups ? args[args.length - 1] : null;
      const fullMatch = args[0];
      const groupCount = hasNamedGroups ? args.length - 4 : args.length - 3;

      let replaced = replaceTemplate.replace(/\{\{match\}\}|\$(\$|&|<([^>]+)>|(\d+))/gi, (token, spec, namedGroup, numStr) => {
        if (token.toLowerCase() === '{{match}}') {
          return cleanStr(fullMatch);
        }
        if (spec === '$') return '$';
        if (spec === '&') return cleanStr(fullMatch);
        if (namedGroup !== undefined) {
          if (groupsObj && Object.prototype.hasOwnProperty.call(groupsObj, namedGroup)) {
            return cleanStr(groupsObj[namedGroup] ?? '');
          }
          return token;
        }
        if (numStr !== undefined) {
          const idx = parseInt(numStr, 10);
          if (idx >= 1 && idx <= groupCount) {
            return cleanStr(args[idx] ?? '');
          }
          return token;
        }
        return token;
      });

      // When a surface regex replacement outputs a fenced code block (``` or ~~~),
      // pad newlines before/after and ensure fences after '>' start on a new line
      // so adjacent prose or wrapper tags never break fence detection.
      if (isSurfaceRule && /(?:`{3,}|~{3,})/.test(replaced)) {
        replaced = replaced.replace(/(>)[ \t]*((?:`{3,}|~{3,})[a-zA-Z0-9_+-]*(?:\r?\n|$))/g, '$1\n\n$2');
        if (!replaced.startsWith('\n')) replaced = '\n\n' + replaced;
        if (!replaced.endsWith('\n')) replaced = replaced + '\n\n';
      }
      return replaced;
    });
  } catch (err) {
    console.warn('[ST Vault] Regex replace error:', rule.name, err);
    return sourceText;
  }
}

/**
 * Check whether a rule applies to a given floor (User = placement 1, AI = placement 2).
 * Accepts both numeric (1, 2) and string ('1', '2') placement values; falls back to
 * `rule.scope` when `placement` is missing or empty.
 */
export function doesRuleMatchScope(rule, isUserFloor) {
  if (!rule) return false;
  if (Array.isArray(rule.placement) && rule.placement.length > 0) {
    const numericPlacement = rule.placement
      .map(p => Number(p))
      .filter(n => Number.isFinite(n));
    if (numericPlacement.length > 0) {
      const hasUser = numericPlacement.includes(1);
      const hasAi = numericPlacement.includes(2);
      if (!hasUser && !hasAi) return false;
      return isUserFloor ? hasUser : hasAi;
    }
  }
  const scope = rule.scope || 'all';
  if (scope === 'all') return true;
  if (scope === 'user' && isUserFloor) return true;
  if (scope === 'ai' && !isUserFloor) return true;
  return false;
}

/**
 * Run an ordered list of regex rules filtered by mode ('surface' | 'direct').
 * Normalizes CRLF (\r\n) -> LF (\n) before surface regexes, hard-skips promptOnly rules
 * (`promptOnly === true && markdownOnly !== true`), and intentionally ignores SillyTavern
 * minDepth/maxDepth cutoffs so all archived floors render cleanly.
 */
export function applyRegexPipeline(rawText, rules, { mode = 'surface', isUser = false, macroCtx = {} } = {}) {
  let output = rawText ?? '';
  if (mode === 'surface' && typeof output === 'string') {
    output = output.replace(/\r\n?/g, '\n');
  }
  if (!Array.isArray(rules)) return output;

  for (const rule of rules) {
    if (!rule || !rule.enabled) continue;
    if (isPromptOnlyRule(rule)) continue;
    if ((rule.mode || 'surface') !== mode) continue;
    if (!doesRuleMatchScope(rule, isUser)) continue;
    output = runSingleRegexRule(output, rule, macroCtx);
  }
  return output;
}

/**
 * Convert SillyTavern exported regex JSON (single object or array) into ST Vault rule objects.
 * Preserves promptOnly, markdownOnly, and placement; defaults promptOnly rules to disabled on import.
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
    const findRegex = item.findRegex ?? item.find_regex ?? item.pattern ?? '';
    if (!findRegex) continue;

    const promptOnly = Boolean(item.promptOnly ?? item.prompt_only);
    const markdownOnly = Boolean(item.markdownOnly ?? item.markdown_only);

    // SillyTavern placement: 1 = User Input, 2 = AI Output
    const rawPlacement = Array.isArray(item.placement)
      ? item.placement.map(Number).filter(Number.isFinite)
      : null;

    let scope = item.scope || 'all';
    if (!item.scope && rawPlacement) {
      const hasUser = rawPlacement.includes(1);
      const hasAi = rawPlacement.includes(2);
      if (hasAi && !hasUser) scope = 'ai';
      else if (hasUser && !hasAi) scope = 'user';
      else scope = 'all';
    }

    const placement = rawPlacement && rawPlacement.length > 0
      ? rawPlacement
      : (scope === 'user' ? [1] : scope === 'ai' ? [2] : [1, 2]);

    // Mode mapping: preserve explicit mode if from ST Vault, else default to surface
    let mode = 'surface';
    if (item.mode === 'direct' || item.mode === 'surface') {
      mode = item.mode;
    }

    const bindType = item.bindType === 'character' || item.bindType === 'global'
      ? item.bindType
      : defaultBindType;

    const explicitGroup = [
      item.group,
      item.groupName,
      item.folder,
      item.category,
      item.tag,
    ].find(v => typeof v === 'string' && v.trim()) || '';
    const importGroup = typeof item.importGroup === 'string' && item.importGroup.trim()
      ? item.importGroup.trim()
      : '';
    const presetName = typeof item.presetName === 'string' && item.presetName.trim()
      ? item.presetName.trim()
      : '';
    const rawGroupName = explicitGroup || importGroup || '';

    const rawSourceType = item.sourceType || (item.source === 'preset' || item.scope === 'preset' ? 'preset' : '');
    const sourceType = rawSourceType === 'preset'
      ? 'preset'
      : (rawSourceType === 'local' || bindType === 'character' ? 'local' : 'global');

    const isPromptOnlyOnly = promptOnly === true && markdownOnly !== true;
    const enabled = isPromptOnlyOnly
      ? false
      : (item.enabled !== undefined ? Boolean(item.enabled) : !Boolean(item.disabled));

    converted.push({
      id: item.id || ('rx_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
      name: item.name || item.scriptName || item.script_name || '未命名酒馆正则',
      findRegex: String(findRegex),
      replaceString: String(item.replaceString ?? item.replace_string ?? ''),
      trimStrings: Array.isArray(item.trimStrings)
        ? item.trimStrings
        : (Array.isArray(item.trim_strings) ? item.trim_strings : []),
      mode,
      scope,
      placement,
      promptOnly,
      markdownOnly,
      substituteRegex: item.substituteRegex ?? item.substitute_regex ?? 0,
      minDepth: item.minDepth ?? item.min_depth ?? null,
      maxDepth: item.maxDepth ?? item.max_depth ?? null,
      enabled,
      bindType,
      characterId: bindType === 'character' ? (item.characterId || defaultCharacterId) : null,
      groupId: item.groupId !== undefined ? (item.groupId || null) : defaultGroupId,
      groupName: rawGroupName ? rawGroupName.trim() : '',
      importGroup,
      originGroup: typeof item.originGroup === 'string' && item.originGroup.trim() ? item.originGroup.trim() : '',
      groupLockedByUser: Boolean(item.groupLockedByUser),
      presetName,
      sourceType,
      importOrigin: sourceType === 'preset' ? 'preset' : 'character',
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

function findHtmlTagOpenEnd(src, start) {
  let i = start + 1;
  const len = src.length;
  let quote = '';
  while (i < len) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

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

    // Check if this is an opening block-level HTML tag (quote-aware)
    const nameMatch = src.slice(i, i + 40).match(/^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/);
    const openEnd = nameMatch ? findHtmlTagOpenEnd(src, i) : -1;
    if (!nameMatch || openEnd === -1) {
      out += '<';
      i += 1;
      continue;
    }

    const openTag = src.slice(i, openEnd);
    const tagName = nameMatch[1].toLowerCase();
    const isSelfClosing = openTag.endsWith('/>');
    if (!BLOCK_HTML_TAG_NAMES.has(tagName) || isSelfClosing) {
      out += openTag;
      i = openEnd;
      continue;
    }

    // Scan forward balancing nested occurrences of the same tagName (quote-aware)
    let depth = 1;
    let cursor = openEnd;
    let endPos = -1;
    const closeRe = new RegExp(`^<\\/${tagName}\\s*>`, 'i');
    const nestedOpenRe = new RegExp(`^<${tagName}(?=[\\s/>])`, 'i');

    while (cursor < len) {
      const nextLt = src.indexOf('<', cursor);
      if (nextLt === -1) break;

      if (src.startsWith('<!--', nextLt)) {
        const cEnd = src.indexOf('-->', nextLt + 4);
        cursor = cEnd === -1 ? len : cEnd + 3;
        continue;
      }

      const closeM = src.slice(nextLt, nextLt + tagName.length + 12).match(closeRe);
      if (closeM) {
        depth -= 1;
        if (depth === 0) {
          endPos = nextLt + closeM[0].length;
          break;
        }
        cursor = nextLt + closeM[0].length;
        continue;
      }

      if (nestedOpenRe.test(src.slice(nextLt, nextLt + tagName.length + 3))) {
        const nestedEnd = findHtmlTagOpenEnd(src, nextLt);
        if (nestedEnd !== -1) {
          if (src[nestedEnd - 2] !== '/') {
            depth += 1;
          }
          cursor = nestedEnd;
          continue;
        }
      }

      cursor = nextLt + 1;
    }

    if (endPos !== -1) {
      const blockHtml = src.slice(i, endPos);
      const idx = placeholders.length;
      placeholders.push(blockHtml);
      out += `\n\n\u0000HTMLBLOCK_${idx}\u0000\n\n`;
      i = endPos;
    } else {
      // Unclosed tag fallback: emit opening tag and continue safely
      out += openTag;
      i = openEnd;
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

function escapeCodeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttrValue(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Extract fenced code blocks (``` / ~~~) BEFORE Track A bare HTML extraction:
 * - Qualifying frontend HTML fences (isFrontendHtml) become sanitizer-safe \u0000SANDBOXCARD_N\u0000
 *   sentinels (restored to <div class="st-sandbox-placeholder" data-st-sandbox-idx="N"></div> after
 *   sanitization & Markdown), eliminating collisions with Track A and preventing comment stripping.
 * - Non-frontend fences become <pre><code> placeholders.
 */
function extractFencedCodeBlocks(src, codePlaceholders, sandboxCards = null) {
  const ranges = findFencedCodeRanges(src);
  if (ranges.length === 0) return src;

  let out = '';
  let cursor = 0;

  for (const [fStart, fEnd] of ranges) {
    out += src.slice(cursor, fStart);
    const rawBlock = src.slice(fStart, fEnd);

    let lang = '';
    let codeBody = '';

    // Single-line inline fence e.g. ```html <div>...</div>``` or ```html<!DOCTYPE html>...</html>```
    if (!rawBlock.includes('\n')) {
      const spacedM = rawBlock.match(/^[ \t]*(`{3,})([a-zA-Z0-9_+-]*)[ \t]+([\s\S]*)\1[ \t]*$/);
      if (spacedM) {
        lang = spacedM[2] || '';
        codeBody = spacedM[3] || '';
      } else {
        const tightM = rawBlock.match(/^[ \t]*(`{3,})(?:(html|htm|xml|svg)(?=<))?([\s\S]*)\1[ \t]*$/i);
        if (tightM) {
          lang = tightM[2] || '';
          codeBody = tightM[3] || '';
        }
      }
    } else {
      const firstNl = rawBlock.indexOf('\n');
      if (firstNl !== -1) {
        const headerLine = rawBlock.slice(0, firstNl).replace(/\r$/, '');
        const openM = headerLine.match(/^[ \t]*(`{3,}|~{3,})([a-zA-Z0-9_+-]*)/);
        const fenceChar = openM ? openM[1][0] : '`';
        const fenceLen = openM ? openM[1].length : 3;
        lang = openM ? (openM[2] || '') : '';

        let rest = rawBlock.slice(firstNl + 1);
        rest = rest.replace(/\r?\n?$/, '');
        const closeLineRe = new RegExp(`^[ \\t]*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`);
        const lastNl = rest.lastIndexOf('\n');
        const lastLine = (lastNl !== -1 ? rest.slice(lastNl + 1) : rest).replace(/\r$/, '');

        if (closeLineRe.test(lastLine)) {
          codeBody = lastNl !== -1 ? rest.slice(0, lastNl).replace(/\r$/, '') : '';
        } else {
          // Fallback: closing fence appended at end of last content line e.g. </html>```
          const inlineTailRe = new RegExp(`${fenceChar === '`' ? '`' : '~'}{${fenceLen},}[ \\t]*$`);
          codeBody = rest.replace(inlineTailRe, '').replace(/\r$/, '');
        }
      }
    }

    if (Array.isArray(sandboxCards) && isFrontendHtml(codeBody)) {
      const cardIdx = sandboxCards.length;
      sandboxCards.push(codeBody);
      out += `\n\n\u0000SANDBOXCARD_${cardIdx}\u0000\n\n`;
      cursor = fEnd;
      continue;
    }

    const idx = codePlaceholders.length;
    codePlaceholders.push(
      `<pre class="st-codeblock" data-lang="${escapeAttrValue(lang)}"><code>${escapeCodeHtml(codeBody)}</code></pre>`
    );
    out += `\n\n\u0000CODEBLOCK_${idx}\u0000\n\n`;
    cursor = fEnd;
  }

  out += src.slice(cursor);
  return out;
}

/**
 * Convert 4-space (or tab) indented Markdown code blocks (including consecutive
 * indented blocks separated by internal blank lines) whose dedented content
 * qualifies as frontend HTML into <pre><code> placeholders so Track B catches them
 * without turning indented Chinese novel prose into code blocks.
 */
function extractIndentedFrontendCodeBlocks(src, codePlaceholders) {
  if (!src || !/(?:^|\n)(?: {4}|\t)/.test(src)) return src;
  const segments = src.split(/\n{2,}/);
  const isIndentedCodeLikeSegment = (seg) => {
    const lines = seg.split('\n');
    const nonEmpty = lines.filter(l => l.trim().length > 0);
    if (nonEmpty.length === 0 || !nonEmpty.every(l => /^(?: {4}|\t)/.test(l))) {
      return false;
    }
    const dedented = nonEmpty.map(l => l.replace(/^(?: {4}|\t)/, '').trim());
    return dedented.some(l =>
      l.startsWith('<') ||
      /<\/?[a-zA-Z]/.test(l) ||
      /^[.@#][a-zA-Z_-]|\{$|\}$/.test(l)
    );
  };

  let changed = false;
  const outSegments = [];
  let i = 0;

  while (i < segments.length) {
    if (!isIndentedCodeLikeSegment(segments[i])) {
      outSegments.push(segments[i]);
      i += 1;
      continue;
    }

    // Group consecutive indented HTML/CSS segments separated by blank lines
    let j = i;
    while (j < segments.length && isIndentedCodeLikeSegment(segments[j])) {
      j += 1;
    }

    const mergedRaw = segments.slice(i, j).join('\n\n');
    const dedented = mergedRaw
      .split('\n')
      .map(l => l.replace(/^(?: {4}|\t)/, ''))
      .join('\n');

    if (isFrontendHtml(dedented)) {
      changed = true;
      const idx = codePlaceholders.length;
      codePlaceholders.push(
        `<pre class="st-codeblock" data-lang=""><code>${escapeCodeHtml(dedented)}</code></pre>`
      );
      outSegments.push(`\u0000CODEBLOCK_${idx}\u0000`);
    } else {
      for (let k = i; k < j; k++) outSegments.push(segments[k]);
    }
    i = j;
  }

  return changed ? outSegments.join('\n\n') : src;
}

function escapeCotHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validate and compile a user-supplied CoT regex string (supports /pattern/flags and bare patterns).
 * Always ensures the `g` flag is enabled for multi-segment extraction within a floor.
 */
export function validateCotRegexInput(patternInput) {
  const raw = String(patternInput ?? '').trim();
  if (!raw) {
    return { ok: false, regex: null, error: '请输入正则表达式' };
  }

  let body = raw;
  let flags = 'gi';

  const slashMatch = raw.match(/^\/([\s\S]*)\/([a-zA-Z]*)$/);
  if (slashMatch) {
    body = unescapeRegexSlashes(slashMatch[1]);
    flags = slashMatch[2] || '';
  }

  if (!/^[dgimsuvy]*$/.test(flags)) {
    return { ok: false, regex: null, error: `包含无效的正则修饰符：${flags}` };
  }
  const uniqueFlags = Array.from(new Set((flags + 'g').split(''))).join('');

  try {
    const regex = new RegExp(body, uniqueFlags);
    return { ok: true, regex, error: '' };
  } catch (err) {
    return { ok: false, regex: null, error: err?.message || '正则表达式语法无效' };
  }
}

/**
 * Extract Chain-of-Thought blocks before sandbox card extraction & Markdown rendering,
 * replacing them with `\u0000COTBLOCK_N\u0000` placeholders so fenced CoT blocks or
 * custom wrappers are never swallowed by Markdown code blocks or frontend card sandboxes.
 */
export function extractCotBlocks(src, { cotEnabled = true, cotRules = [], nativeReasoning = '' } = {}) {
  const input = String(src ?? '');
  if (!cotEnabled) {
    return { text: input, cotBlocks: [] };
  }

  const cotBlocks = [];
  const pushBlock = (rawTitle, rawContent) => {
    const cleaned = String(rawContent ?? '').trim();
    if (!cleaned) return '';
    const title = String(rawTitle ?? '').trim() || '思考过程';
    const idx = cotBlocks.length;
    cotBlocks.push({ title, content: cleaned });
    return `\n\n\u0000COTBLOCK_${idx}\u0000\n\n`;
  };

  let working = input;

  // 1. SillyTavern native reasoning field (msg.reasoning / msg.extra.reasoning / swipe_info[i].extra.reasoning)
  const nativeTrimmed = String(nativeReasoning ?? '').trim();
  if (nativeTrimmed && !working.includes(nativeTrimmed)) {
    const placeholder = pushBlock('思考过程', nativeTrimmed);
    if (placeholder) {
      working = `${placeholder}${working}`;
    }
  }

  // 2. User-configurable CoT recognition rules (pair & regex modes)
  const rules = Array.isArray(cotRules) ? cotRules : [];
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;

    if (rule.mode === 'regex') {
      const compiled = validateCotRegexInput(rule.regex);
      if (!compiled.ok || !compiled.regex) continue;
      working = working.replace(compiled.regex, (...args) => {
        const fullMatch = args[0];
        if (!fullMatch || fullMatch.includes('\u0000COTBLOCK_')) return fullMatch;
        const firstGroup = typeof args[1] === 'string' && args[1].trim().length > 0 ? args[1] : fullMatch;
        return pushBlock(rule.foldTitle, firstGroup);
      });
      continue;
    }

    // 'pair' mode
    const startMarker = typeof rule.startMarker === 'string' ? rule.startMarker : '';
    const endMarker = typeof rule.endMarker === 'string' ? rule.endMarker : '';
    const allowMissingStart = Boolean(rule.allowMissingStart);
    if (!endMarker) continue;
    if (!allowMissingStart && !startMarker) continue;

    // Detect simple XML tag pair like <think>...</think> to allow attributes & case-insensitive matching
    const xmlMatch = startMarker.trim().match(/^<([a-zA-Z\u4e00-\u9fff][\w\u4e00-\u9fff-]*)>$/);
    const isXmlTagPair = Boolean(
      xmlMatch && endMarker.trim().toLowerCase() === `</${xmlMatch[1].toLowerCase()}>`
    );

    // Prefill fallback: ONLY when no startMarker exists before the first endMarker at the floor start
    if (allowMissingStart) {
      const prefixMatch = working.match(/^(?:\s|\u0000COTBLOCK_\d+\u0000)*/);
      const prefixLen = prefixMatch ? prefixMatch[0].length : 0;
      const rest = working.slice(prefixLen);

      let startRe = null;
      let endRe = null;
      if (isXmlTagPair) {
        const tagEsc = escapeRegExp(xmlMatch[1]);
        startRe = new RegExp(`<${tagEsc}(?:\\s[^>]*)?>`, 'i');
        endRe = new RegExp(`<\\/${tagEsc}\\s*>`, 'i');
      } else {
        startRe = startMarker ? new RegExp(escapeRegExp(startMarker)) : null;
        endRe = new RegExp(escapeRegExp(endMarker));
      }

      const endHit = endRe.exec(rest);
      const startHit = startRe ? startRe.exec(rest) : null;
      if (endHit && (!startHit || endHit.index < startHit.index)) {
        const prefillBody = rest.slice(0, endHit.index);
        if (!prefillBody.includes('\u0000COTBLOCK_')) {
          const replacement = pushBlock(rule.foldTitle, prefillBody);
          working = working.slice(0, prefixLen) + replacement + rest.slice(endHit.index + endHit[0].length);
        }
      }
    }

    // Normal paired matching (supports multiple CoT blocks per floor)
    if (startMarker) {
      let pairRe;
      if (isXmlTagPair) {
        const tagEsc = escapeRegExp(xmlMatch[1]);
        pairRe = new RegExp(`<${tagEsc}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagEsc}\\s*>`, 'gi');
      } else {
        pairRe = new RegExp(`${escapeRegExp(startMarker)}([\\s\\S]*?)${escapeRegExp(endMarker)}`, 'g');
      }
      working = working.replace(pairRe, (fullMatch, inner) => {
        if (fullMatch.includes('\u0000COTBLOCK_')) return fullMatch;
        return pushBlock(rule.foldTitle, inner);
      });
    }
  }

  return { text: working, cotBlocks };
}

function renderCotFoldBarHtml(block) {
  if (!block || !block.content) return '';
  const safeTitle = escapeCotHtml(block.title || '思考过程');
  const charCount = block.content.replace(/\s+/g, '').length;
  const paragraphs = block.content
    .split(/\n{2,}/)
    .map(p => p.trim())
    .filter(Boolean)
    .map(p => `<p>${escapeCotHtml(p).replace(/\n/g, '<br />')}</p>`)
    .join('\n');

  return `<details class="st-cot-details mes_reasoning_details"><summary class="st-cot-summary mes_reasoning_summary"><span class="mes_reasoning_header"><span class="mes_reasoning_header_title">${safeTitle}</span><span class="st-cot-meta">（约 ${charCount} 字）</span></span></summary><div class="st-cot-content mes_reasoning">${paragraphs}</div></details>`;
}

/**
 * Convert processed floor text (after surface regex pipeline + macro substitution)
 * into `{ html, extractedStyles, trackACards, staticShadowCards }` ready for Shadow DOM injection.
 * Pipeline order:
 *   Surface Regex -> CoT extraction & placeholder -> Fenced & bare frontend card extraction
 *   (iframe sandbox for docs/scripts vs Shadow DOM for static <style>+HTML)
 *   -> Sanitization & Markdown rendering -> Restore safe placeholders & CoT fold bar DOM
 *   -> (in mountShadowFloor) Mount Shadow DOM static cards & sandbox <iframe> nodes -> Dialogue quote coloring
 */
export function renderFloorMarkup(processedText, macroCtx = {}, options = {}) {
  let src = replaceMacros(String(processedText ?? '').replace(/\r\n?/g, '\n'), macroCtx);

  const trackACards = [];
  const staticShadowCards = [];
  const codePlaceholders = [];

  // 0. Extract CoT blocks into placeholders BEFORE fenced code & sandbox card extraction
  const nativeReasoning = options.nativeReasoning
    ? replaceMacros(String(options.nativeReasoning).replace(/\r\n?/g, '\n'), macroCtx)
    : '';
  const { text: afterCot, cotBlocks } = extractCotBlocks(src, {
    cotEnabled: Boolean(options.cotEnabled),
    cotRules: options.cotRules || [],
    nativeReasoning,
  });
  src = afterCot;

  // 1. Pre-extract fenced code blocks FIRST (matching isFrontendHtml -> \u0000SANDBOXCARD_N\u0000,
  //    plain code fences -> \u0000CODEBLOCK_N\u0000), preventing Track A from colliding with fenced <!DOCTYPE>
  src = extractFencedCodeBlocks(src, codePlaceholders, trackACards);

  // 2. Track A (Pre-Markdown): extract remaining bare complete HTML docs & interactive <script>
  //    blocks into trackACards (\u0000SANDBOXCARD_N\u0000 -> iframe), and bare static <style>+HTML
  //    cards into staticShadowCards (\u0000SHADOWCARD_N\u0000 -> isolated Shadow DOM)
  const { text: afterTrackA } = extractBareFrontendCards(src, trackACards, staticShadowCards);
  src = afterTrackA;

  // 2b. Preserve 4-space indented frontend HTML blocks as <pre><code> for Track B fallback hijack
  src = extractIndentedFrontendCodeBlocks(src, codePlaceholders);

  // 3. Extract remaining inline <style>...</style> blocks (for static Shadow DOM cards)
  const extractedStyles = [];
  src = src.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, cssBody) => {
    extractedStyles.push(cssBody);
    return '';
  });

  // 4. Sanitize dangerous script tags and inline event handlers in remaining Shadow DOM HTML
  src = sanitizeHtmlFragment(src);

  // 5. Protect remaining static HTML block cards (<div>, <table>, <details>, <section>, etc.)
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

  // 8. Paragraph & line-break wrapping (never wraps HTMLBLOCK/CODEBLOCK/SANDBOXCARD/SHADOWCARD/COTBLOCK placeholders)
  const blocks = src.trim().split(/\n{2,}/);
  const htmlBlocks = blocks.map(block => {
    const trimmed = block.trim();
    if (!trimmed) return '';
    if (/^\u0000(?:HTMLBLOCK|CODEBLOCK|SANDBOXCARD|SHADOWCARD|COTBLOCK)_\d+\u0000$/.test(trimmed)) {
      return trimmed;
    }
    if (/^<!--ST_SANDBOX_CARD_\d+-->$/.test(trimmed)) {
      return trimmed;
    }
    if (/^<(h[1-6]|hr|blockquote)\b/i.test(trimmed)) {
      return trimmed;
    }
    return `<p>${trimmed.replace(/\n/g, '<br />')}</p>`;
  });

  let finalHtml = htmlBlocks.filter(Boolean).join('\n');

  // 9. Restore protected HTML cards, code blocks, CoT fold bars, and safe <div> card placeholders AFTER sanitization
  finalHtml = finalHtml.replace(/\u0000COTBLOCK_(\d+)\u0000/g, (_, idx) => renderCotFoldBarHtml(cotBlocks[Number(idx)]));
  finalHtml = finalHtml.replace(/\u0000HTMLBLOCK_(\d+)\u0000/g, (_, idx) => htmlBlockPlaceholders[Number(idx)] || '');
  finalHtml = finalHtml.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idx) => codePlaceholders[Number(idx)] || '');
  finalHtml = finalHtml.replace(
    /\u0000SHADOWCARD_(\d+)\u0000/g,
    (_, idx) => `<div class="st-shadow-card-placeholder" data-st-shadow-idx="${Number(idx)}"></div>`
  );
  finalHtml = finalHtml.replace(
    /\u0000SANDBOXCARD_(\d+)\u0000/g,
    (_, idx) => `<div class="st-sandbox-placeholder" data-st-sandbox-idx="${Number(idx)}"></div>`
  );

  return {
    html: finalHtml,
    extractedStyles: extractedStyles.join('\n'),
    trackACards,
    staticShadowCards,
    cotBlocks,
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
iframe.st-card-iframe {
  width: 100%;
  border: none;
  background: transparent;
  display: block;
  margin: 8px 0;
  overflow: hidden;
  min-height: 40px;
}
.st-static-shadow-card {
  display: block;
  width: 100%;
  margin: 8px 0;
}
details.st-card-collapsed {
  margin: 8px 0;
  border: 1px solid var(--border-subtle, rgba(128, 128, 128, 0.25));
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.08);
  overflow: hidden;
}
details.st-card-collapsed > summary.st-card-collapsed-summary {
  padding: 7px 12px;
  font-size: 12.5px;
  color: var(--text-secondary, inherit);
  cursor: pointer;
  user-select: none;
  list-style-position: inside;
}
details.st-card-collapsed > pre.st-card-collapsed-code {
  margin: 0;
  border-radius: 0;
  border-top: 1px solid var(--border-subtle, rgba(128, 128, 128, 0.2));
  max-height: 360px;
  overflow: auto;
}
:where(.st-cot-details) {
  margin: 0 0 0.85em;
  border: 1px solid var(--border-subtle, rgba(128, 128, 128, 0.22));
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.06);
  overflow: hidden;
}
:where(.st-cot-details[open]) {
  background: rgba(128, 128, 128, 0.05);
}
:where(.st-cot-summary) {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 11px;
  cursor: pointer;
  user-select: none;
  list-style: none;
  font-size: 0.86em;
  line-height: 1.45;
  color: var(--text-secondary, rgba(128, 128, 128, 0.92));
}
:where(.st-cot-summary::-webkit-details-marker) {
  display: none;
}
:where(.st-cot-summary::before) {
  content: "▸";
  display: inline-block;
  font-size: 0.85em;
  opacity: 0.72;
  transition: transform 0.16s ease;
  flex-shrink: 0;
}
:where(.st-cot-details[open] > .st-cot-summary::before) {
  transform: rotate(90deg);
}
:where(.mes_reasoning_header) {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
:where(.mes_reasoning_header_title) {
  font-weight: 500;
}
:where(.st-cot-meta) {
  font-size: 0.88em;
  opacity: 0.7;
}
:where(.st-cot-content) {
  padding: 8px 12px 10px;
  border-top: 1px solid var(--border-subtle, rgba(128, 128, 128, 0.16));
  font-size: 0.9em;
  line-height: 1.65;
  color: var(--text-secondary, inherit);
  opacity: 0.92;
}
:where(.st-cot-content > p) {
  margin: 0 0 0.55em;
}
:where(.st-cot-content > p:last-child) {
  margin-bottom: 0;
}
`;

function isInsideSandboxCardElement(el, boundary) {
  let cur = el;
  while (cur && cur !== boundary) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      if (
        cur.tagName === 'IFRAME' ||
        cur.hasAttribute('data-st-sandbox-card') ||
        (cur.classList && (cur.classList.contains('st-card-iframe') || cur.classList.contains('st-card-collapsed')))
      ) {
        return true;
      }
    }
    cur = cur.parentNode;
  }
  return false;
}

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
    if (
      node.nodeValue &&
      node.nodeValue.toLowerCase().includes(qLower) &&
      !isInsideSandboxCardElement(node.parentNode, root)
    ) {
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
const DIALOGUE_CARD_CLASS_RE = /(?:^|\s)(?:st-card|st-card-iframe|st-card-collapsed|custom-card|html-card|status-card|interactive-card|card-container|st-status)(?:\s|$)/i;
const CHINESE_QUOTE_PAIR_RE = /“[^”\r\n]*”|「[^」\r\n]*」|『[^』\r\n]*』/g;

function shouldSkipDialogueAncestor(el, boundary) {
  let cur = el;
  while (cur && cur !== boundary) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      if (DIALOGUE_SKIP_TAGS.has(cur.tagName)) return true;
      if (cur.shadowRoot) return true;
      if (
        cur.classList &&
        (cur.classList.contains('sv-dialogue-quote') ||
          cur.classList.contains('st-card-iframe') ||
          cur.classList.contains('st-card-collapsed'))
      ) {
        return true;
      }
      if (
        cur.hasAttribute('data-st-card') ||
        cur.hasAttribute('data-st-sandbox-card') ||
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
 * buttons, Shadow DOM hosts, sandbox iframes, collapsed frontend <details>, or custom HTML card containers.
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
 * Extract @import URLs and CSS rules from a bare static `<style> + HTML` card,
 * returning `{ linkHrefs, headImportRules, cssBlocks, bodyHtml }` so `@import`
 * converts cleanly into non-blocking `<link rel="stylesheet">` inside Shadow DOM.
 */
export function parseStaticShadowCardParts(rawHtml) {
  const linkHrefs = [];
  const headImportRules = [];
  const seenHrefs = new Set();
  const cssBlocks = [];

  const withoutStyles = String(rawHtml || '').replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, cssBody) => {
    const cleanedBody = String(cssBody || '').replace(
      /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s'"]+))\s*\)|"([^"]+)"|'([^']+)')[^;]*;/gi,
      (fullMatch, u1, u2, u3, u4, u5) => {
        const href = (u1 || u2 || u3 || u4 || u5 || '').trim();
        if (href && !seenHrefs.has(href)) {
          seenHrefs.add(href);
          linkHrefs.push(href);
          headImportRules.push(fullMatch.trim());
        }
        return '';
      }
    );
    const adapted = adaptCssForShadowDom(cleanedBody);
    if (adapted.css.trim()) {
      cssBlocks.push(adapted.css);
    }
    return '';
  });

  // Defensively strip any stray <script> tags (scripted cards already route to iframe sandbox)
  const bodyHtml = withoutStyles.replace(/<script\b[\s\S]*?<\/script>/gi, '');

  return { linkHrefs, headImportRules, cssBlocks, bodyHtml };
}

/**
 * Create a Shadow DOM isolated host for a bare static `<style> + HTML` card
 * (no `<script>`, no `<!DOCTYPE>`/`<html>`, no code fence).
 * - Converts `@import url(...)` into `<link rel="stylesheet">` inside the Shadow Root
 *   (and mirrors to `document.head` so `@font-face` applies in all Chromium/WebView builds).
 * - Uses native browser flow layout so cards NEVER collapse to `0px` and `backdrop-filter`
 *   blurs the actual reader background seamlessly.
 */
export function createStaticShadowCardElement(rawHtml) {
  const host = document.createElement('div');
  host.className = 'st-static-shadow-card';
  host.setAttribute('data-st-card', '1');
  host.setAttribute('data-st-static-card', '1');

  const { linkHrefs, headImportRules, cssBlocks, bodyHtml } = parseStaticShadowCardParts(rawHtml);
  if (headImportRules.length > 0) {
    ensureDocumentHeadImports(headImportRules);
  }

  const cardShadow = host.attachShadow({ mode: 'open' });

  const baseStyle = document.createElement('style');
  baseStyle.textContent = ':host{display:block;width:100%;color:inherit;}*,*::before,*::after{box-sizing:border-box;}';
  cardShadow.appendChild(baseStyle);

  for (const href of linkHrefs) {
    const linkEl = document.createElement('link');
    linkEl.rel = 'stylesheet';
    linkEl.href = href;
    cardShadow.appendChild(linkEl);
  }

  for (const cssText of cssBlocks) {
    const styleEl = document.createElement('style');
    styleEl.textContent = cssText;
    cardShadow.appendChild(styleEl);
  }

  const tpl = document.createElement('template');
  tpl.innerHTML = bodyHtml;
  cardShadow.appendChild(tpl.content);

  try {
    host.addEventListener('touchstart', () => {}, { passive: true });
  } catch (_) {}

  return host;
}

function hydrateStaticShadowCards(msgRoot, staticShadowCards = []) {
  if (!msgRoot || !Array.isArray(staticShadowCards) || staticShadowCards.length === 0) return;
  const slots = Array.from(msgRoot.querySelectorAll('.st-shadow-card-placeholder[data-st-shadow-idx]'));
  for (const slot of slots) {
    const idx = Number(slot.getAttribute('data-st-shadow-idx'));
    const rawHtml = staticShadowCards[idx];
    if (typeof rawHtml !== 'string' || !slot.parentNode) continue;
    slot.parentNode.replaceChild(createStaticShadowCardElement(rawHtml), slot);
  }
}

/**
 * Hydrate Track A placeholders (<div class="st-sandbox-placeholder" data-st-sandbox-idx="N"></div>
 * and legacy <!--ST_SANDBOX_CARD_N--> comments) and hijack Track B post-Markdown <pre><code>
 * blocks matching isFrontendHtml() into sandbox iframes or collapsed <details> bars.
 */
function hydrateDualTrackSandboxCards(msgRoot, { trackACards = [], frontendCardRenderEnabled = true, cardContext = {} } = {}) {
  if (!msgRoot) return;
  const renderAsIframe = frontendCardRenderEnabled !== false;

  const buildReplacementNode = (rawHtml) => (
    renderAsIframe
      ? createCardIframeElement(rawHtml, cardContext)
      : createCollapsedCardDetailsElement(rawHtml)
  );

  // 1. Track A: replace safe <div data-st-sandbox-idx="N"> placeholders (immune to comment stripping)
  if (Array.isArray(trackACards) && trackACards.length > 0) {
    const divPlaceholders = Array.from(msgRoot.querySelectorAll('.st-sandbox-placeholder[data-st-sandbox-idx]'));
    for (const slot of divPlaceholders) {
      const idx = Number(slot.getAttribute('data-st-sandbox-idx'));
      const rawHtml = trackACards[idx];
      if (typeof rawHtml !== 'string' || !slot.parentNode) continue;
      slot.parentNode.replaceChild(buildReplacementNode(rawHtml), slot);
    }

    // Legacy fallback: replace any remaining <!--ST_SANDBOX_CARD_N--> comment placeholders
    if (typeof document !== 'undefined' && typeof document.createTreeWalker === 'function') {
      const commentWalker = document.createTreeWalker(msgRoot, NodeFilter.SHOW_COMMENT, null);
      const commentNodes = [];
      let cNode;
      while ((cNode = commentWalker.nextNode())) {
        const m = String(cNode.nodeValue || '').match(/^\s*ST_SANDBOX_CARD_(\d+)\s*$/);
        if (m) {
          commentNodes.push({ node: cNode, idx: Number(m[1]) });
        }
      }
      for (const item of commentNodes) {
        const rawHtml = trackACards[item.idx];
        if (typeof rawHtml !== 'string' || !item.node.parentNode) continue;
        item.node.parentNode.replaceChild(buildReplacementNode(rawHtml), item.node);
      }
    }
  }

  // 2. Track B: post-Markdown <pre><code> hijacking (language-agnostic, aligns with JS-Slash-Runner)
  const preCodeNodes = Array.from(msgRoot.querySelectorAll('pre > code'));
  for (const codeEl of preCodeNodes) {
    const preEl = codeEl.parentElement;
    if (!preEl || !preEl.parentNode) continue;
    // Never re-hijack collapsed Track A cards we just mounted
    if (preEl.closest('details.st-card-collapsed')) continue;

    const rawCode = codeEl.textContent || '';
    if (!isFrontendHtml(rawCode)) continue;

    preEl.parentNode.replaceChild(buildReplacementNode(rawCode), preEl);
  }
}

/**
 * Extract clean readable prose from a mounted Shadow DOM floor for "复制本层",
 * strictly ignoring sandbox iframes, static shadow cards, and collapsed frontend code <details>.
 */
export function extractCleanFloorText(hostEl) {
  if (!hostEl || !hostEl.shadowRoot) return '';
  const root = hostEl.shadowRoot.querySelector('.st-msg');
  if (!root) return '';

  const clone = root.cloneNode(true);
  clone.querySelectorAll(
    'iframe, .st-card-iframe, .st-static-shadow-card, [data-st-static-card], details.st-card-collapsed, [data-st-sandbox-card], script, style, noscript'
  ).forEach(el => el.remove());

  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'BLOCKQUOTE',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'PRE', 'TR', 'HR', 'DETAILS',
  ]);

  const chunks = [];
  function walk(node) {
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) {
      chunks.push(node.nodeValue || '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const tag = node.tagName;
    if (tag === 'BR') {
      chunks.push('\n');
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && chunks.length > 0) chunks.push('\n');
    for (let child = node.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
    if (isBlock) chunks.push('\n');
  }

  walk(clone);
  return chunks
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Mount rendered floor HTML + layered CSS safely inside an isolated ShadowRoot.
 * Enforces pipeline order:
 *   Surface Regex -> Static Shadow Card / Track A extraction -> Markdown
 *   -> Shadow DOM static card mounting & Track A/B iframe mounting -> Dialogue quote coloring
 */
export function mountShadowFloor(
  hostEl,
  {
    html,
    extractedStyles = '',
    trackACards = [],
    staticShadowCards = [],
    globalCss = '',
    archiveCss = '',
    highlightQuery = '',
    dialogueColorEnabled = false,
    frontendCardRenderEnabled = true,
    cardContext = {},
  }
) {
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
    <div class="st-msg mes_text">${html}</div>
  `;

  const msgRoot = shadow.querySelector('.st-msg');
  if (msgRoot) {
    msgRoot.querySelectorAll('summary.st-cot-summary').forEach(sum => {
      sum.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    });
  }
  hydrateStaticShadowCards(msgRoot, staticShadowCards);
  hydrateDualTrackSandboxCards(msgRoot, {
    trackACards,
    frontendCardRenderEnabled,
    cardContext,
  });

  if (dialogueColorEnabled) {
    applyDialogueQuoteColoring(hostEl, true);
  }
  return highlightQuery ? highlightShadowMatches(hostEl, highlightQuery) : [];
}
